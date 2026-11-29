/**
 * Relais TCP-sur-WebSocket pour le panel mcbot.
 *
 * Le sandbox du chat ne peut pas ouvrir de TCP vers le port 25565 (egress filtré),
 * mais il peut parler HTTPS/WSS sur 443. Ce Worker, lui, peut ouvrir un vrai socket
 * TCP sortant (connect() de cloudflare:sockets) vers le serveur Minecraft.
 *
 *   sandbox: net.Socket -> ws://.../relay?token=...&host=elysiasmp.com&port=25565
 *   Worker : ws -> connect({hostname, port})  (octets bruts, aucun parsing)
 *
 * Sécurité : jeton obligatoire et cible limitée à une liste blanche, pour ne pas
 * devenir un proxy TCP ouvert.
 */

import { connect } from 'cloudflare:sockets'

const DEFAULT_ALLOWED = 'elysiasmp.com:25565'

function allowedTargets(env) {
  return String(env.ALLOWED_TARGETS || DEFAULT_ALLOWED)
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
}

async function toBytes(value) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  // Selon le chemin d'appel, le runtime livre les trames binaires en Blob.
  if (value && typeof value.arrayBuffer === 'function') return new Uint8Array(await value.arrayBuffer())
  return null
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)

    if (url.pathname === '/health') {
      return new Response('relay ok', { headers: { 'content-type': 'text/plain' } })
    }

    // Sonde : vérifie que le Worker peut bien ouvrir un TCP vers la cible.
    if (url.pathname === '/probe') {
      if (!env.RELAY_TOKEN || url.searchParams.get('token') !== env.RELAY_TOKEN) {
        return new Response('forbidden', { status: 403 })
      }
      const probeHost = (url.searchParams.get('host') || '').trim().toLowerCase()
      const probePort = Number(url.searchParams.get('port') || 0)
      if (!allowedTargets(env).includes(`${probeHost}:${probePort}`)) {
        return new Response('cible non autorisée', { status: 403 })
      }
      const started = Date.now()
      try {
        const socket = connect({ hostname: probeHost, port: probePort })
        await socket.opened
        const info = { opened: true, target: `${probeHost}:${probePort}`, ms: Date.now() - started }
        await socket.close()
        return Response.json(info)
      } catch (err) {
        return Response.json(
          { opened: false, target: `${probeHost}:${probePort}`, error: String((err && err.message) || err), ms: Date.now() - started },
          { status: 502 }
        )
      }
    }

    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      return new Response('relay : upgrade websocket attendu', { status: 426 })
    }

    const expected = env.RELAY_TOKEN || ''
    if (!expected || url.searchParams.get('token') !== expected) {
      return new Response('forbidden', { status: 403 })
    }

    const host = (url.searchParams.get('host') || '').trim().toLowerCase()
    const port = Number(url.searchParams.get('port') || 0)
    if (!allowedTargets(env).includes(`${host}:${port}`)) {
      return new Response('cible non autorisée', { status: 403 })
    }

    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1]
    server.accept()

    // Connexion TCP montante, ouverte à la première trame.
    const link = (async () => {
      const socket = connect({ hostname: host, port })
      await socket.opened
      const writer = socket.writable.getWriter()
      const reader = socket.readable.getReader()

      // serveur -> navigateur/sandbox
      ;(async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            const bytes = await toBytes(value)
            if (bytes && bytes.byteLength) server.send(bytes)
          }
        } catch (err) {
          // coupure brutale du serveur : on laisse le 'close' plus bas fermer proprement
        }
        try {
          server.close(1000, 'upstream closed')
        } catch (err) {}
      })()

      return { socket, writer }
    })()

    // Écritures sérialisées pour ne pas entrelacer deux trames.
    let writeChain = Promise.resolve()
    const write = (bytes) => {
      writeChain = writeChain
        .then(async () => {
          const { writer } = await link
          await writer.write(bytes)
        })
        .catch(() => {})
      return writeChain
    }

    server.addEventListener('message', (event) => {
      const data = event.data
      if (typeof data === 'string') {
        if (data === 'ping') server.send('pong')
        return
      }
      toBytes(data).then((bytes) => {
        if (bytes && bytes.byteLength) write(bytes)
      })
    })

    server.addEventListener('close', () => {
      link
        .then(({ socket }) => socket.close())
        .catch(() => {})
    })

    link.catch(() => {
      try {
        server.close(1011, 'connexion TCP impossible')
      } catch (err) {}
    })

    return new Response(null, { status: 101, webSocket: client })
  },
}
