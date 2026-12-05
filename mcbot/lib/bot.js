'use strict'

/**
 * BotController — encapsule une instance mineflayer en mode « crack » (auth: offline)
 * et expose une API simple au panel web : connexion, chat, clics de slots,
 * inventaire, fenêtres (menus), déplacements, équipement…
 */

const { EventEmitter } = require('events')
const path = require('path')
const fs = require('fs')
const crypto = require('crypto')
const mineflayer = require('mineflayer')
const { Authflow, Titles } = require('prismarine-auth')
const { ensureBridge } = require('./relay')
const { attachSonar } = require('./sonar')

/**
 * Envoie minecraft:brand juste après client_information, pendant la
 * configuration. C'est ce que fait un vrai client vanilla/Fabric.
 */
function sendConfigurationBrand(bot, brand) {
  const client = bot._client
  if (!client || typeof client.write !== 'function') return
  const original = client.write.bind(client)
  let sent = false
  client.write = (name, params) => {
    const result = original(name, params)
    if (!sent && name === 'settings') {
      sent = true
      const bytes = Buffer.from(String(brand || 'vanilla'), 'utf8')
      original('custom_payload', {
        channel: 'minecraft:brand',
        data: Buffer.concat([Buffer.from([bytes.length]), bytes]),
      })
    }
    return result
  }
}

const MAX_ENTRIES = 400
const CONTROL_KEYS = ['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint']

// Cache des jetons Microsoft (access + refresh) : jamais commité, jamais renvoyé
// au panel. Le refresh token y est réutilisé et renouvelé automatiquement.
const AUTH_CACHE_DIR = path.join(__dirname, '..', '.auth-cache')
const PREMIUM_CACHE_KEY = 'premium'
// Microsoft refuse (403) le client ID du launcher Java (00000000402b5328) sur
// title.auth.xboxlive.com depuis 2026 : on utilise le client « Minecraft
// Nintendo Switch », qui est aussi celui par défaut de minecraft-protocol.
const DEFAULT_AUTH_TITLE = Titles.MinecraftNintendoSwitch
const DEFAULT_DEVICE_TYPE = 'Nintendo'

/*
 * Diagnostic des 403 Xbox Live.
 * prismarine-auth n'expose ni l'URL ni le corps de la réponse refusée : on
 * enveloppe fetch() le temps de l'authentification pour retenir le dernier
 * appel en erreur (endpoint, statut, corps). Sans ça, « 403 Forbidden {} » ne
 * dit pas si c'est login.live.com, user.auth, title.auth ou xsts.
 */
let fetchProbe = null
function installFetchProbe() {
  if (fetchProbe || typeof globalThis.fetch !== 'function') return
  const original = globalThis.fetch
  fetchProbe = { failures: [] }
  globalThis.fetch = async (input, init) => {
    const res = await original(input, init)
    try {
      if (res && res.status >= 400) {
        const url = typeof input === 'string' ? input : (input && input.url) || String(input)
        let body = ''
        try {
          body = (await res.clone().text()).slice(0, 300)
        } catch (_) {}
        fetchProbe.failures.push({ url, status: res.status, body })
        if (fetchProbe.failures.length > 20) fetchProbe.failures.shift()
      }
    } catch (_) {}
    return res
  }
}
function lastAuthFailure() {
  return fetchProbe && fetchProbe.failures.length ? fetchProbe.failures[fetchProbe.failures.length - 1] : null
}

/** Message d'erreur enrichi de l'appel Xbox Live réellement refusé. */
function authFailureDetail(err) {
  const base = explainPremiumError(err)
  const failure = lastAuthFailure()
  if (!failure) return base
  let host = ''
  try {
    host = new URL(failure.url).host
  } catch (_) {
    host = String(failure.url)
  }
  const body = String(failure.body || '').replace(/\s+/g, ' ').slice(0, 200)
  const detail = body && body !== '{}' ? ` · ${body}` : ''
  return `${base} [${failure.status} sur ${host}${detail}]`
}

/**
 * Un décalage d'horloge invalide la signature des requêtes Xbox Live (elle
 * embarque un timestamp Windows) et Microsoft répond « 403 » avec un corps
 * vide. On compare l'heure du PC à celle de login.live.com avant d'accuser le
 * compte ou le client ID.
 */
async function measureClockSkewMs() {
  try {
    const res = await fetch('https://login.live.com/', { method: 'HEAD' })
    const date = res.headers.get('date')
    const server = date ? Date.parse(date) : NaN
    if (!Number.isFinite(server)) return null
    return server - Date.now()
  } catch (_) {
    return null
  }
}

/** Chemin du fichier de cache prismarine-auth (`<sha1[0..6]>_<flux>-cache.json`). */
function authCacheFile(cacheName, username = PREMIUM_CACHE_KEY) {
  const hash = crypto.createHash('sha1').update(username, 'binary').digest('hex').slice(0, 6)
  return path.join(AUTH_CACHE_DIR, `${hash}_${cacheName}-cache.json`)
}

/**
 * Le jeton login.live.com (code d'appareil) ne dépend pas du flux : « live » et
 * « sisu » utilisent le même client et le même scope. On le recopie pour tenter
 * le flux de secours sans redemander un code à l'utilisateur.
 */
function shareLiveTokenToSisu(username = PREMIUM_CACHE_KEY) {
  try {
    const source = authCacheFile('live', username)
    if (!fs.existsSync(source)) return false
    fs.copyFileSync(source, authCacheFile('sisu', username))
    return true
  } catch (_) {
    return false
  }
}

/** Vide les jetons Xbox Live en cache (pas le jeton Microsoft) avant un essai. */
function resetXblCache(username = PREMIUM_CACHE_KEY) {
  try {
    fs.rmSync(authCacheFile('xbl', username), { force: true })
  } catch (_) {}
}

/*
 * prismarine-auth loggue une pile d'appels complète (`console.warn('Error
 * refreshing token', e)`) dès qu'un refresh token est refusé : illisible dans
 * le panel. On intercepte uniquement ces messages pour les résumer en une
 * ligne, et on laisse passer tout le reste.
 */
const authWarningListeners = new Set()
let authWarningFilterInstalled = false
function installAuthWarningFilter() {
  if (authWarningFilterInstalled) return
  authWarningFilterInstalled = true
  const originalWarn = console.warn.bind(console)
  console.warn = (...args) => {
    const text = args.map((a) => (a && a.stack ? a.stack : String(a))).join(' ')
    if (/Error refreshing token|invalid_grant/i.test(text)) {
      const reason = (args.find((a) => a && a.message) || {}).message || text.split('\n')[0]
      for (const fn of authWarningListeners) {
        try {
          fn(String(reason).split('\n')[0])
        } catch (_) {}
      }
      return
    }
    originalWarn(...args)
  }
}
// Codes d'erreur Xbox Live (XErr) renvoyés par xsts.auth.xboxlive.com : sans
// cette table, le panel affiche seulement « XErr: 2148916233 » et on ne sait
// pas quoi corriger côté compte Microsoft.
const XBOX_XERR_HINTS = {
  2148916227: 'ce compte Xbox est banni (règles Xbox Live).',
  2148916229: 'compte restreint : un adulte doit autoriser le multijoueur sur https://account.microsoft.com/family/.',
  2148916233: 'ce compte Microsoft n’a pas encore de profil Xbox — crée-le sur https://signup.live.com, puis reconnecte.',
  2148916234: 'les conditions d’utilisation Xbox n’ont pas été acceptées — connecte-toi une fois sur https://www.xbox.com.',
  2148916235: 'Xbox Live n’est pas disponible dans le pays de ce compte.',
  2148916236: 'Xbox demande une vérification d’âge — fais-la sur https://login.live.com.',
  2148916237: 'ce compte Xbox a atteint sa limite de temps de jeu.',
  2148916238: 'compte enfant (moins de 18 ans) : un adulte doit l’ajouter à une famille Xbox.',
}

/** Traduit une erreur d'authentification Microsoft en une phrase actionnable. */
function explainPremiumError(err) {
  const message = String((err && err.message) || err)
  const code =
    Number(err && err.errorCode) ||
    Number((/XErr[: ]+(\d+)/i.exec(message) || [])[1]) ||
    Number(/\b(21489\d{5})\b/.exec(message)?.[1]) ||
    0
  if (code && XBOX_XERR_HINTS[code]) return `${XBOX_XERR_HINTS[code]} (XErr ${code}).`
  if (/^403\b/.test(message)) {
    return 'Xbox Live a refusé la requête (403). Vérifie d’abord que l’heure de Windows est automatique (Paramètres › Heure et langue › Synchroniser maintenant), puis réessaie — sans horloge juste, la signature des requêtes est rejetée.'
  }
  if (/invalid_grant|different client id/i.test(message)) {
    return 'les jetons fournis ont été émis pour un autre Client ID et ne peuvent pas être rafraîchis ici — vide les deux champs de jetons et refais le code d’appareil.'
  }
  if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|fetch failed|network/i.test(message)) {
    return 'impossible de joindre Microsoft — vérifie ta connexion internet (et coupe le VPN).'
  }
  if (/Cannot refresh without refresh token/i.test(message)) return 'les jetons enregistrés sont incomplets — refais le code d’appareil.'
  return message
}

function onAuthWarning(fn) {
  installAuthWarningFilter()
  authWarningListeners.add(fn)
  return () => authWarningListeners.delete(fn)
}

/**
 * Écrit les jetons fournis dans le cache prismarine-auth, à l'endroit exact où
 * mineflayer ira les lire (même clé de cache, même dossier), puis vérifie
 * qu'ils sont utilisables avec le client ID courant.
 *
 * Un refresh token n'est valable que pour le client ID qui l'a émis : celui du
 * launcher Java (00000000402b5328) ne peut pas être rafraîchi avec le client
 * Nintendo Switch (Microsoft répond 400 « token was issued for a different
 * client id »). Dans ce cas on vide le cache pour repartir proprement sur le
 * code d'appareil, au lieu de laisser prismarine-auth boucler sur un jeton mort.
 *
 * Retourne { ok, checked, rejected, message }.
 */
async function seedPremiumTokens({ authTitle, deviceType, accessToken, refreshToken }) {
  const auth = new Authflow(PREMIUM_CACHE_KEY, AUTH_CACHE_DIR, {
    flow: 'live',
    authTitle,
    deviceType: deviceType || DEFAULT_DEVICE_TYPE,
  })
  const cached = await auth.msa.cache.getCached()
  const previous = cached.token || {}
  await auth.msa.cache.setCachedPartial({
    token: {
      ...previous,
      // expires_in = 0 : le jeton est considéré expiré, donc le refresh token
      // est utilisé immédiatement pour en obtenir un valide.
      expires_in: 0,
      obtainedOn: Date.now(),
      ...(accessToken ? { access_token: accessToken } : {}),
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
    },
  })

  if (!refreshToken) return { ok: true, checked: false, rejected: false }

  // Test immédiat du refresh token : sans lui, l'erreur ne sortirait qu'au
  // milieu de la connexion, avec une pile d'appels et un second code d'appareil.
  let failure = null
  const silentWarn = console.warn
  console.warn = () => {}
  try {
    await auth.msa.refreshTokens()
  } catch (err) {
    failure = err
  } finally {
    console.warn = silentWarn
  }
  if (!failure) return { ok: true, checked: true, rejected: false }

  const message = String((failure && failure.message) || failure)
  if (/invalid_grant|different client id/i.test(message)) {
    await auth.msa.cache.reset()
    return { ok: true, checked: true, rejected: true, message }
  }
  // Panne réseau ou Microsoft en vrac : on garde les jetons, la connexion
  // tentera le refresh elle-même.
  return { ok: true, checked: false, rejected: false, message }
}

/**
 * Synchronise `tick_end` avec les paquets de position.
 *
 * Les serveurs 26.3+ n'acceptent qu'UN seul paquet de position par tick client ;
 * le compteur n'est remis à zéro qu'à la réception de `tick_end`. L'ancien
 * minuteur (50 ms) n'était pas calé sur la boucle de physique de mineflayer :
 * deux paquets pouvaient partir dans le même tick et le serveur expulsait avec
 * « Invalid move player packet received ». On garantit donc qu'un `tick_end`
 * précède toujours un paquet de position.
 */
function installTickEndSync(client, isVerifying = () => false) {
  const original = client.write.bind(client)
  let tickEndSinceMove = true
  let broken = false
  client.write = (name, params) => {
    if (name === 'tick_end') {
      tickEndSinceMove = true
      return original(name, params)
    }
    if ((name === 'position' || name === 'position_look') && !broken && !isVerifying()) {
      if (!tickEndSinceMove) {
        try {
          original('tick_end', {})
        } catch (_) {
          broken = true
        }
      }
      tickEndSinceMove = false
    }
    return original(name, params)
  }
}

function stripColors(text) {
  return String(text).replace(/\u00a7./g, '')
}

/**
 * Certains serveurs (Sonar, Velocity…) renvoient la raison du kick en NBT brut
 * ({ type: 'compound', value: {...} }). On simplifie le NBT en objet JS.
 */
function simplifyNbt(node, depth = 0) {
  if (node == null || depth > 16) return node
  if (typeof node !== 'object' || !node.type || !('value' in node)) return node
  const { type, value } = node
  if (type === 'compound') {
    const inner = value && value.value && !Array.isArray(value.value) ? value.value : value
    const out = {}
    for (const [k, v] of Object.entries(inner || {})) out[k] = simplifyNbt(v, depth + 1)
    return out
  }
  if (type === 'list') {
    const items = Array.isArray(value) ? value : value && Array.isArray(value.value) ? value.value : []
    return items.map((v) => simplifyNbt(v, depth + 1))
  }
  if (type === 'string' || type === 'byte' || type === 'short' || type === 'int' || type === 'long' || type === 'float' || type === 'double') {
    return value
  }
  return simplifyNbt(value, depth + 1)
}

/**
 * mineflayer / minecraft-protocol renvoient parfois une raison de kick sous forme
 * de JSON brut, d'objet { text, extra } ou de ChatMessage. On aplatit tout ça
 * en texte lisible (sinon on obtient « [object Object] »).
 */
function flattenChat(node, depth = 0) {
  if (node == null || depth > 16) return ''
  if (typeof node === 'string') {
    const s = node.trim()
    if (s.startsWith('{') || s.startsWith('[') || s.startsWith('"')) {
      try {
        return flattenChat(JSON.parse(s), depth + 1)
      } catch (_) {
        return node
      }
    }
    return node
  }
  if (typeof node === 'number' || typeof node === 'boolean') return String(node)
  if (Array.isArray(node)) return node.map((n) => flattenChat(n, depth + 1)).join('')
  if (typeof node === 'object') {
    if (node.type && 'value' in node) return flattenChat(simplifyNbt(node), depth + 1)
    const parts = []
    if (node.text != null) parts.push(flattenChat(node.text, depth + 1))
    const extra = Array.isArray(node.extra) ? node.extra : node.extra ? [node.extra] : []
    for (const child of extra) parts.push(flattenChat(child, depth + 1))
    if (node.translate) {
      const args = Array.isArray(node.with) ? node.with.map((n) => flattenChat(n, depth + 1)).join(' ') : ''
      parts.push(args || String(node.translate))
    }
    return parts.join('')
  }
  return ''
}

function textOf(value) {
  if (value == null) return ''
  if (typeof value === 'string') return stripColors(flattenChat(value))

  // ChatMessage (prismarine-chat) : toString() donne déjà le texte propre.
  if (typeof value === 'object' && typeof value.toString === 'function') {
    try {
      const s = String(value)
      if (s && s !== '[object Object]') return stripColors(s)
    } catch (_) {
      /* on continue avec l'aplatissement */
    }
  }

  const flat = flattenChat(typeof value === 'object' && value.type ? simplifyNbt(value) : value)
  if (flat) return stripColors(flat)

  try {
    return JSON.stringify(value)
  } catch (_) {
    return String(value)
  }
}

function round(n, d = 1) {
  const f = 10 ** d
  return Math.round(n * f) / f
}

/** Représentation sérialisable d'un item (ou null). */
function itemView(item) {
  if (!item) return null
  return {
    name: item.name,
    displayName: item.displayName || item.name,
    count: item.count,
    stackSize: item.stackSize || 64,
    slot: item.slot,
  }
}

function equipDestination(name) {
  if (!name) return 'hand'
  if (name.includes('helmet') || name.endsWith('_head') || name.endsWith('_skull')) return 'head'
  if (name.includes('chestplate') || name === 'elytra') return 'torso'
  if (name.includes('leggings')) return 'legs'
  if (name.includes('boots')) return 'feet'
  if (name === 'shield' || name.includes('totem')) return 'offhand'
  return 'hand'
}

function clickLabel(button, mode) {
  if (mode === 1) return 'Shift-clic'
  if (mode === 4) return button === 1 ? 'Jeter 1' : 'Jeter le stack'
  return button === 1 ? 'Clic droit' : 'Clic gauche'
}

class BotController extends EventEmitter {
  constructor() {
    super()
    this.bot = null
    this.entries = []
    this.entryId = 0
    this._tickTimer = null
    this.options = { host: 'elysiasmp.com', port: 25565, username: 'NTH_OFF2', version: '1.21.11', brand: 'fabric', auth: 'crack' }
    // Les erreurs de refresh de prismarine-auth arrivent en pile d'appels :
    // on les résume en une ligne lisible dans le panel.
    this._offAuthWarning = onAuthWarning((reason) => {
      this.pushLog('system', `Microsoft : jeton refusé (${reason}) — nouveau code d’appareil nécessaire.`)
    })
  }

  get status() {
    if (!this.bot) return 'offline'
    return this.bot.entity ? 'online' : 'connecting'
  }

  pushLog(level, message, extra = {}) {
    const entry = { id: ++this.entryId, t: Date.now(), level, message, ...extra }
    this.entries.push(entry)
    if (this.entries.length > MAX_ENTRIES) this.entries.shift()
    this.emit('log', entry)
    return entry
  }

  requireBot() {
    if (!this.bot) throw new Error('Le bot n’est pas connecté.')
    return this.bot
  }

  /* ------------------------------------------------------------------ */
  /* Connexion                                                          */
  /* ------------------------------------------------------------------ */

  async connect(params = {}) {
    this.disconnect()

    let host = String(params.host || this.options.host || 'elysiasmp.com').trim() || 'elysiasmp.com'
    let port = Number(params.port) || 25565
    // « 91.197.6.19:22279 » collé depuis la liste des serveurs : le port est
    // dans le champ hôte et doit remplacer le port par défaut (25565).
    const embeddedPort = /^([^\s:]+|\[[^\]]+\]):(\d{1,5})$/.exec(host)
    if (embeddedPort) {
      host = embeddedPort[1]
      port = Number(embeddedPort[2])
    }
    const username = (String(params.username || this.options.username || 'NTH_OFF2').trim() || 'NTH_OFF2').slice(0, 16)
    const version = params.version ? String(params.version) : ''
    // Marque envoyée au serveur dans minecraft:brand. Les clients Fabric annoncent « fabric ».
    const brand = (String(params.brand || this.options.brand || 'fabric').trim() || 'fabric').slice(0, 32)
    // « crack » = auth offline, « premium » = compte Microsoft (jetons).
    const account = params.auth === 'premium' ? 'premium' : 'crack'
    let authTitle = String(params.authTitle || DEFAULT_AUTH_TITLE).trim() || DEFAULT_AUTH_TITLE
    // Ancien réglage du panel (ou valeur restée en mémoire) : ce client ID est
    // refusé par Microsoft, on repasse sur Nintendo Switch automatiquement.
    if (authTitle === Titles.MinecraftJava) {
      authTitle = DEFAULT_AUTH_TITLE
      this.pushLog('system', 'Client ID « Minecraft Java » refusé par Microsoft (403) → utilisation de « Nintendo Switch ».')
    }
    const deviceType = String(params.deviceType || DEFAULT_DEVICE_TYPE).trim() || DEFAULT_DEVICE_TYPE
    // Les jetons ne sont jamais stockés dans this.options (qui part au panel).
    this.options = { host, port, username, version, brand, auth: account }
    this._viaTunnel = false

    // Si un relais est configuré (MC_RELAY_URL), on passe par un pont local :
    // le handshake garde le vrai nom d'hôte via fakeHost.
    let connectHost = host
    let connectPort = port
    let viaTunnel = false
    try {
      const localPort = await ensureBridge(host, port)
      if (localPort) {
        connectHost = '127.0.0.1'
        connectPort = localPort
        viaTunnel = true
        this._viaTunnel = true
      }
    } catch (err) {
      this.pushLog('error', `Tunnel indisponible : ${err.message}`)
    }

    // Code d'appareil : affiché dans le panel. Utilisé à la fois par la
    // vérification ci-dessous et par la connexion mineflayer.
    const onMsaCode = (data) => {
      // prismarine-auth transmet la réponse brute de Microsoft : les champs
      // sont en snake_case (user_code / verification_uri).
      const code = (data && (data.user_code || data.userCode || data.code)) || ''
      const uri = (data && (data.verification_uri || data.verificationUri)) || 'https://microsoft.com/link'
      if (!code) {
        this.pushLog('error', 'Microsoft : code d’appareil introuvable dans la réponse — relance la connexion.')
        return
      }
      this.pushLog('info', `Microsoft : ouvre ${uri} et saisis le code ${code} (valable ~15 min).`)
      this.pushLog('system', `Lien direct (code pré-rempli) : ${uri}?otc=${code}`)
    }

    if (account === 'premium' && (params.accessToken || params.refreshToken)) {
      try {
        const seeded = await seedPremiumTokens({
          authTitle,
          deviceType,
          accessToken: String(params.accessToken || '').trim(),
          refreshToken: String(params.refreshToken || '').trim(),
        })
        if (seeded.rejected) {
          this.pushLog(
            'error',
            'Microsoft a refusé les jetons fournis : ce refresh token a été émis pour un autre Client ID (souvent celui du launcher Java) et ne peut pas être réutilisé ici. ' +
              'Le cache est vidé, le bot passe au code d’appareil : ouvre le lien affiché ci-dessous et saisis le code UNE seule fois — ensuite les jetons sont mémorisés et rafraîchis automatiquement.'
          )
        } else if (seeded.checked) {
          this.pushLog('info', 'Jetons Microsoft enregistrés (cache local) et vérifiés auprès de Microsoft.')
        } else {
          this.pushLog('info', 'Jetons Microsoft enregistrés (cache local).')
        }
      } catch (err) {
        this.pushLog('error', `Jetons Microsoft illisibles : ${err.message}`)
      }
    }

    const botOptions = {
      host: connectHost,
      port: connectPort,
      fakeHost: viaTunnel ? host : undefined,
      username,
      auth: 'offline', // <- mode crack : pas de session Mojang
      version: version || false, // false = détection auto via ping
      brand, // imite un client Fabric plutôt que la marque par défaut « vanilla »
      hideErrors: true,
      checkTimeoutInterval: 90000,
      viewDistance: 'normal',
    }

    if (account === 'premium') {
      // On authentifie ici, étape par étape, avant de créer le bot : en cas
      // d'échec on sait exactement quoi corriger (jetons, Xbox Live, profil
      // Minecraft) au lieu d'un simple « erreur ». Les jetons obtenus sont
      // ensuite relus dans le cache par mineflayer, qui n'a plus rien à faire.
      const microsoftOk = await this._verifyMicrosoft({ authTitle, deviceType, onMsaCode })
      if (!microsoftOk.ok) {
        this.pushLog('error', 'Connexion annulée : l’authentification Microsoft a échoué (détail ci-dessus).')
        this.emit('status', 'offline')
        this.emit('state')
        return
      }
      Object.assign(botOptions, {
        auth: 'microsoft',
        username: PREMIUM_CACHE_KEY,
        flow: microsoftOk.flow || 'live',
        authTitle,
        deviceType,
        profilesFolder: AUTH_CACHE_DIR,
        onMsaCode,
      })
    }

    let bot
    try {
      bot = mineflayer.createBot(botOptions)
    } catch (err) {
      this.pushLog('error', `Connexion impossible : ${err.message}`)
      this.emit('status', 'offline')
      this.emit('state')
      return
    }

    // Les anti-bots (Sonar…) attendent la marque du client dès la phase de
    // configuration (paquet custom_payload minecraft:brand). mineflayer ne
    // l'envoie qu'une fois en jeu : trop tard, le serveur a déjà expulsé.
    sendConfigurationBrand(bot, brand)

    const sonar = attachSonar(bot._client, {
      onLog: (message) => this.pushLog('system', message),
      // La version n'est connue qu'après la détection / le login : on la lit à
      // la demande pour que la table de blocs de Sonar suive le protocole réel.
      protocol: () => bot.protocolVersion,
    })

    // Un `tick_end` avant chaque paquet de position (règle 26.3+), sauf pendant
    // la vérification Sonar où l'ordre des paquets est imposé par le module.
    installTickEndSync(bot._client, () => sonar.state.active)

    this.bot = bot
    this.emit('status', 'connecting')
    this.pushLog(
      'info',
      `Connexion à ${host}:${port}${viaTunnel ? ' via tunnel' : ''} · ${
        account === 'premium' ? 'compte premium (Microsoft)' : `pseudo « ${username} » · crack (offline)`
      }${version ? ` · MC ${version}` : ' · version auto'} · marque « ${brand} »`
    )
    this.emit('state')

    const alive = () => this.bot === bot

    bot.on('login', () => {
      if (!alive()) return
      this.pushLog('success', 'Authentification acceptée, entrée sur le serveur…')
      this._startClientTicks(bot)
      this.emit('status', 'online')
      this.emit('state')
    })

    bot.on('spawn', () => {
      if (!alive()) return
      const p = bot.entity && bot.entity.position
      const where = p ? ` en ${round(p.x)}, ${round(p.y)}, ${round(p.z)}` : ''
      this.pushLog('success', `Bot en jeu${where}.`)
      this.emit('state')
    })

    let gameLogged = null
    bot.on('game', () => {
      if (!alive()) return
      const mode = bot.game && bot.game.gameMode ? bot.game.gameMode : '?'
      const key = `${bot.version}|${mode}`
      // L'évènement « game » peut se déclencher plusieurs fois : on ne loggue qu'une fois.
      if (gameLogged !== key) {
        gameLogged = key
        this.pushLog('system', `Serveur en version ${bot.version} · mode de jeu ${mode}`)
      }
      // maxPlayers = 1 : serveur de vérification Sonar. Le vrai serveur a une
      // capacité supérieure : la route IP est donc validée, on remet le
      // compteur de tentatives à zéro.
      if (bot.game && bot.game.maxPlayers > 1) this._ipRetries = 0
      this.emit('state')
    })

    bot.on('message', (jsonMsg) => {
      if (!alive()) return
      const text = textOf(jsonMsg).trim()
      if (!text) return
      const chat = /^<([^>\s]{1,20})>\s?([\s\S]*)$/.exec(text)
      if (chat) this.pushLog('chat', chat[2], { player: chat[1] })
      else this.pushLog('system', text)
    })

    bot.on('windowOpen', (win) => {
      if (!alive()) return
      this.pushLog('action', `Menu ouvert : ${textOf(win.title) || win.type} (${win.slots.length} slots)`)
      this.emit('state')
    })

    bot.on('windowClose', () => {
      if (!alive()) return
      this.pushLog('action', 'Menu fermé')
      this.emit('state')
    })

    bot.on('death', () => {
      if (!alive()) return
      this.pushLog('error', 'Le bot est mort.')
      this.emit('state')
    })

    bot.on('playerJoined', (p) => {
      if (!alive()) return
      this.pushLog('info', `${p.username} a rejoint le serveur.`)
      this.emit('state')
    })

    bot.on('playerLeft', (p) => {
      if (!alive()) return
      this.pushLog('info', `${p.username} a quitté le serveur.`)
      this.emit('state')
    })

    bot.on('error', (err) => {
      if (!alive()) return
      const message = String(err && err.message ? err.message : err)
      this.pushLog('error', `Erreur : ${message}`)
      // 403 de Microsoft : le client ID envoyé n'a pas le droit de demander un
      // jeton Xbox (c'était le cas du client « launcher Java »).
      if (account === 'premium' && /^403\b|XErr[: ]+\d+|invalid_grant/i.test(message)) {
        this.pushLog('system', `Microsoft : ${explainPremiumError(err)}`)
      }
    })

    bot.on('kicked', (reason) => {
      if (!alive()) return
      const text = textOf(reason).trim()
      this.pushLog('error', `Expulsé par le serveur : ${text || 'raison inconnue'}`)

      // Sonar valide le client puis demande une reconnexion : la suivante est
      // transférée directement au vrai serveur.
      if (/réussi la vérification|reussi la verification|you (have )?passed/i.test(text)) {
        this._sonarRetries = (this._sonarRetries || 0) + 1
        if (this._sonarRetries <= 3) {
          const options = { ...this.options }
          // Sonar refuse une reconnexion trop rapide (« interdit d'entrer »).
          // SONAR_RECONNECT_MS permet de raccourcir l'attente quand la route IP
          // de sortie doit être réutilisée au plus vite.
          const delay = Number(process.env.SONAR_RECONNECT_MS) || 60000
          this.pushLog('success', `Vérification Sonar réussie — reconnexion dans ${Math.round(delay / 1000)} s…`)
          setTimeout(() => {
            if (this.bot === null) this.connect(options)
          }, delay)
        }
      } else if (/vpn|proxy|anonymiseur|pays\s*:/i.test(text)) {
        const country = (/pays\s*:\s*([^\s·]+)/i.exec(text) || [])[1] || '?'
        const appeal = (/jarvisguard\.com\/a\/[A-Za-z0-9]+/i.exec(text) || [])[0]
        // Via le relais, chaque connexion du Worker sort par une IP différente :
        // on retente. En local l'IP ne change pas : insister ne sert à rien (et
        // peut faire blacklister le pseudo), donc on s'arrête et on donne le
        // lien d'appel Jarvis.
        // Sans pays ni lien d'appel, c'est le blocage « hébergeur/datacenter » :
        // insister ne sert à rien, Jarvis ne laisse jamais passer une IP de datacenter.
        const max = this._viaTunnel ? 12 : country === '?' ? 1 : 3
        this._ipRetries = (this._ipRetries || 0) + 1
        if (this._ipRetries <= max) {
          const options = { ...this.options }
          this.pushLog('info', `Jarvis bloque ${this._viaTunnel ? "l'IP du relais" : 'ton IP'} (pays : ${country}) — nouvelle tentative dans 4 s (${this._ipRetries}/${max})…`)
          setTimeout(() => {
            if (this.bot === null) this.connect(options)
          }, 4000)
        } else if (this._viaTunnel) {
          this.pushLog('error', 'Jarvis bloque toutes les IP du relais — lance le bot sans tunnel depuis une connexion résidentielle.')
        } else {
          const who = country === '?' ? 'cette IP (hébergeur/datacenter)' : `ton IP (pays : ${country})`
          const hint = appeal ? ` Fais l'appel : https://${appeal}, ou lance` : ' Lance'
          this.pushLog('error', `Jarvis bloque ${who}.${hint} le bot depuis une connexion maison ou 4G (VPN coupé) : depuis un hébergeur, ça ne passera jamais.`)
        }
      } else if (/interdit d.entrer|too fast|patienter/i.test(text)) {
        this._sonarRetries = (this._sonarRetries || 0) + 1
        if (this._sonarRetries <= 3) {
          const options = { ...this.options }
          this.pushLog('info', 'Serveur encore en cooldown — nouvelle tentative dans 90 s…')
          setTimeout(() => {
            if (this.bot === null) this.connect(options)
          }, 90000)
        }
      }
    })

    bot.on('end', (reason) => {
      if (!alive()) return
      this._stopClientTicks()
      this.bot = null
      this.pushLog('error', `Déconnecté${reason ? ` (${reason})` : ''}.`)
      this.emit('status', 'offline')
      this.emit('state')
    })
  }

  /**
   * Authentification Microsoft détaillée, avant la connexion au serveur.
   * Étapes : jetons MSA (cache ou code d'appareil) → jetons Xbox Live → profil
   * Minecraft Java. Chaque étape produit une ligne lisible dans le panel.
   *
   * Si Xbox Live refuse (403), on retente une fois avec le flux « sisu », qui
   * obtient ses jetons autrement (sisu.xboxlive.com au lieu de
   * title.auth.xboxlive.com) sans redemander de code d'appareil.
   */
  async _verifyMicrosoft({ authTitle, deviceType, onMsaCode, flow = 'live' }) {
    installFetchProbe()
    await this._checkClock()

    const attempts = [{ flow, authTitle, deviceType }]
    if (flow === 'live') attempts.push({ flow: 'sisu', authTitle, deviceType })

    let last = null
    for (let i = 0; i < attempts.length; i++) {
      const attempt = attempts[i]
      if (i > 0) {
        // Second essai : on réutilise le jeton Microsoft déjà obtenu et on
        // repart de jetons Xbox Live neufs.
        shareLiveTokenToSisu(PREMIUM_CACHE_KEY)
        resetXblCache(PREMIUM_CACHE_KEY)
        this.pushLog('system', `Microsoft : nouvel essai avec le flux « ${attempt.flow} »…`)
      }
      last = await this._tryMicrosoftFlow(attempt, onMsaCode)
      if (last.ok) return last
      if (last.step === 'configuration') break
    }

    this.pushLog(
      'error',
      'Connexion annulée : Xbox Live refuse toujours les jetons. ' +
        'Vérifie l’heure de Windows (synchronisation automatique) et que le compte a bien un profil Xbox sur https://www.xbox.com — ' +
        'sinon envoie-moi la ligne « Xbox Live — … » ci-dessus, elle nomme l’appel refusé.'
    )
    return { ok: false }
  }

  /** Un essai d'authentification complet avec un flux donné. */
  async _tryMicrosoftFlow({ flow, authTitle, deviceType }, onMsaCode) {
    let auth
    try {
      auth = new Authflow(PREMIUM_CACHE_KEY, AUTH_CACHE_DIR, { flow, authTitle, deviceType }, onMsaCode)
    } catch (err) {
      this.pushLog('error', `Microsoft : configuration invalide — ${explainPremiumError(err)}`)
      return { ok: false, step: 'configuration' }
    }

    this.pushLog('system', `Microsoft : vérification du compte (flux « ${flow} », client ${authTitle})…`)
    try {
      await auth.getXboxToken()
      this.pushLog('success', 'Microsoft : jeton Xbox Live obtenu.')
    } catch (err) {
      this.pushLog('error', `Microsoft : Xbox Live — ${authFailureDetail(err)}`)
      return { ok: false, step: 'xbox', flow }
    }

    try {
      const mc = await auth.getMinecraftJavaToken({ fetchProfile: true })
      const name = (mc && mc.profile && mc.profile.name) || ''
      if (!name) {
        this.pushLog('error', 'Microsoft : ce compte n’a pas de profil Minecraft Java (jeu non acheté sur ce compte, ou Xbox Live sans Minecraft).')
        return { ok: false, step: 'profil', flow }
      }
      this.pushLog('success', `Microsoft : compte Minecraft « ${name} » prêt.`)
      return { ok: true, flow }
    } catch (err) {
      this.pushLog('error', `Microsoft : profil Minecraft — ${authFailureDetail(err)}`)
      return { ok: false, step: 'minecraft', flow }
    }
  }

  /** Signale un décalage d'horloge : il invalide la signature des appels XBL. */
  async _checkClock() {
    const skew = await measureClockSkewMs()
    if (skew == null) return
    const seconds = Math.round(skew / 1000)
    if (Math.abs(seconds) < 120) return
    this.pushLog(
      'error',
      `Horloge du PC décalée de ${seconds} s par rapport à Microsoft : les requêtes Xbox Live signées seront refusées (403). ` +
        'Active « Heure et langue › Définir l’heure automatiquement » (ou `w32tm /resync`), puis relance.'
    )
  }

  /**
   * Fidélité protocolaire : depuis 1.21.2 un vrai client envoie « tick_end »
   * à chaque tick (50 ms), « player_input » quand ses touches changent et
   * acquitte les lots de chunks. Sans ça, un anti-bot comme Sonar voit un
   * client non vanilla et coupe la connexion.
   */
  _startClientTicks(bot) {
    this._stopClientTicks()
    const client = bot._client
    if (!client) return
    let tickOk = true
    let inputOk = true
    let lastInputs = null

    // Le paquet « player_input » attend un objet de booléens (bitflags protodef).
    const readInputs = () => {
      const state = (key) => {
        try {
          return Boolean(bot.getControlState(key))
        } catch (_) {
          return false
        }
      }
      return {
        forward: state('forward'),
        backward: state('back'),
        left: state('left'),
        right: state('right'),
        jump: state('jump'),
        shift: state('sneak'),
        sprint: state('sprint'),
      }
    }

    this._tickTimer = setInterval(() => {
      if (this.bot !== bot || client.state !== 'play') return
      if (tickOk) {
        try {
          client.write('tick_end', {})
        } catch (_) {
          tickOk = false
        }
      }
      if (inputOk) {
        const inputs = readInputs()
        const key = Object.entries(inputs).filter(([, v]) => v).map(([k]) => k).join('+')
        if (key !== lastInputs) {
          try {
            client.write('player_input', { inputs })
            lastInputs = key
          } catch (_) {
            inputOk = false
          }
        }
      }
    }, 50)

    client.on('chunk_batch_finished', (packet) => {
      try {
        client.write('chunk_batch_received', { chunksPerTick: (packet && packet.batchSize) || 1 })
      } catch (_) {
        /* version sans lots de chunks */
      }
    })

    // SONAR_TRACE=1 : journalise chaque paquet reçu (utile pour déboguer une vérif anti-bot).
    if (process.env.SONAR_TRACE === '1') {
      client.on('packet', (data, meta) => {
        if (!meta || !meta.name) return
        this.pushLog('system', `↓ ${meta.state || ''} ${meta.name}`)
      })
    }
  }

  _stopClientTicks() {
    if (this._tickTimer) {
      clearInterval(this._tickTimer)
      this._tickTimer = null
    }
  }

  disconnect() {
    this._stopClientTicks()
    const bot = this.bot
    this.bot = null
    if (bot) {
      try {
        bot.quit('Déconnexion demandée depuis le panel')
      } catch (_) {
        /* ignore */
      }
    }
    this.emit('status', 'offline')
    this.emit('state')
  }

  /* ------------------------------------------------------------------ */
  /* Lecture de l'état                                                  */
  /* ------------------------------------------------------------------ */

  inventoryView() {
    const bot = this.bot
    const inv = bot && bot.inventory
    if (!inv) return { main: [], armor: [], offhand: null, heldSlot: 0 }
    const slots = inv.slots || []
    const main = []
    for (let i = 9; i < 45; i++) main.push({ slot: i, item: itemView(slots[i]) })
    return {
      main, // 0-26 = rangées d'inventaire, 27-35 = barre rapide
      armor: [5, 6, 7, 8].map((i) => ({ slot: i, item: itemView(slots[i]) })),
      offhand: { slot: 45, item: itemView(slots[45]) },
      heldSlot: typeof bot.quickBarSlot === 'number' ? bot.quickBarSlot : 0,
    }
  }

  windowView() {
    const win = this.bot && this.bot.currentWindow
    if (!win) return null
    return {
      id: win.id,
      type: win.type,
      title: textOf(win.title),
      inventoryStart: win.inventoryStart,
      hotbarStart: win.hotbarStart,
      slots: win.slots.map((item, i) => ({ slot: i, item: itemView(item) })),
    }
  }

  snapshot() {
    const bot = this.bot
    if (!bot) {
      return { status: 'offline', options: this.options, player: null, players: [], inventory: null, window: null }
    }

    const entity = bot.entity
    const pos = entity && entity.position
    const game = bot.game || {}

    return {
      status: this.status,
      options: this.options,
      username: bot.username,
      version: bot.version,
      protocol: bot.protocolVersion,
      ping: bot.player && typeof bot.player.ping === 'number' ? bot.player.ping : null,
      health: typeof bot.health === 'number' ? round(bot.health) : null,
      maxHealth: 20,
      food: typeof bot.food === 'number' ? round(bot.food) : null,
      experience: bot.experience ? { level: bot.experience.level, points: bot.experience.points } : null,
      gameMode: game.gameMode || null,
      dimension: game.dimension || null,
      position: pos ? { x: round(pos.x), y: round(pos.y), z: round(pos.z) } : null,
      yaw: entity ? round(entity.yaw, 3) : 0,
      pitch: entity ? round(entity.pitch, 3) : 0,
      onGround: entity ? Boolean(entity.onGround) : false,
      heldSlot: typeof bot.quickBarSlot === 'number' ? bot.quickBarSlot : 0,
      entities: Object.keys(bot.entities || {}).length,
      players: Object.values(bot.players || {})
        .filter((p) => p && p.username)
        .map((p) => ({ username: p.username, ping: typeof p.ping === 'number' ? p.ping : null }))
        .sort((a, b) => a.username.localeCompare(b.username)),
      inventory: this.inventoryView(),
      window: this.windowView(),
    }
  }

  /* ------------------------------------------------------------------ */
  /* Actions                                                            */
  /* ------------------------------------------------------------------ */

  chat(text) {
    const value = String(text == null ? '' : text).trim()
    if (!value) return
    const bot = this.requireBot()
    bot.chat(value)
    if (value.startsWith('/')) this.pushLog('out', `Commande envoyée : ${value}`)
    else this.pushLog('out', `Message envoyé : ${value}`)
  }

  /** Clic sur un slot : button 0=gauche 1=droit, mode 0=normal 1=shift 4=jeter */
  click(slot, button = 0, mode = 0) {
    const bot = this.requireBot()
    const win = bot.currentWindow
    const size = win ? win.slots.length : 45
    const index = Number(slot)
    if (!Number.isInteger(index) || index < 0 || index >= size) {
      throw new Error(`Slot invalide (${slot}).`)
    }
    const btn = Number(button) === 1 ? 1 : 0
    const clickMode = [0, 1, 4].includes(Number(mode)) ? Number(mode) : 0
    bot.clickWindow(index, btn, clickMode).catch((err) => {
      this.pushLog('error', `Clic refusé sur le slot ${index} : ${err.message}`)
    })
    this.pushLog('action', `${clickLabel(btn, clickMode)} sur le slot ${index}`)
    setTimeout(() => this.emit('state'), 120)
  }

  /** Jette l'item d'un slot (un seul ou tout le stack). */
  drop(slot, all = false) {
    const bot = this.requireBot()
    const index = Number(slot)
    if (!Number.isInteger(index) || index < 0 || index > 45) throw new Error(`Slot invalide (${slot}).`)
    const win = bot.currentWindow

    if (win) {
      if (index >= win.slots.length) throw new Error('Ce slot n’existe pas dans ce menu.')
      const item = win.slots[index]
      if (!item) throw new Error('Ce slot est vide.')
      bot.clickWindow(index, all ? 0 : 1, 4).catch((err) => {
        this.pushLog('error', `Action refusée : ${err.message}`)
      })
      this.pushLog('action', `Jette ${all ? 'tout le stack de ' : '1 × '}${item.displayName || item.name}`)
    } else {
      const item = bot.inventory.slots[index]
      if (!item) throw new Error('Ce slot est vide.')
      bot.toss(item.type, null, all ? item.count : 1).catch((err) => {
        this.pushLog('error', `Action refusée : ${err.message}`)
      })
      this.pushLog('action', `Jette ${all ? `tout (${item.count})` : '1 ×'} ${item.displayName || item.name}`)
    }
    setTimeout(() => this.emit('state'), 180)
  }

  /** Équipe l'item d'un slot d'inventaire (ou le met en main). */
  equip(slot) {
    const bot = this.requireBot()
    const index = Number(slot)
    const item = bot.inventory.slots[index]
    if (!item) throw new Error('Ce slot est vide.')
    const destination = equipDestination(item.name)
    bot.equip(item.type, destination).then(
      () => this.pushLog('action', `${item.displayName || item.name} équipé (${destination}).`),
      (err) => this.pushLog('error', `Équipement impossible : ${err.message}`)
    )
    setTimeout(() => this.emit('state'), 250)
  }

  /** Utilise l'item en main (clic droit). */
  useItem(offhand = false) {
    const bot = this.requireBot()
    bot.activateItem(Boolean(offhand))
    this.pushLog('action', `Utilisation de l’item en ${offhand ? 'main gauche' : 'main'}.`)
  }

  closeWindow() {
    const bot = this.requireBot()
    if (!bot.currentWindow) return
    bot.closeWindow(bot.currentWindow)
    this.pushLog('action', 'Fermeture du menu.')
    setTimeout(() => this.emit('state'), 150)
  }

  control(direction, state) {
    const bot = this.requireBot()
    if (!CONTROL_KEYS.includes(direction)) throw new Error(`Contrôle inconnu : ${direction}`)
    bot.setControlState(direction, Boolean(state))
  }

  look(yaw, pitch) {
    const bot = this.requireBot()
    bot.look(Number(yaw) || 0, Number(pitch) || 0, true)
  }

  lookAtPlayer(username) {
    const bot = this.requireBot()
    const target = (bot.players || {})[username]
    if (!target || !target.entity) throw new Error(`Impossible de voir ${username} pour l’instant.`)
    const height = target.entity.height || 1.8
    bot.lookAt(target.entity.position.offset(0, height * 0.85, 0))
    this.pushLog('action', `Regarde ${username}.`)
  }

  hotbar(index) {
    const bot = this.requireBot()
    const i = Number(index)
    if (!Number.isInteger(i) || i < 0 || i > 8) throw new Error('Slot de barre rapide invalide.')
    bot.setQuickBarSlot(i)
    this.pushLog('action', `Slot rapide ${i + 1} sélectionné.`)
    setTimeout(() => this.emit('state'), 80)
  }

  stopControls() {
    const bot = this.requireBot()
    bot.clearControlStates()
    this.pushLog('action', 'Tous les contrôles relâchés.')
  }

  /** Clic sur un slot « à la souris » : position dans le slot (0-1) → mode mineflayer. */
  clickAt(slot, button = 0, mode = 0) {
    this.click(slot, button, mode)
  }
}

module.exports = {
  BotController,
  CONTROL_KEYS,
  installTickEndSync,
  seedPremiumTokens,
  onAuthWarning,
  explainPremiumError,
  authFailureDetail,
  installFetchProbe,
  lastAuthFailure,
  measureClockSkewMs,
  authCacheFile,
  shareLiveTokenToSisu,
  resetXblCache,
}
