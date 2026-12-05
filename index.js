#!/usr/bin/env node
'use strict'

/**
 * Lanceur autonome : récupère le dépôt GitHub puis démarre le panel mcbot.
 *
 *   node index.js
 *
 * - Si un dossier `mcbot/` existe à côté de ce fichier, il est utilisé tel quel
 *   (aucun téléchargement : c'est le cas d'un `git clone`).
 * - Sinon, le dépôt est téléchargé depuis GitHub et extrait dans `./app-src`,
 *   puis `node mcbot/index.js` y est lancé (npm install puis panel).
 *
 * Variables optionnelles :
 *   MCBOT_REPO     dépôt GitHub          (défaut : nth-oficiell/app)
 *   MCBOT_BRANCH   branche               (défaut : main)
 *   MCBOT_DIR      dossier d'extraction  (défaut : ./app-src)
 *   GITHUB_TOKEN   jeton, si le dépôt est privé
 *   PORT           port du panel (transmis tel quel)
 */

const fs = require('fs')
const path = require('path')
const https = require('https')
const zlib = require('zlib')
const { spawn } = require('child_process')

const REPO = process.env.MCBOT_REPO || 'nth-oficiell/app'
const BRANCH = process.env.MCBOT_BRANCH || 'main'
const TARGET = path.resolve(__dirname, process.env.MCBOT_DIR || 'app-src')

const log = (msg) => console.log(`[launcher] ${msg}`)
const warn = (msg) => console.warn(`[launcher] ${msg}`)
const fail = (msg) => {
  console.error(`[launcher] ${msg}`)
  process.exit(1)
}

/** Télécharge une URL https (suit les redirections) et renvoie un Buffer. */
function download(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    const headers = { 'User-Agent': 'nth-mcbot-launcher' }
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
    if (token) headers.Authorization = `Bearer ${token}`

    const req = https.get(url, { headers }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        if (redirects <= 0) return reject(new Error('trop de redirections'))
        return resolve(download(new URL(res.headers.location, url).toString(), redirects - 1))
      }
      if (res.statusCode !== 200) {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          body += chunk
        })
        res.on('end', () =>
          reject(new Error(`HTTP ${res.statusCode} sur ${url}${body ? ' — ' + body.slice(0, 200).trim() : ''}`))
        )
        return
      }
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve(Buffer.concat(chunks)))
      res.on('error', reject)
    })
    req.setTimeout(60000, () => req.destroy(new Error('délai dépassé')))
    req.on('error', reject)
  })
}

function readString(buffer, offset, length) {
  const slice = buffer.subarray(offset, offset + length)
  const end = slice.indexOf(0)
  return slice.toString('utf8', 0, end === -1 ? slice.length : end)
}

/**
 * Extrait une archive .tar.gz en mémoire : pas de dépendance ni de commande
 * `tar` à installer (Windows comme Linux).
 */
function extractTarGz(buffer, destDir) {
  const tar = zlib.gunzipSync(buffer)
  fs.mkdirSync(destDir, { recursive: true })
  const root = path.resolve(destDir)
  let offset = 0
  let longName = null
  let count = 0

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break

    const name = readString(header, 0, 100)
    const prefix = readString(header, 345, 155)
    const size = parseInt(readString(header, 124, 12).trim() || '0', 8) || 0
    const type = String.fromCharCode(header[156] || 48)
    const dataStart = offset + 512
    offset = dataStart + Math.ceil(size / 512) * 512

    // Entrée GNU longue (nom > 100 caractères).
    if (type === 'L') {
      longName = readString(tar, dataStart, size)
      continue
    }
    // En-têtes pax : inutiles ici, les chemins du dépôt tiennent dans 100 octets.
    if (type === 'x' || type === 'g' || type === 'K') continue

    let rel = longName || (prefix ? `${prefix}/${name}` : name)
    longName = null
    rel = rel.replace(/^\.?\//, '')
    if (!rel) continue
    // Retire le dossier racine du tarball (ex. « app-main/ »).
    const slash = rel.indexOf('/')
    rel = slash === -1 ? '' : rel.slice(slash + 1)
    if (!rel) continue

    const full = path.resolve(root, rel)
    if (full !== root && !full.startsWith(root + path.sep)) {
      warn(`chemin ignoré : ${rel}`)
      continue
    }
    if (type === '5') {
      fs.mkdirSync(full, { recursive: true })
      continue
    }
    if (type !== '0' && type !== '') continue // liens symboliques, périphériques…

    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, tar.subarray(dataStart, dataStart + size))
    count += 1
  }

  return count
}

/** Lance `node mcbot/index.js` dans le dossier préparé. */
function runPanel(rootDir) {
  const entry = path.join(rootDir, 'mcbot', 'index.js')
  if (!fs.existsSync(entry)) fail(`point d'entrée introuvable : ${entry}`)

  log(`démarrage de ${entry}`)
  const child = spawn(process.execPath, [entry], {
    cwd: path.dirname(entry),
    stdio: 'inherit',
    env: process.env,
  })

  // Arrêt propre : on transmet les signaux du service au panel.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      if (!child.killed) child.kill(signal)
    })
  }

  child.on('error', (err) => fail(`lancement impossible : ${err.message}`))
  child.on('exit', (code, signal) => process.exit(code == null ? (signal ? 1 : 0) : code))
}

async function main() {
  const localEntry = path.join(__dirname, 'mcbot', 'index.js')
  if (fs.existsSync(localEntry)) {
    log('code déjà présent à côté du lanceur — pas de téléchargement.')
    return runPanel(__dirname)
  }

  const alreadyThere = fs.existsSync(path.join(TARGET, 'mcbot', 'index.js'))
  const url = `https://codeload.github.com/${REPO}/tar.gz/refs/heads/${BRANCH}`

  try {
    log(`téléchargement de ${REPO}@${BRANCH}…`)
    const archive = await download(url)
    const files = extractTarGz(archive, TARGET)
    if (!files) throw new Error('archive vide')
    log(`${files} fichier(s) extraits dans ${TARGET}`)
  } catch (err) {
    if (!alreadyThere) fail(`téléchargement impossible : ${err.message}`)
    warn(`téléchargement impossible (${err.message}) → utilisation de la copie déjà présente.`)
  }

  runPanel(TARGET)
}

main().catch((err) => fail(err.message))
