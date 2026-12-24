#!/usr/bin/env node
/**
 * One-shot import of the handoff CSV directory into the connector asset store.
 *
 *   node scripts/import-assets.mjs --dir <交接目录>
 *   node scripts/import-assets.mjs --dir <交接目录> --out <assets.json>
 *
 * Existing asset ids are left untouched, so re-running is safe.
 */
import path from 'node:path'
import { createAssetStore, defaultAssetsPath, readHandoffAssets } from '../lib/host/assets.js'

function arg(name, fallback = '') {
  const index = process.argv.indexOf(name)
  if (index < 0) return fallback
  return process.argv[index + 1] ?? fallback
}

const dir = arg('--dir', '')
if (dir === '') {
  console.error('用法: node scripts/import-assets.mjs --dir <交接目录> [--out <assets.json>]')
  process.exit(2)
}
const out = arg('--out', defaultAssetsPath())
const store = createAssetStore({ file: out })
store.load()
const assets = readHandoffAssets(path.resolve(dir))
const added = store.addMany(assets)
console.log(JSON.stringify({ file: out, read: assets.length, added, total: store.summary().total, summary: store.summary() }))
