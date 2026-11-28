'use strict'

/**
 * TaskRunner — exécute une suite d'étapes (macro) une par une, avec annulation.
 * Les étapes sont envoyées par le panel, déjà normalisées :
 *   { type: 'chat', text: '/spawn' }
 *   { type: 'wait', ms: 1500 }
 *   { type: 'click', slot: 13, button: 0, mode: 0 }
 *   { type: 'drop', slot: 36, all: true }
 *   { type: 'equip', slot: 36 }
 *   { type: 'use' } | { type: 'closeWindow' } | { type: 'hotbar', index: 0 }
 *   { type: 'follow', username: 'Steve', distance: 3 } | { type: 'stopFollow' }
 *   { type: 'stopControl' } | { type: 'lookAtPlayer', username: 'Steve' }
 *   { type: 'jump' } | { type: 'respawn' }
 */

const MAX_STEPS = 60
const MAX_WAIT = 120000

const STEP_TYPES = new Set([
  'wait',
  'chat',
  'click',
  'drop',
  'equip',
  'use',
  'closeWindow',
  'hotbar',
  'follow',
  'stopFollow',
  'stopControl',
  'lookAtPlayer',
  'jump',
  'respawn',
])

function stepLabel(step) {
  if (!step) return ''
  switch (step.type) {
    case 'wait':
      return `attendre ${step.ms} ms`
    case 'chat':
      return `« ${step.text} »`
    case 'click':
      return `clic ${step.mode === 1 ? 'shift' : step.button === 1 ? 'droit' : 'gauche'} slot ${step.slot}`
    case 'drop':
      return `jeter ${step.all ? 'tout' : '1'} slot ${step.slot}`
    case 'equip':
      return `équiper slot ${step.slot}`
    case 'use':
      return 'utiliser l’item en main'
    case 'closeWindow':
      return 'fermer le menu'
    case 'hotbar':
      return `slot rapide ${Number(step.index) + 1}`
    case 'follow':
      return `suivre ${step.username}`
    case 'stopFollow':
      return 'arrêter le suivi'
    case 'stopControl':
      return 'relâcher les contrôles'
    case 'lookAtPlayer':
      return `regarder ${step.username}`
    case 'jump':
      return 'sauter'
    case 'respawn':
      return 'réapparaître'
    default:
      return step.type
  }
}

class TaskRunner {
  constructor(controller) {
    this.c = controller
    this.running = false
    this.name = ''
    this.steps = []
    this.index = 0
    this.startedAt = null
    this.lastError = null
    this._cancelled = false
    this._waitTimer = null
    this._waitResolve = null
  }

  serialize() {
    const current = this.running ? this.steps[this.index] : null
    return {
      running: this.running,
      name: this.name,
      index: this.index,
      total: this.steps.length,
      label: current ? stepLabel(current) : null,
      startedAt: this.startedAt,
      lastError: this.lastError,
    }
  }

  start(name, rawSteps) {
    if (this.running) throw new Error('Une tâche est déjà en cours.')
    if (!Array.isArray(rawSteps) || rawSteps.length === 0) throw new Error('La tâche est vide.')
    if (rawSteps.length > MAX_STEPS) throw new Error(`Trop d’étapes (max ${MAX_STEPS}).`)

    const steps = rawSteps.map((raw, i) => {
      if (!raw || typeof raw !== 'object' || !STEP_TYPES.has(raw.type)) {
        throw new Error(`Étape ${i + 1} invalide.`)
      }
      if (raw.type === 'wait') {
        const ms = Math.round(Number(raw.ms))
        if (!Number.isFinite(ms) || ms < 0 || ms > MAX_WAIT) throw new Error(`Étape ${i + 1} : attente invalide.`)
        return { type: 'wait', ms }
      }
      if (raw.type === 'chat') {
        const text = String(raw.text == null ? '' : raw.text).trim()
        if (!text) throw new Error(`Étape ${i + 1} : message vide.`)
        return { type: 'chat', text }
      }
      return { ...raw }
    })

    this.running = true
    this._cancelled = false
    this.name = String(name || 'Macro').slice(0, 60)
    this.steps = steps
    this.index = 0
    this.startedAt = Date.now()
    this.lastError = null
    this.c.pushLog('action', `Tâche « ${this.name} » démarrée (${steps.length} étapes).`)
    this.c.emit('state')
    this._run()
  }

  cancel(reason = 'Tâche annulée.') {
    if (!this.running) return
    this._cancelled = true
    if (this._waitTimer) {
      clearTimeout(this._waitTimer)
      this._waitTimer = null
      const resolve = this._waitResolve
      this._waitResolve = null
      if (resolve) resolve()
    }
    this.c.pushLog('info', reason)
  }

  async _run() {
    for (; this.index < this.steps.length; this.index++) {
      if (this._cancelled) break
      const step = this.steps[this.index]
      this.c.emit('state')
      try {
        await this._exec(step)
      } catch (err) {
        this.lastError = `${stepLabel(step)} : ${err.message}`
        this.c.pushLog('error', `Tâche « ${this.name} » arrêtée — ${this.lastError}`)
        break
      }
    }

    const cancelled = this._cancelled
    const completed = !cancelled && this.index >= this.steps.length
    this.running = false
    this._cancelled = false
    if (completed) this.c.pushLog('success', `Tâche « ${this.name} » terminée.`)
    this.c.emit('state')
  }

  async _exec(step) {
    const c = this.c
    switch (step.type) {
      case 'wait':
        await this._wait(step.ms)
        return
      case 'chat':
        c.chat(step.text)
        return
      case 'click':
        c.click(step.slot, step.button, step.mode)
        return
      case 'drop':
        c.drop(step.slot, Boolean(step.all))
        return
      case 'equip':
        c.equip(step.slot)
        return
      case 'use':
        c.useItem(Boolean(step.offhand))
        return
      case 'closeWindow':
        c.closeWindow()
        return
      case 'hotbar':
        c.hotbar(step.index)
        return
      case 'follow':
        c.followPlayer(step.username, step.distance)
        return
      case 'stopFollow':
        c.stopFollow()
        return
      case 'stopControl':
        c.stopControls()
        return
      case 'lookAtPlayer':
        c.lookAtPlayer(step.username)
        return
      case 'jump':
        c.jump()
        return
      case 'respawn':
        c.respawn()
        return
      default:
        throw new Error(`Étape inconnue : ${step.type}`)
    }
  }

  _wait(ms) {
    return new Promise((resolve) => {
      this._waitResolve = resolve
      this._waitTimer = setTimeout(() => {
        this._waitTimer = null
        this._waitResolve = null
        resolve()
      }, ms)
      if (this._waitTimer.unref) this._waitTimer.unref()
    })
  }
}

module.exports = { TaskRunner, STEP_TYPES, stepLabel }
