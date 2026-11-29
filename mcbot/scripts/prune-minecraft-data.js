#!/usr/bin/env node
'use strict'

// Réduit node_modules/minecraft-data aux versions demandées (MC_VERSIONS).
//
// minecraft-data embarque les données de ~73 versions de Minecraft (~500 Mo),
// inutile pour un panel qui ne joue qu'en 1.21.11/26.1. Deux choses à faire,
// dans cet ordre, sinon le module casse au chargement :
//   1. filtrer data/dataPaths.json (c'est lui qui décide quelles versions existent) ;
//   2. supprimer les dossiers de version devenus inutiles, en gardant "common"
//      (données partagées) et tous les dossiers référencés par les versions
//      gardées via dataPaths (ex. 1.21.11 réutilise windows.json de 1.16.1).

const fs = require('fs')
const path = require('path')

const root = path.resolve(__dirname, '..', 'node_modules', 'minecraft-data', 'minecraft-data')
const versions = (process.env.MC_VERSIONS || '1.21.11').split(/\s+/).filter(Boolean)

const dataPathsPath = path.join(root, 'data', 'dataPaths.json')
if (!fs.existsSync(dataPathsPath)) {
  console.error('minecraft-data introuvable : lance npm ci avant.')
  process.exit(1)
}

const dataPaths = JSON.parse(fs.readFileSync(dataPathsPath, 'utf8'))
const keep = new Set(['common'])

for (const v of versions) {
  const mapped = dataPaths.pc && dataPaths.pc[v]
  if (!mapped) {
    console.error(`Version inconnue dans minecraft-data : ${v}`)
    process.exit(1)
  }
  keep.add(v)
  for (const key of Object.keys(mapped)) {
    keep.add(String(mapped[key]).replace(/^pc\//, ''))
  }
}

dataPaths.pc = Object.fromEntries(
  Object.entries(dataPaths.pc || {}).filter(([v]) => versions.includes(v))
)
dataPaths.bedrock = {}
fs.writeFileSync(dataPathsPath, JSON.stringify(dataPaths, null, 2) + '\n')

for (const edition of ['pc', 'bedrock']) {
  const dir = path.join(root, 'data', edition)
  if (!fs.existsSync(dir)) continue
  for (const name of fs.readdirSync(dir)) {
    const target = path.join(dir, name)
    if (!fs.statSync(target).isDirectory()) continue
    if (edition === 'bedrock') {
      if (name !== 'common') fs.rmSync(target, { recursive: true, force: true })
      continue
    }
    if (!keep.has(name)) fs.rmSync(target, { recursive: true, force: true })
  }
}

console.log('minecraft-data élagué, dossiers gardés :', [...keep].sort().join(', '))
