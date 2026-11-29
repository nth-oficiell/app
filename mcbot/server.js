'use strict'

const path = require('path')
const http = require('http')
const express = require('express')
const { WebSocketServer } = require('ws')
const mc = require('minecraft-protocol')
const { BotController } = require('./lib/bot')
const { ensureBridge } = require('./lib/relay')

// PORT pour un lancement local, SERVER_PORT pour les hébergeurs type Pterodactyl (KataBump).
const PORT = Number(process.env.PORT) || Number(process.env.SERVER_PORT) || 3000

const app = express()
app.use(express.json({ limit: '32kb' }))
app.use(express.static(path.join(__dirname, 'public')))

const controller = new BotController()

/* ----------------------------- REST ----------------------------- */

app.get('/api/state', (req, res) => {
  res.json(controller.snapshot())
})

app.get('/api/logs', (req, res) => {
  res.json(controller.entries.slice(-200))
})

// Ping du serveur Minecraft : version, MOTD, joueurs en ligne.
app.post('/api/ping', async (req, res) => {
  const host = String((req.body && req.body.host) || 'elysiasmp.com').trim()
  const port = Number(req.body && req.body.port) || 25565
  try {
    // Même tunnel que le bot si le relais est configuré (egress 25565 filtré).
    let pingHost = host
    let pingPort = port
    try {
      const localPort = await ensureBridge(host, port)
      if (localPort) {
        pingHost = '127.0.0.1'
        pingPort = localPort
      }
    } catch (_) {}
    const data = await new Promise((resolve, reject) => {
      let done = false
      try {
        mc.ping({ host: pingHost, port: pingPort, fakeHost: pingHost === host ? undefined : host, closeTimeout: 9000 }, (err, result) => {
          if (done) return
          done = true
          if (err) reject(err)
          else resolve(result)
        })
      } catch (err) {
        if (!done) {
          done = true
          reject(err)
        }
      }
    })
    res.json({
      ok: true,
      host,
      port,
      version: data.version ? data.version.name : null,
      protocol: data.version ? data.version.protocol : null,
      motd: motdText(data.description),
      online: data.players ? data.players.online : null,
      max: data.players ? data.players.max : null,
      sample: (data.players && data.players.sample ? data.players.sample : []).map((p) => p.name).slice(0, 12),
      favicon: data.favicon || null,
    })
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message })
  }
})

function motdText(description) {
  if (!description) return ''
  if (typeof description === 'string') return description
  let out = ''
  const walk = (node) => {
    if (!node) return
    if (typeof node === 'string') {
      out += node
      return
    }
    if (node.text) out += node.text
    if (Array.isArray(node.extra)) node.extra.forEach(walk)
  }
  walk(description)
  return out.trim()
}

/* --------------------------- WebSocket --------------------------- */

const server = http.createServer(app)
const wss = new WebSocketServer({ server, path: '/ws' })

function broadcast(payload) {
  if (wss.clients.size === 0) return
  const data = JSON.stringify(payload)
  for (const client of wss.clients) {
    if (client.readyState === client.OPEN) client.send(data)
  }
}

controller.on('log', (entry) => broadcast({ type: 'log', entry }))
controller.on('status', (status) => broadcast({ type: 'status', status }))
controller.on('state', () => broadcast({ type: 'state', state: controller.snapshot() }))

// Rafraîchissement régulier (position, faim, slots…) uniquement si quelqu'un regarde.
const ticker = setInterval(() => {
  if (wss.clients.size > 0) broadcast({ type: 'state', state: controller.snapshot() })
}, 750)

wss.on('connection', (ws) => {
  ws.isAlive = true
  ws.on('pong', () => {
    ws.isAlive = true
  })

  ws.send(
    JSON.stringify({
      type: 'hello',
      state: controller.snapshot(),
      options: controller.options,
      logs: controller.entries.slice(-150),
    })
  )

  ws.on('message', (raw) => {
    let msg
    try {
      msg = JSON.parse(raw.toString())
    } catch (_) {
      return
    }
    if (!msg || typeof msg.type !== 'string') return

    try {
      switch (msg.type) {
        case 'connect':
          controller.connect(msg.payload || {})
          break
        case 'disconnect':
          controller.disconnect()
          break
        case 'chat':
          controller.chat(msg.text)
          break
        case 'click':
          controller.click(msg.slot, msg.button, msg.mode)
          break
        case 'drop':
          controller.drop(msg.slot, Boolean(msg.all))
          break
        case 'equip':
          controller.equip(msg.slot)
          break
        case 'use':
          controller.useItem(Boolean(msg.offhand))
          break
        case 'closeWindow':
          controller.closeWindow()
          break
        case 'control':
          controller.control(msg.direction, msg.state)
          break
        case 'look':
          controller.look(msg.yaw, msg.pitch)
          break
        case 'lookAtPlayer':
          controller.lookAtPlayer(msg.username)
          break
        case 'hotbar':
          controller.hotbar(msg.index)
          break
        case 'stop':
          controller.stopControls()
          break
        default:
          throw new Error(`Action inconnue : ${msg.type}`)
      }
    } catch (err) {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: 'error', message: err.message }))
      }
    }
  })

  ws.on('close', () => {
    ws.isAlive = false
  })
})

// Nettoyage des connexions mortes.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate()
      continue
    }
    ws.isAlive = false
    ws.ping()
  }
}, 30000)
heartbeat.unref()

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[panel] prêt sur http://0.0.0.0:${PORT}`)
})

function shutdown() {
  clearInterval(ticker)
  controller.disconnect()
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 1500).unref()
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
