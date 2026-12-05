'use strict'

const $ = (id) => document.getElementById(id)

let state = null
let options = { host: 'elysiasmp.com', port: 25565, username: 'NTH_OFF2', version: '1.21.11', brand: 'fabric' }
let selected = null // { source: 'window' | 'inventory', slot, item }
let logs = []
let socket = null
let sprintOn = false

/* ------------------------------------------------------------------ */
/* Utilitaires                                                         */
/* ------------------------------------------------------------------ */

const esc = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

function fmtTime(t) {
  return new Date(t || Date.now()).toLocaleTimeString('fr-FR', { hour12: false })
}

function glyph(name) {
  const n = String(name || '').replace('minecraft:', '')
  if (n.includes('sword')) return '🗡️'
  if (n.includes('pickaxe')) return '⛏️'
  if (n.includes('shovel')) return '🥄'
  if (n.includes('axe')) return '🪓'
  if (n.includes('hoe')) return '🌾'
  if (n.includes('bow') || n.includes('arrow')) return '🏹'
  if (n.includes('helmet')) return '🪖'
  if (n.includes('chestplate') || n === 'elytra') return '🥋'
  if (n.includes('leggings')) return '👖'
  if (n.includes('boots')) return '🥾'
  if (n.includes('shield')) return '🛡️'
  if (n.includes('potion') || n.includes('bottle')) return '🧪'
  if (n.includes('shulker')) return '📦'
  if (n.includes('chest') || n.includes('barrel') || n.includes('furnace') || n.includes('hopper')) return '🧰'
  if (n.includes('tnt')) return '💥'
  if (n.includes('torch') || n.includes('lantern') || n.includes('campfire')) return '🔥'
  if (n.includes('coal') || n.includes('charcoal')) return '⚫'
  if (n.includes('diamond') || n.includes('emerald') || n.includes('ingot') || n.includes('nugget')) return '💎'
  if (n.includes('ender')) return '🔮'
  if (n.includes('book') || n.includes('paper') || n.includes('map')) return '📖'
  if (n.includes('seed') || n.includes('wheat') || n.includes('flower') || n.includes('sapling') || n.includes('sugar')) return '🌱'
  if (n.includes('fish') || n.includes('cod') || n.includes('salmon')) return '🐟'
  if (n.includes('apple') || n.includes('bread') || n.includes('cooked') || n.includes('beef') || n.includes('pork') ||
      n.includes('chicken') || n.includes('mutton') || n.includes('carrot') || n.includes('potato') || n.includes('stew') ||
      n.includes('cookie') || n.includes('melon') || n.includes('rabbit') || n.includes('golden')) return '🍖'
  if (n.includes('bucket')) return '🪣'
  if (n.includes('log') || n.includes('plank') || n.includes('wood') || n.includes('stone') || n.includes('cobble') ||
      n.includes('dirt') || n.includes('sand') || n.includes('gravel') || n.includes('wool') || n.includes('concrete') ||
      n.includes('glass') || n.includes('brick') || n.includes('terracotta') || n.includes('deepslate') ||
      n.includes('netherrack') || n.includes('block')) return '🧱'
  if (n.includes('stick') || n.includes('string') || n.includes('bone') || n.includes('leather')) return '🦴'
  return '📦'
}

function toast(message) {
  const node = $('toast')
  node.textContent = message
  node.hidden = false
  clearTimeout(toast._timer)
  toast._timer = setTimeout(() => {
    node.hidden = true
  }, 3200)
}

/* ------------------------------------------------------------------ */
/* WebSocket                                                           */
/* ------------------------------------------------------------------ */

function setLink(up) {
  const node = $('link-state')
  node.textContent = up ? 'panel connecté' : 'panel hors ligne'
  node.classList.toggle('on', up)
  node.classList.toggle('off', !up)
}

function send(payload) {
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload))
  else toast('Le panel n’est pas connecté au serveur.')
}

function connectSocket() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  socket = new WebSocket(`${proto}://${location.host}/ws`)

  socket.addEventListener('open', () => setLink(true))
  socket.addEventListener('close', () => {
    setLink(false)
    setTimeout(connectSocket, 2000)
  })
  socket.addEventListener('message', (event) => {
    let msg
    try {
      msg = JSON.parse(event.data)
    } catch (_) {
      return
    }
    handleMessage(msg)
  })
}

function handleMessage(msg) {
  switch (msg.type) {
    case 'hello':
      state = msg.state
      if (msg.options) {
        options = Object.assign(options, msg.options)
        fillForm()
      }
      if (Array.isArray(msg.logs)) {
        logs = msg.logs.slice(-400)
        renderLog()
      }
      render()
      break
    case 'state':
      state = msg.state
      render()
      break
    case 'status':
      if (!state) state = { status: msg.status }
      state.status = msg.status
      renderStatusPill()
      break
    case 'log':
      pushLog(msg.entry)
      break
    case 'error':
      pushLog({ t: Date.now(), level: 'error', message: msg.message })
      toast(msg.message)
      break
  }
}

/* ------------------------------------------------------------------ */
/* Formulaire de connexion                                             */
/* ------------------------------------------------------------------ */

function syncAuthFields() {
  const premium = $('input-auth').value === 'premium'
  $('premium-fields').hidden = !premium
  $('input-username').disabled = premium
}

function fillForm() {
  $('input-host').value = options.host || 'elysiasmp.com'
  $('input-port').value = options.port || 25565
  $('input-username').value = options.username || 'NTH_OFF2'
  $('input-version').value = options.version || ''
  $('input-brand').value = options.brand || 'fabric'
  $('input-auth').value = options.auth === 'premium' ? 'premium' : 'crack'
  syncAuthFields()
}

$('input-auth').addEventListener('change', syncAuthFields)

$('connect-form').addEventListener('submit', (event) => {
  event.preventDefault()
  const auth = $('input-auth').value === 'premium' ? 'premium' : 'crack'
  const payload = {
    host: $('input-host').value.trim(),
    port: Number($('input-port').value) || 25565,
    username: $('input-username').value.trim(),
    version: $('input-version').value,
    brand: $('input-brand').value,
    auth,
  }
  if (auth === 'premium') {
    payload.accessToken = $('input-access-token').value.trim()
    payload.refreshToken = $('input-refresh-token').value.trim()
    payload.authTitle = $('input-auth-title').value.trim()
  }
  send({ type: 'connect', payload })
  // Les jetons partent une seule fois au serveur : on ne les garde pas dans la page.
  if (auth === 'premium') {
    $('input-access-token').value = ''
    $('input-refresh-token').value = ''
  }
})

$('btn-disconnect').addEventListener('click', () => send({ type: 'disconnect' }))

$('btn-ping').addEventListener('click', async () => {
  const box = $('ping-result')
  box.hidden = false
  box.classList.remove('err')
  box.textContent = 'Interrogation du serveur…'
  try {
    const res = await fetch('/api/ping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: $('input-host').value.trim(), port: Number($('input-port').value) || 25565 }),
    })
    const data = await res.json()
    if (!data.ok) throw new Error(data.error || 'Ping échoué')
    const motd = String(data.motd || '').replace(/§./g, '')
    box.innerHTML =
      `<b>${esc(data.host)}:${esc(data.port)}</b> · version <b>${esc(data.version || '?')}</b> (proto ${esc(data.protocol || '?')})<br/>` +
      `Joueurs : <b>${esc(data.online ?? '?')}/${esc(data.max ?? '?')}</b><br/>` +
      `MOTD : ${esc(motd || '—')}`
  } catch (err) {
    box.classList.add('err')
    box.textContent = `Serveur injoignable : ${err.message}`
  }
})

/* ------------------------------------------------------------------ */
/* Rendu                                                               */
/* ------------------------------------------------------------------ */

function render() {
  renderStatusPill()
  renderStats()
  renderPlayers()
  renderWindow()
  renderInventory()
  renderSelection()
  renderHotbar()
}

function renderStatusPill() {
  const status = (state && state.status) || 'offline'
  const pill = $('status-pill')
  pill.dataset.status = status
  $('status-text').textContent =
    status === 'online' ? `En jeu · ${state.username || 'bot'}` : status === 'connecting' ? 'Connexion…' : 'Hors ligne'
}

function renderStats() {
  const s = state
  const online = s && s.status !== 'offline'
  const health = online && typeof s.health === 'number' ? s.health : 0
  const food = online && typeof s.food === 'number' ? s.food : 0

  $('bar-health').style.width = `${Math.max(0, Math.min(100, (health / 20) * 100))}%`
  $('bar-food').style.width = `${Math.max(0, Math.min(100, (food / 20) * 100))}%`
  $('txt-health').textContent = online ? `${health} / 20` : '—'
  $('txt-food').textContent = online ? `${food} / 20` : '—'

  $('stat-version').textContent = online ? s.version || '—' : '—'
  $('stat-ping').textContent = online && s.ping != null ? `${s.ping} ms` : '—'
  $('stat-pos').textContent = online && s.position ? `${s.position.x} ${s.position.y} ${s.position.z}` : '—'
  $('stat-dim').textContent = online ? String(s.dimension || '—').replace('minecraft:', '') : '—'
  $('stat-mode').textContent = online ? s.gameMode || '—' : '—'
  $('stat-entities').textContent = online ? s.entities ?? '—' : '—'
}

function renderPlayers() {
  const list = $('players-list')
  const players = (state && state.players) || []
  $('players-count').textContent = players.length

  if (!players.length) {
    list.innerHTML = '<li class="empty-line">Aucun joueur.</li>'
    return
  }

  list.innerHTML = players
    .map(
      (p) => `<li>
        <span class="player-name">${esc(p.username)}</span>
        <span class="player-ping">${p.ping != null ? `${p.ping} ms` : '—'}</span>
        <button class="player-btn" data-look="${esc(p.username)}" title="Faire regarder ce joueur au bot">👁</button>
      </li>`
    )
    .join('')
}

function slotCell(entry, source, extra = '') {
  const item = entry.item
  const isSelected = selected && selected.source === source && selected.slot === entry.slot
  const classes = ['slot']
  if (!item) classes.push('empty')
  if (isSelected) classes.push('sel')
  if (extra) classes.push(extra)

  if (!item) {
    return `<button class="${classes.join(' ')}" data-source="${source}" data-slot="${entry.slot}" title="Slot ${entry.slot} · vide"></button>`
  }

  const label = item.displayName || item.name
  return `<button class="${classes.join(' ')}" data-source="${source}" data-slot="${entry.slot}" title="${esc(label)} ×${item.count}">
    <span class="glyph">${glyph(item.name)}</span>
    <span class="slot-name">${esc(label.replace(/_/g, ' '))}</span>
    ${item.count > 1 ? `<span class="count">${item.count}</span>` : ''}
  </button>`
}

function grid(entries, source, opts = {}) {
  return `<div class="slots">${entries.map((entry) => slotCell(entry, source, opts.extra ? opts.extra(entry) : '')).join('')}</div>`
}

function renderWindow() {
  const zone = $('window-slots')
  const win = state && state.window
  const closeBtn = $('btn-close-window')

  if (!win) {
    $('window-title').textContent = 'Aucun menu ouvert'
    $('window-sub').textContent = 'Ouvre un coffre, un shop ou un menu en jeu pour l’afficher ici.'
    closeBtn.hidden = true
    zone.innerHTML = `<div class="placeholder"><span class="ph-icon">🪟</span><p>Les menus du serveur apparaîtront ici.<br/>Clique sur un slot pour interagir.</p></div>`
    return
  }

  $('window-title').textContent = win.title || win.type || 'Menu'
  $('window-sub').textContent = `${win.slots.length} slots · ${String(win.type || '').replace('minecraft:', '')}`
  closeBtn.hidden = false

  const contentStart = win.inventoryStart > 0 ? win.inventoryStart : win.slots.length
  const content = win.slots.slice(0, contentStart)
  const playerPart = win.slots.slice(contentStart)

  let html = grid(content, 'window')
  if (playerPart.length) {
    html += `<p class="card-sub" style="margin:14px 0 8px">Inventaire du joueur</p>`
    html += grid(playerPart, 'window')
  }
  zone.innerHTML = html
}

function inventoryData() {
  if (!state || state.status === 'offline') return { entries: [], source: 'inventory', hotbarStart: 27, armor: [] }

  if (state.window) {
    const start = state.window.inventoryStart || 0
    return {
      entries: state.window.slots.slice(start, start + 36),
      source: 'window',
      hotbarStart: -1,
      armor: [],
    }
  }

  const inv = state.inventory
  if (!inv) return { entries: [], source: 'inventory', hotbarStart: 27, armor: [] }
  return {
    entries: inv.main,
    source: 'inventory',
    hotbarStart: 27,
    armor: [...(inv.armor || []), inv.offhand].filter(Boolean),
  }
}

function renderInventory() {
  const zone = $('inv-slots')
  const armorRow = $('armor-row')
  const data = inventoryData()

  if (!state || state.status === 'offline') {
    $('inv-sub').textContent = '36 slots · barre rapide en bas'
    armorRow.innerHTML = ''
    zone.innerHTML = '<div class="placeholder small"><p>Connecte le bot pour voir son inventaire.</p></div>'
    return
  }

  const entries = data.entries || []
  if (!entries.length) {
    zone.innerHTML = '<div class="placeholder small"><p>Inventaire vide.</p></div>'
    armorRow.innerHTML = ''
    return
  }

  if (data.hotbarStart > 0) {
    const main = entries.slice(0, data.hotbarStart)
    const hotbar = entries.slice(data.hotbarStart)
    const held = (state.inventory && state.inventory.heldSlot) || 0
    zone.innerHTML =
      grid(main, data.source) +
      '<p class="card-sub" style="margin:12px 0 8px">Barre rapide</p>' +
      `<div class="slots">${hotbar
        .map((entry, index) => {
          const cell = slotCell(entry, data.source, index === held ? 'hot' : '')
          return cell.replace('<button class="', `<button data-hotkey="${index}" class="`)
        })
        .join('')}</div>`
    $('inv-sub').textContent = `${entries.filter((e) => e.item).length} item(s) · slot actif ${held + 1}`
  } else {
    zone.innerHTML = grid(entries, data.source)
    $('inv-sub').textContent = `${entries.filter((e) => e.item).length} item(s) · menu ouvert`
  }

  armorRow.innerHTML = (data.armor || []).length
    ? data.armor.map((entry) => slotCell(entry, data.source)).join('')
    : ''
}

function currentEntry(source, slot) {
  if (!state) return null
  if (source === 'window' && state.window) return state.window.slots.find((e) => e.slot === slot) || null
  if (state.inventory) {
    const all = [...state.inventory.main, ...(state.inventory.armor || []), state.inventory.offhand].filter(Boolean)
    return all.find((e) => e.slot === slot) || null
  }
  return null
}

function renderSelection() {
  const card = $('selection-card')
  if (!selected) {
    card.hidden = true
    return
  }

  const entry = currentEntry(selected.source, selected.slot)
  if (!entry) {
    selected = null
    card.hidden = true
    return
  }

  selected.item = entry.item
  card.hidden = false
  const item = entry.item

  if (!item) {
    $('sel-glyph').textContent = '▫'
    $('sel-name').textContent = `Slot ${selected.slot} (vide)`
    $('sel-meta').textContent = selected.source === 'window' ? 'Menu ouvert' : 'Inventaire'
    $('sel-actions').innerHTML = `<span class="card-sub">Aucune action : ce slot est vide.</span>`
    return
  }

  $('sel-glyph').textContent = glyph(item.name)
  $('sel-name').textContent = item.displayName || item.name
  $('sel-meta').textContent = `${item.name} · ×${item.count} · slot ${selected.slot}${
    selected.source === 'window' ? ' · menu' : ''
  }`

  const actions = [
    { action: 'click', button: 0, label: 'Clic gauche' },
    { action: 'click', button: 1, label: 'Clic droit' },
    { action: 'click', button: 0, mode: 1, label: 'Shift-clic' },
    { action: 'drop', all: false, label: 'Jeter 1' },
    { action: 'drop', all: true, label: 'Jeter tout' },
    { action: 'equip', label: 'Équiper', hidden: selected.source !== 'inventory' || Boolean(state && state.window) },
    { action: 'use', label: 'Utiliser' },
  ]

  $('sel-actions').innerHTML = actions
    .filter((a) => !a.hidden)
    .map(
      (a) =>
        `<button class="btn small ghost" data-action="${a.action}" data-button="${a.button ?? 0}" data-mode="${
          a.mode ?? 0
        }" data-all="${a.all ? '1' : '0'}">${a.label}</button>`
    )
    .join('')
}

function renderHotbar() {
  const node = $('hotbar')
  const held = (state && state.inventory && state.inventory.heldSlot) || 0
  node.innerHTML = Array.from({ length: 9 }, (_, index) => {
    const entries = state && state.window ? state.window.slots : state && state.inventory ? state.inventory.main : []
    const offset = state && state.window ? (state.window.hotbarStart || 0) : -1
    let entry = null
    if (state && state.window && offset >= 0) entry = entries[offset + index]
    else if (state && state.inventory) entry = state.inventory.main[27 + index]
    const item = entry && entry.item
    return `<button data-hotbar="${index}" class="${index === held ? 'active' : ''}" title="${
      item ? esc(item.displayName || item.name) : `Slot rapide ${index + 1}`
    }">${item ? glyph(item.name) : index + 1}</button>`
  }).join('')
}

/* ------------------------------------------------------------------ */
/* Console                                                             */
/* ------------------------------------------------------------------ */

function logLineHtml(entry) {
  const level = entry.level || 'info'
  const player = entry.player ? `<span class="log-player">&lt;${esc(entry.player)}&gt;</span> ` : ''
  return `<div class="log-line ${esc(level)}"><span class="log-time">${fmtTime(entry.t)}</span><span class="log-msg">${player}${esc(
    entry.message
  )}</span></div>`
}

function renderLog() {
  const node = $('log')
  node.innerHTML = logs.map(logLineHtml).join('')
  node.scrollTop = node.scrollHeight
}

function pushLog(entry) {
  if (!entry) return
  logs.push(entry)
  if (logs.length > 400) logs.shift()

  const node = $('log')
  const nearBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 80
  node.insertAdjacentHTML('beforeend', logLineHtml(entry))
  while (node.childElementCount > 400) node.removeChild(node.firstElementChild)
  if (nearBottom) node.scrollTop = node.scrollHeight
}

$('btn-clear-log').addEventListener('click', () => {
  logs = []
  $('log').innerHTML = ''
})

$('chat-form').addEventListener('submit', (event) => {
  event.preventDefault()
  const input = $('chat-input')
  const text = input.value.trim()
  if (!text) return
  send({ type: 'chat', text })
  input.value = ''
})

const COMMANDS = [
  {
    group: 'Téléportation',
    items: ['/spawn', '/sethome', '/home', '/delhome ', '/tpa ', '/tpahere ', '/tpaccept', '/tpdeny', '/rtp', '/warps', '/warp ', '/back'],
  },
  {
    group: 'Économie & shops',
    items: ['/balance', '/baltop', '/pay ', '/shop', '/ah', '/ah sell ', '/sell', '/kits', '/kit ', '/vote'],
  },
  { group: 'Social', items: ['/msg ', '/r ', '/list', '/seen ', '/friend', '/ignore ', '/party'] },
  {
    group: 'Infos & divers',
    items: ['/help', '/ping', '/tps', '/playtime', '/rules', '/discord', '/afk', '/ec', '/craft', '/sit'],
  },
]

function renderCommands() {
  const zone = $('cmd-groups')
  zone.innerHTML = COMMANDS.map(
    (group) => `<div class="cmd-group">
      <h3>${esc(group.group)}</h3>
      <div class="cmd-list">${group.items
        .map((cmd) => `<button class="chip" data-cmd="${esc(cmd)}">${esc(cmd.trim())}</button>`)
        .join('')}</div>
    </div>`
  ).join('')
}

// Un clic sur une commande (ou une puce) la prépare dans le champ du chat.
document.addEventListener('click', (event) => {
  const chip = event.target.closest('[data-cmd]')
  if (!chip) return
  const input = $('chat-input')
  input.value = chip.dataset.cmd
  input.focus()
})

/* ------------------------------------------------------------------ */
/* Interactions                                                        */
/* ------------------------------------------------------------------ */

document.addEventListener('click', (event) => {
  const slotBtn = event.target.closest('.slot')
  if (slotBtn) {
    const source = slotBtn.dataset.source
    const slot = Number(slotBtn.dataset.slot)
    const hotkey = slotBtn.dataset.hotkey
    if (hotkey != null && hotkey !== '' && !(state && state.window)) {
      send({ type: 'hotbar', index: Number(hotkey) })
    }
    selected = { source, slot, item: null }
    renderSelection()
    renderInventory()
    renderWindow()
    return
  }

  const lookBtn = event.target.closest('[data-look]')
  if (lookBtn) {
    send({ type: 'lookAtPlayer', username: lookBtn.dataset.look })
    return
  }

  const hotbarBtn = event.target.closest('[data-hotbar]')
  if (hotbarBtn) {
    send({ type: 'hotbar', index: Number(hotbarBtn.dataset.hotbar) })
    return
  }

  const actionBtn = event.target.closest('#sel-actions [data-action]')
  if (actionBtn && selected) {
    const action = actionBtn.dataset.action
    if (action === 'click') {
      send({ type: 'click', slot: selected.slot, button: Number(actionBtn.dataset.button), mode: Number(actionBtn.dataset.mode) })
    } else if (action === 'drop') {
      send({ type: 'drop', slot: selected.slot, all: actionBtn.dataset.all === '1' })
    } else if (action === 'equip') {
      send({ type: 'equip', slot: selected.slot })
    } else if (action === 'use') {
      send({ type: 'use' })
    }
  }
})

document.addEventListener('dblclick', (event) => {
  const slotBtn = event.target.closest('.slot')
  if (!slotBtn) return
  send({ type: 'click', slot: Number(slotBtn.dataset.slot), button: 0, mode: 0 })
})

$('btn-close-window').addEventListener('click', () => send({ type: 'closeWindow' }))

/* ---------------------------- déplacements ---------------------------- */

document.querySelectorAll('.pad-btn[data-dir]').forEach((btn) => {
  const dir = btn.dataset.dir

  if (dir === 'sprint') {
    btn.addEventListener('click', () => {
      sprintOn = !sprintOn
      btn.classList.toggle('active', sprintOn)
      send({ type: 'control', direction: 'sprint', state: sprintOn })
    })
    return
  }

  const press = () => {
    btn.classList.add('active')
    send({ type: 'control', direction: dir, state: true })
  }
  const release = () => {
    if (!btn.classList.contains('active')) return
    btn.classList.remove('active')
    send({ type: 'control', direction: dir, state: false })
  }

  btn.addEventListener('pointerdown', (event) => {
    event.preventDefault()
    btn.setPointerCapture?.(event.pointerId)
    press()
  })
  btn.addEventListener('pointerup', release)
  btn.addEventListener('pointercancel', release)
  btn.addEventListener('pointerleave', release)
})

$('btn-stop').addEventListener('click', () => {
  sprintOn = false
  document.querySelectorAll('.pad-btn[data-dir]').forEach((b) => b.classList.remove('active'))
  send({ type: 'stop' })
})

/* ------------------------------------------------------------------ */
/* Démarrage                                                           */
/* ------------------------------------------------------------------ */

fillForm()
renderCommands()
connectSocket()
