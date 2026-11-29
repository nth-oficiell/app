#!/usr/bin/env node
'use strict'

/**
 * Point d'entrée du panel mcbot.
 *
 *   node index.js
 *
 * Installe les dépendances si elles manquent (npm install), puis démarre le
 * panel (server.js). C'est la seule commande à lancer.
 */

const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')

const ROOT = __dirname
// Paquets sans lesquels le panel ne peut pas démarrer.
const REQUIRED = ['mineflayer', 'minecraft-protocol', 'express', 'ws']
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm'

function dependenciesInstalled() {
  return REQUIRED.every((name) => fs.existsSync(path.join(ROOT, 'node_modules', name, 'package.json')))
}

if (dependenciesInstalled()) {
  console.log('[index] dépendances déjà présentes.')
} else {
  console.log('[index] dépendances absentes → npm install…')
  const result = spawnSync(NPM, ['install', '--no-audit', '--no-fund'], {
    cwd: ROOT,
    stdio: 'inherit',
    // Sous Windows, npm est un .cmd : il faut passer par le shell.
    shell: process.platform === 'win32',
  })
  if (result.error) {
    console.error(`[index] impossible de lancer npm : ${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) {
    console.error('[index] npm install a échoué — vérifie ta connexion puis relance.')
    process.exit(result.status || 1)
  }
  console.log('[index] dépendances installées.')
}

console.log('[index] démarrage du panel…')
require('./server')
