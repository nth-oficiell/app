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
 * Les identifiants de blocs sont ceux de BlockType.java (Sonar 2.x) : ils
 * changent à chaque version du protocole, il faut donc les résoudre d'après
 * la version réellement négociée (1.21.11 = 774, 26.1 = 775, …).
 */

// BlockType.java -> identifiants d'état de bloc, `max` = dernier protocole qui
// utilise cet identifiant. L'ordre suit les `lessThanOrEquals` du code Java.
const BLOCK_TYPES = [
  {
    name: 'enchantment_table',
    height: 0.75,
    ids: [
      [340, 116],
      [401, 4612],
      [404, 4613],
      [578, 5116],
      [736, 5132],
      [754, 5136],
      [758, 5333],
      [760, 5719],
      [761, 7159],
      [762, 7385],
      [767, 7389],
      [768, 7619],
      [769, 8163],
      [772, 8173],
      [774, 9250],
      [776, 9451],
      [Infinity, 11185],
    ],
  },
  {
    name: 'trapdoor',
    height: 0.1875,
    ids: [
      [5, 96],
      [340, 167],
      [401, 6509],
      [404, 6510],
      [578, 7016],
      [736, 7552],
      [754, 7556],
      [758, 7802],
      [760, 8293],
      [761, 9937],
      [762, 10269],
      [763, 10273],
      [767, 10414],
      [768, 10749],
      [769, 11293],
      [772, 11303],
      [774, 12380],
      [776, 12582],
      [Infinity, 14429],
    ],
  },
  {
    name: 'end_portal_frame',
    height: 0.8125,
    ids: [
      [340, 120],
      [401, 4633],
      [404, 4634],
      [578, 5137],
      [736, 5153],
      [754, 5157],
      [758, 5358],
      [760, 5744],
      [761, 7184],
      [762, 7410],
      [767, 7414],
      [768, 7644],
      [769, 8185],
      [772, 8195],
      [774, 9272],
      [776, 9473],
      [Infinity, 11207],
    ],
  },
  {
    name: 'daylight_sensor',
    height: 0.375,
    ids: [
      [340, 151],
      [401, 5651],
      [404, 5652],
      [578, 6158],
      [736, 6694],
      [754, 6698],
      [758, 6916],
      [760, 7327],
      [761, 8811],
      [762, 9063],
      [763, 9067],
      [767, 9207],
      [768, 9462],
      [769, 10006],
      [772, 10016],
      [774, 11093],
      [776, 11295],
      [Infinity, 13062],
    ],
  },
  {
    name: 'cobblestone_wall',
    height: 1.5,
    ids: [
      [340, 139],
      [401, 5196],
      [404, 5197],
      [578, 5700],
      [736, 5660],
      [754, 5664],
      [758, 5866],
      [760, 6252],
      [761, 7692],
      [762, 7918],
      [767, 7922],
      [768, 8152],
      [769, 8696],
      [772, 8706],
      [774, 9783],
      [776, 9984],
      [Infinity, 11726],
    ],
  },
  {
    name: 'stone_slab',
    height: 0.5,
    ids: [
      [340, 44],
      [401, 7296],
      [404, 7297],
      [578, 7809],
      [736, 8345],
      [754, 8349],
      [758, 8595],
      [760, 9092],
      [761, 10748],
      [762, 11086],
      [763, 11090],
      [767, 11231],
      [768, 11566],
      [769, 12110],
      [772, 12120],
      [774, 13197],
      [776, 13399],
      [Infinity, 15252],
    ],
  },
  {
    name: 'white_carpet',
    height: 0.0625,
    ids: [
      [340, 171],
      [401, 6823],
      [404, 6824],
      [578, 7330],
      [736, 7866],
      [754, 7870],
      [758, 8116],
      [760, 8607],
      [761, 10251],
      [762, 10583],
      [763, 10587],
      [767, 10728],
      [768, 11063],
      [769, 11607],
      [772, 11617],
      [774, 12694],
      [776, 12896],
      [Infinity, 14743],
    ],
  },
]

/** Hauteurs (id d'état -> collision) pour un numéro de protocole donné. */
function blockHeightsFor(protocol) {
  const heights = {}
  for (const type of BLOCK_TYPES) {
    const entry = type.ids.find(([max]) => protocol <= max) || type.ids[type.ids.length - 1]
    heights[entry[1]] = type.name === 'white_carpet' && protocol < 47 ? 0 : type.height
  }
  return heights
}

// Toutes les variantes confondues : secours quand la version n'est pas connue.
// (Aucun identifiant n'est partagé par deux hauteurs différentes.)
const BLOCK_HEIGHTS = {}
for (const type of BLOCK_TYPES) {
  for (const [, id] of type.ids) BLOCK_HEIGHTS[id] = type.height
}

// Numéros de protocole des versions que mineflayer sait négocier.
const VERSION_PROTOCOLS = {
  '1.20.5': 766,
  '1.20.6': 766,
  '1.21': 767,
  '1.21.1': 767,
  '1.21.2': 768,
  '1.21.3': 768,
  '1.21.4': 769,
  '1.21.5': 770,
  '1.21.6': 771,
  '1.21.7': 772,
  '1.21.8': 772,
  '1.21.9': 773,
  '1.21.10': 773,
  '1.21.11': 774,
  '26.1': 775,
  '26.2': 776,
  '26.3': 777,
}

function protocolOf(client, override) {
  let value = typeof override === 'function' ? override() : override
  if (typeof value === 'string') value = VERSION_PROTOCOLS[value]
  if (Number.isInteger(value) && value > 0) return value
  const version = client && client.version ? String(client.version) : ''
  if (VERSION_PROTOCOLS[version]) return VERSION_PROTOCOLS[version]
  try {
    const data = require('minecraft-data')(version)
    if (data && data.version && Number.isInteger(data.version.version)) return data.version.version
  } catch (_) {
    /* version absente de minecraft-data */
  }
  return null
}

const TICK_MS = 50

function attachSonar(client, { onLog, protocol } = {}) {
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
    protocol: null,
    heights: null,
    unknownBlockId: null,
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

  const platformHeights = () => {
    if (!state.heights) {
      state.protocol = protocolOf(client, protocol)
      state.heights = state.protocol ? blockHeightsFor(state.protocol) : BLOCK_HEIGHTS
    }
    return state.heights
  }

  const decodePlatform = (data) => {
    const records = data.records || []
    if (!records.length) return
    const sectionY = data.chunkCoordinates && data.chunkCoordinates.y
    const value = Number(records[0])
    if (!Number.isFinite(value) || sectionY == null) return
    const stateId = Math.floor(value / 4096)
    const localY = value % 16
    const height = platformHeights()[stateId]
    if (height == null) {
      // La version négociée n'a pas le même identifiant : on le signale une
      // fois pour pouvoir corriger la table sans deviner.
      if (state.unknownBlockId !== stateId) {
        state.unknownBlockId = stateId
        log(`sonar: bloc de plateforme inconnu ${stateId} (protocole ${state.protocol || '?'})`)
      }
      return
    }
    state.platformY = sectionY * 16 + localY
    state.blockHeight = height
    log(`sonar: plateforme Y=${state.platformY} · bloc ${stateId} · hauteur ${height} · protocole ${state.protocol || '?'}`)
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

module.exports = { attachSonar, BLOCK_HEIGHTS, blockHeightsFor, VERSION_PROTOCOLS }
