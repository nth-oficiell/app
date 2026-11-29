'use strict'

/**
 * Passe la vérification Sonar (jonesdevelopment/sonar) sans client graphique.
 *
 * Déroulé côté Sonar, pour les protocoles < 26.3 :
 *  1. téléportation absolue vers la hauteur « en l'air » (id 1) ;
 *  2. téléportation en Y relatif vers `plateforme + ceil(chute)` (id 2) ;
 *  3. le client doit envoyer, sans trou :
 *       position_look (rotation, deltaY = 0) -> tick_end -> position -> tick_end -> …
 *     avec deltaY suivant exactement (deltaY - 0.08) * 0.98 ;
 *  4. à l'atterrissage, deltaY doit valoir pile `plateforme + hauteurDuBloc`,
 *     après au moins `max-movement-ticks` (8 par défaut) paquets de chute ;
 *  5. ensuite : transaction (ping), held_item_slot, swing arm, puis le bateau.
 *
 * Les identifiants de blocs sont ceux de BlockType.java (Sonar 2.x) pour 26.x.
 */

// BlockType.java -> hauteur de collision, pour les protocoles 26.1/26.2.
const BLOCK_HEIGHTS = {
  9451: 0.75, // enchantment_table
  12582: 0.1875, // trapdoor
  9473: 0.8125, // end_portal_frame
  11295: 0.375, // daylight_sensor
  9984: 1.5, // cobblestone_wall
  13399: 0.5, // stone_slab
  12896: 0.0625, // white_carpet
}

const TICK_MS = 50

function attachSonar(client, { onLog } = {}) {
  const log = onLog || (() => {})
  const state = {
    active: false,
    phase: 'idle',
    x: 8,
    z: 8,
    yaw: 0,
    pitch: 0,
    anchorY: null,
    spawnY: null,
    platformY: null,
    blockHeight: null,
    y: null,
    vy: 0,
    ticks: 0,
    timer: null,
    confirmed: 0,
    vehicleIndex: 0,
    vehicleX: 8,
    vehicleY: 0,
    vehicleZ: 8,
  }

  // Pendant la vérification, le client doit être le seul à parler : on coupe
  // les paquets de mouvement de mineflayer (physique) qui casseraient l'ordre.
  // Liste blanche : pendant la vérification, seul le module parle (plus
  // l'écho des keep_alive). Tout le reste (physique, marque en jeu, ticks de
  // mineflayer…) déréglerait l'ordre attendu par Sonar.
  const ALLOWED_FROM_BOT = new Set(['keep_alive'])
  const originalWrite = client.write.bind(client)
  let internalWrite = false
  client.write = (name, params) => {
    if (state.active && !internalWrite && !ALLOWED_FROM_BOT.has(name)) {
      if (process.env.SONAR_TRACE === '1') log(`sonar: paquet bloqué (${name})`)
      return false
    }
    return originalWrite(name, params)
  }

  const send = (name, params) => {
    try {
      internalWrite = true
      client.write(name, params)
      return true
    } catch (err) {
      log(`sonar: échec ${name} — ${err.message}`)
      return false
    } finally {
      internalWrite = false
    }
  }

  const stopTimer = () => {
    if (state.timer) {
      clearInterval(state.timer)
      state.timer = null
    }
  }

  const landingY = () => {
    if (state.platformY == null || state.blockHeight == null) return null
    return state.platformY + state.blockHeight
  }

  const startFall = () => {
    stopTimer()
    state.y = state.spawnY
    state.vy = 0
    state.ticks = 0
    state.phase = 'falling'
    log(`sonar: chute depuis Y=${state.spawnY} · plateforme=${state.platformY} · bloc=${state.blockHeight} · cible=${landingY()}`)

    // Sonar exige deux paquets à deltaY = 0 : le premier initialise la position
    // de référence (checkMovement), le second autorise la chute (canFall).
    let warmup = 2
    state.timer = setInterval(() => {
      if (state.phase !== 'falling') return stopTimer()
      const target = landingY()

      if (warmup > 0) {
        warmup -= 1
        send('position_look', {
          x: state.x,
          y: state.y,
          z: state.z,
          yaw: state.yaw,
          pitch: state.pitch,
          flags: { onGround: false },
        })
        send('tick_end', {})
        return
      }

      state.vy = (state.vy - 0.08) * 0.98
      state.ticks += 1
      let nextY = state.y + state.vy

      if (target != null && nextY <= target) {
        // Atterrissage : la position doit valoir exactement le haut du bloc.
        state.y = target
        state.phase = 'landed'
        send('position', { x: state.x, y: target, z: state.z, flags: { onGround: true } })
        send('tick_end', {})
        stopTimer()
        log(`sonar: atterrissage à Y=${target} après ${state.ticks} ticks`)
        return
      }

      state.y = nextY
      send('position', { x: state.x, y: state.y, z: state.z, flags: { onGround: false } })
      send('tick_end', {})
    }, TICK_MS)
  }

  const handleTeleport = (data) => {
    const relativeY = Boolean(data.flags && data.flags.y)
    state.x = data.x
    state.z = data.z
    state.yaw = data.yaw
    state.pitch = data.pitch

    state.confirmed += 1

    if (state.confirmed === 1) {
      // Téléportation absolue « en l'air ».
      state.anchorY = data.y
      send('teleport_confirm', { teleportId: data.teleportId })
      return
    }

    if (state.confirmed === 2) {
      const realY = relativeY ? state.anchorY + data.y : data.y
      state.spawnY = realY
      // Un paquet de position doit précéder la confirmation (Sonar l'exige).
      send('position_look', {
        x: state.x,
        y: realY,
        z: state.z,
        yaw: state.yaw,
        pitch: state.pitch,
        flags: { onGround: false },
      })
      send('teleport_confirm', { teleportId: data.teleportId })
      setTimeout(startFall, TICK_MS)
    }
  }

  const decodePlatform = (data) => {
    const records = data.records || []
    if (!records.length) return
    const sectionY = data.chunkCoordinates && data.chunkCoordinates.y
    const value = Number(records[0])
    if (!Number.isFinite(value) || sectionY == null) return
    const stateId = Math.floor(value / 4096)
    const localY = value % 16
    const height = BLOCK_HEIGHTS[stateId]
    if (height == null) return
    state.platformY = sectionY * 16 + localY
    state.blockHeight = height
  }

  const startVehicle = (vehicle) => {
    stopTimer()
    state.phase = 'vehicle'
    state.vehicleY = Number(vehicle.y) || 0
    state.vehicleX = Number(vehicle.x) || state.x
    state.vehicleZ = Number(vehicle.z) || state.z
    state.vehicleIndex = (state.vehicleIndex || 0) + 1
    const round = state.vehicleIndex
    const isBoat = round % 2 === 1
    let sent = 0
    let boatY = state.vehicleY
    let motion = 0
    log(`sonar: épreuve ${isBoat ? 'bateau' : 'wagon'} (véhicule #${round})`)

    const step = () => {
      if (sent >= 3) {
        // Sortie du véhicule : Sonar attend une position en l'air sous le
        // véhicule, mais seulement après avoir validé le keep_alive. On
        // répète donc l'envoi jusqu'à ce que le véhicule suivant apparaisse.
        let tries = 0
        const exitVehicle = () => {
          if (state.vehicleIndex !== round) return
          send('position', {
            x: state.vehicleX,
            y: boatY - 0.05,
            z: state.vehicleZ,
            flags: { onGround: false },
          })
          send('tick_end', {})
          if (++tries < 3) setTimeout(exitVehicle, 250)
        }
        setTimeout(exitVehicle, 350)
        return
      }
      sent += 1
      motion -= 0.04
      boatY += motion

      // Sonar ne recompte qu'à la réception d'une rotation : les coups de rame
      // et le déplacement du véhicule doivent donc arriver AVANT le `look`.
      if (isBoat) {
        send('steer_boat', { leftPaddle: false, rightPaddle: false })
        send('vehicle_move', {
          x: state.vehicleX,
          y: boatY,
          z: state.vehicleZ,
          yaw: 0,
          pitch: 0,
          onGround: false,
        })
      }
      send('look', { yaw: 0, pitch: 0, flags: { onGround: false } })
      setTimeout(step, TICK_MS)
    }

    setTimeout(step, 300)
  }

  const onPacket = (data, meta) => {
    if (!meta || meta.state !== 'play') return

    if (meta.name === 'login') {
      // Serveur de vérification Sonar : monde vide, un seul slot, view distance 0.
      if (data.maxPlayers === 1 && data.viewDistance === 0) {
        state.active = true
        state.phase = 'verifying'
        log('sonar: session de vérification détectée')
        // Sonar envoie volontairement un held_item_slot = -1 : le plugin
        // d'inventaire de mineflayer lève une assertion dessus.
        try {
          client.removeAllListeners('held_item_slot')
        } catch (_) {}
      } else if (state.active && state.phase !== 'verifying') {
        // Monde réel : la vérification est terminée, on ne touche plus à rien.
        state.active = false
        state.phase = 'done'
        stopTimer()
        log('sonar: vérification terminée, passage au serveur réel')
      }
      return
    }

    if (!state.active) return

    if (meta.name === 'multi_block_change') {
      decodePlatform(data)
      return
    }

    if (meta.name === 'position') {
      handleTeleport(data)
      return
    }

    // Après la gravité : Sonar teste la réactivité du client.
    if (meta.name === 'ping') {
      send('pong', { id: data.id })
      return
    }
    if (meta.name === 'held_item_slot' && data.slot >= 0) {
      send('held_item_slot', { slotId: data.slot })
      return
    }
    if (meta.name === 'animation') {
      send('arm_animation', { hand: 0 })
      return
    }

    // --- Épreuve du véhicule -------------------------------------------------
    // Sonar fait apparaître un bateau (puis un wagon) et compte les paquets :
    // il faut au moins `minimum-packets + 1` rotations, coups de rame et
    // déplacements de véhicule, avec une gravité de -0,04 par tick.
    if (meta.name === 'spawn_entity') {
      startVehicle(data)
      return
    }

    if (meta.name === 'kick_disconnect') {
      state.phase = 'kicked'
    }
  }

  client.on('packet', onPacket)
  client.on('end', stopTimer)

  return {
    state,
    stop: () => {
      stopTimer()
      client.removeListener('packet', onPacket)
    },
  }
}

module.exports = { attachSonar, BLOCK_HEIGHTS }
