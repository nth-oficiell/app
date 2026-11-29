'use strict'

/**
 * Tunnel TCP-sur-WebSocket vers le relais Cloudflare (relay/worker.js).
 *
 * Utile quand la machine qui fait tourner le bot ne peut pas ouvrir de TCP vers
 * le port du serveur Minecraft (egress filtré, comme le sandbox du chat) mais
 * peut parler WSS sur 443.
 *
 * On expose un listener 127.0.0.1:<port aléatoire> qui recopie les octets bruts
 * dans une WebSocket ; mineflayer s'y connecte en local tout en gardant le vrai
 * nom d'hôte dans le handshake grâce à l'option fakeHost.
 */

const fs = require('fs')
const net = require('net')
const path = require('path')
const { WebSocket } = require('ws')

const TOKEN_FILE = path.join(__dirname, '..', '.relay-token')
const URL_FILE = path.join(__dirname, '..', '.relay-url')
const bridges = new Map()

function readToken() {
  if (process.env.MC_RELAY_TOKEN) return String(process.env.MC_RELAY_TOKEN).trim()
  try {
    return fs.readFileSync(TOKEN_FILE, 'utf8').trim()
  } catch (_) {
    return ''
  }
}

function readUrl() {
  if (process.env.MC_RELAY_URL) return String(process.env.MC_RELAY_URL).trim()
  try {
    return fs.readFileSync(URL_FILE, 'utf8').trim()
  } catch (_) {
    return ''
  }
}

function relayConfig() {
  const raw = readUrl()
  if (!raw) return null
  const token = readToken()
  if (!token) {
    console.warn('[relay] MC_RELAY_URL défini mais aucun jeton (.relay-token ou MC_RELAY_TOKEN)')
    return null
  }
  let url
  try {
    url = new URL(raw)
  } catch (_) {
    console.warn('[relay] MC_RELAY_URL invalide :', raw)
    return null
  }
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:'
  return { url, token }
}

function relayUrlFor(cfg, host, port) {
  const url = new URL(cfg.url.toString())
  url.searchParams.set('token', cfg.token)
  url.searchParams.set('host', host)
  url.searchParams.set('port', String(port))
  return url.toString()
}

/**
 * Démarre (une seule fois par cible) un pont local vers le relais.
 * @returns {Promise<number|null>} port local à donner à mineflayer, ou null si pas de relais configuré.
 */
function ensureBridge(host, port) {
  const cfg = relayConfig()
  if (!cfg) return Promise.resolve(null)

  const key = `${String(host).toLowerCase()}:${port}`
  if (bridges.has(key)) return bridges.get(key)

  const promise = new Promise((resolve, reject) => {
    const debug = Boolean(process.env.MC_RELAY_DEBUG)
    const server = net.createServer((socket) => {
      const ws = new WebSocket(relayUrlFor(cfg, host, port))
      ws.binaryType = 'nodebuffer'

      let open = false
      const pending = []
      if (debug) console.log('[relay] client local connecté')

      socket.on('data', (chunk) => {
        if (debug) console.log('[relay] -> ws', chunk.length, 'octets')
        if (open && ws.readyState === WebSocket.OPEN) ws.send(chunk)
        else pending.push(chunk)
      })
      socket.on('error', () => {
        try {
          ws.terminate()
        } catch (_) {}
      })
      socket.on('close', () => {
        try {
          ws.close()
        } catch (_) {}
      })

      ws.on('open', () => {
        open = true
        if (debug) console.log('[relay] ws ouverte,', pending.length, 'chunk(s) en attente')
        while (pending.length) ws.send(pending.shift())
      })
      ws.on('message', (data, isBinary) => {
        if (!isBinary) {
          if (debug) console.log('[relay] texte du relais :', data.toString())
          return
        }
        if (debug) console.log('[relay] <- ws', data.length, 'octets')
        if (!socket.destroyed) socket.write(data)
      })
      ws.on('close', () => {
        if (!socket.destroyed) socket.destroy()
      })
      ws.on('error', (err) => {
        if (!socket.destroyed) socket.destroy(err)
      })
    })

    server.on('error', (err) => {
      bridges.delete(key)
      reject(err)
    })
    server.listen(0, '127.0.0.1', () => {
      const { port: localPort } = server.address()
      console.log(`[relay] ${host}:${port} -> 127.0.0.1:${localPort} (tunnel ${cfg.url.host})`)
      resolve(localPort)
    })
  })

  bridges.set(key, promise)
  return promise
}

module.exports = { ensureBridge, relayConfig }
