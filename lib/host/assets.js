/**
 * Connector asset repository — the "仓库" half of the two-layer model.
 *
 * An asset is a connectable resource: a WeCom / Feishu bot, or a mailbox.
 * Assets are collected here before they are bound to a session.  This module
 * is deliberately only a local JSON file + a pure CSV import: a mailbox
 * password or bot secret belongs in this file and never in `/state` or logs.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

export const ASSET_SCHEMA_VERSION = 1
export const ASSET_KINDS = Object.freeze(['bot', 'mail'])

/** @param {NodeJS.ProcessEnv} [env] */
export function defaultAssetsPath(env = process.env) {
  const home = typeof env?.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
    ? env.DSH_HOME.trim()
    : path.join(os.homedir(), '.dsh')
  return path.join(home, 'sun-botbridge', 'assets.json')
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function first(entry, ...keys) {
  for (const key of keys) if (entry?.[key] !== undefined && entry[key] !== null && entry[key] !== '') return entry[key]
  return ''
}

function intOf(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.trunc(n) : fallback
}

function assetIdFor(kind, identity) {
  return `${kind}-${createHash('sha256').update(String(identity)).digest('hex').slice(0, 10)}`
}

function normalizeMail(entry, index) {
  const email = text(first(entry, 'email', 'user', 'username'))
  if (email === '') return null
  const displayName = text(first(entry, 'displayName', 'display_name')) || email
  return {
    id: text(entry.id) || assetIdFor('mail', email.toLowerCase()),
    kind: 'mail',
    name: displayName,
    email,
    displayName,
    password: text(first(entry, 'password', 'pass')),
    imapHost: text(first(entry, 'imapHost', 'imap_host')) || 'imap.feishu.cn',
    imapPort: intOf(first(entry, 'imapPort', 'imap_port'), 993),
    imapSecurity: text(first(entry, 'imapSecurity', 'imap_security')) || 'SSL/TLS',
    smtpHost: text(first(entry, 'smtpHost', 'smtp_host')) || 'smtp.feishu.cn',
    smtpPortSsl: intOf(first(entry, 'smtpPortSsl', 'smtp_port_ssl'), 465),
    smtpPortStarttls: intOf(first(entry, 'smtpPortStarttls', 'smtp_port_starttls'), 587),
    dailySendLimit: intOf(first(entry, 'dailySendLimit', 'daily_send_limit'), 100),
    agentId: text(first(entry, 'agentId', 'agent_id')),
    note: text(entry.note),
    seedStatus: text(first(entry, 'seedStatus', 'status')),
    role: text(entry.role),
    source: text(entry.source) || 'feishu-agent-mailboxes.csv',
    sourceIndex: intOf(first(entry, 'sourceIndex', 'index'), index + 1),
    createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : 0,
  }
}

function normalizeBot(entry, index) {
  const platform = text(entry.platform).toLowerCase()
  const botId = text(first(entry, 'botId', 'bot_id'))
  const appId = text(first(entry, 'appId', 'app_id', 'key'))
  if (platform !== 'wecom' && platform !== 'feishu') return null
  if (platform === 'wecom' && botId === '') return null
  if (platform === 'feishu' && appId === '') return null
  const name = text(entry.name) || (platform === 'feishu' ? `飞书 ${appId}` : `企微 ${botId}`)
  return {
    id: text(entry.id) || assetIdFor('bot', `${platform}:${platform === 'feishu' ? appId : botId}`),
    kind: 'bot',
    name,
    platform,
    botId: platform === 'wecom' ? botId : '',
    secret: platform === 'wecom' ? text(entry.secret) : '',
    appId: platform === 'feishu' ? appId : '',
    appSecret: platform === 'feishu' ? text(first(entry, 'appSecret', 'app_secret', 'secret')) : '',
    note: text(entry.note),
    seedStatus: text(first(entry, 'seedStatus', 'status')),
    role: text(entry.role),
    source: text(entry.source) || (platform === 'feishu' ? 'feishu-bots.csv' : 'wecom-bots.csv'),
    sourceIndex: intOf(first(entry, 'sourceIndex', 'index'), index + 1),
    createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : 0,
    sourceCreatedAt: text(first(entry, 'sourceCreatedAt', 'created_at')),
  }
}

/** @param {any} entry @param {number} [index] */
export function normalizeAsset(entry, index = 0) {
  if (entry === null || typeof entry !== 'object') return null
  const kind = text(entry.kind).toLowerCase()
  if (kind === 'mail') return normalizeMail(entry, index)
  if (kind === 'bot') return normalizeBot(entry, index)
  // A CSV row may not carry the discriminator: an email address identifies a mailbox.
  if (text(entry.email) !== '') return normalizeMail(entry, index)
  if (text(entry.botId || entry.bot_id) !== '' || text(entry.appId || entry.app_id || entry.key) !== '') return normalizeBot(entry, index)
  return null
}

/** The public (no-credential) view of one asset for a panel. */
export function publicAsset(asset) {
  if (asset === null || typeof asset !== 'object') return null
  const base = {
    id: asset.id,
    kind: asset.kind,
    name: asset.name,
    source: asset.source,
    sourceIndex: asset.sourceIndex,
    note: asset.note || '',
    seedStatus: asset.seedStatus || '',
    role: asset.role || '',
    createdAt: asset.createdAt || 0,
  }
  if (asset.kind === 'mail') {
    return {
      ...base,
      email: asset.email,
      displayName: asset.displayName,
      imapHost: asset.imapHost,
      imapPort: asset.imapPort,
      imapSecurity: asset.imapSecurity,
      smtpHost: asset.smtpHost,
      smtpPortSsl: asset.smtpPortSsl,
      smtpPortStarttls: asset.smtpPortStarttls,
      dailySendLimit: asset.dailySendLimit,
      agentId: asset.agentId || '',
      hasPassword: asset.password !== '',
    }
  }
  return {
    ...base,
    platform: asset.platform,
    account: asset.platform === 'feishu' ? asset.appId : asset.botId,
    hasSecret: asset.platform === 'feishu' ? asset.appSecret !== '' : asset.secret !== '',
  }
}

/**
 * The credential fields a binding needs, copied from one asset.  Keeping the
 * existing binding shape flat means the rest of the bridge (router, connection
 * factory) does not need to know about the repository.
 */
export function bindingFieldsFromAsset(asset) {
  if (asset.kind === 'mail') {
    return {
      platform: 'mail',
      email: asset.email,
      password: asset.password,
      imapHost: asset.imapHost,
      imapPort: asset.imapPort,
      imapSecurity: asset.imapSecurity,
      smtpHost: asset.smtpHost,
      smtpPortSsl: asset.smtpPortSsl,
      smtpPortStarttls: asset.smtpPortStarttls,
      dailySendLimit: asset.dailySendLimit,
    }
  }
  if (asset.platform === 'feishu') {
    return { platform: 'feishu', botId: '', secret: '', appId: asset.appId, appSecret: asset.appSecret }
  }
  return { platform: 'wecom', botId: asset.botId, secret: asset.secret, appId: '', appSecret: '' }
}

function normalizeAssetList(raw) {
  const arr = Array.isArray(raw) ? raw : []
  const out = []
  const seen = new Set()
  arr.forEach((entry, index) => {
    const asset = normalizeAsset(entry, index)
    if (asset === null || seen.has(asset.id)) return
    seen.add(asset.id)
    out.push(asset)
  })
  return out
}

/** @param {{ file?: string, log?: Function, onWrite?: Function }} [options] */
export function createAssetStore({ file = defaultAssetsPath(), log, onWrite } = {}) {
  let assets = []
  let loaded = false
  let error = null

  function read() {
    try {
      const text = fs.readFileSync(file, 'utf8')
      const parsed = JSON.parse(text)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('assets file is not an object')
      }
      assets = normalizeAssetList(parsed.assets)
      loaded = true
      error = null
      return { found: true, assets: assets.length }
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        assets = []
        loaded = true
        error = null
        return { found: false, assets: 0 }
      }
      loaded = true
      error = String(err && err.message || err)
      try { log?.('warn', `assets file ${file}: ${error}`) } catch {}
      assets = []
      return { found: true, assets: 0, error }
    }
  }

  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      const body = JSON.stringify({ version: ASSET_SCHEMA_VERSION, savedAt: Date.now(), assets }, null, 2)
      const temp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(temp, body, { encoding: 'utf8', mode: 0o600 })
      fs.renameSync(temp, file)
      try { fs.chmodSync(file, 0o600) } catch {}
      onWrite?.({ ok: true, at: Date.now() })
    } catch (err) {
      try { log?.('warn', `assets write failed: ${err && err.message || err}`) } catch {}
      onWrite?.({ ok: false, at: Date.now(), error: String(err && err.message || err) })
    }
  }

  return {
    path: file,
    load: read,
    list() { return assets.map(a => ({ ...a })) },
    get(id) { return assets.find(a => a.id === id) },
    add(input) {
      const asset = normalizeAsset(input, assets.length)
      if (asset === null) return null
      if (assets.some(a => a.id === asset.id)) return assets.find(a => a.id === asset.id)
      assets.push(asset)
      save()
      return asset
    },
    addMany(list) {
      let added = 0
      for (const input of Array.isArray(list) ? list : []) {
        const asset = normalizeAsset(input, assets.length)
        if (asset === null || assets.some(a => a.id === asset.id)) continue
        assets.push(asset); added += 1
      }
      if (added > 0) save()
      return added
    },
    remove(id) {
      const before = assets.length
      assets = assets.filter(a => a.id !== id)
      if (assets.length !== before) save()
      return assets.length !== before
    },
    get error() { return error },
    get loaded() { return loaded },
    summary() {
      const bot = assets.filter(a => a.kind === 'bot').length
      return { total: assets.length, bot, mail: assets.length - bot }
    },
  }
}

/**
 * Minimal RFC-4180-style CSV parser.  CSV is the interchange format in the
 * handoff directory and must not grow a dependency for a one-shot import.
 */
export function parseCsv(text) {
  const rows = []
  let row = []
  let field = ''
  let quoted = false
  const src = String(text || '').replace(/^\uFEFF/, '')
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 1 } else quoted = false
      } else field += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') { row.push(field); field = '' }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = '' }
    else if (ch !== '\r') field += ch
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row) }
  if (rows.length === 0) return []
  const headers = rows.shift().map(h => h.trim())
  return rows.filter(r => r.length > 0 && r.some(Boolean)).map(r => {
    const obj = {}
    headers.forEach((h, i) => { obj[h] = r[i] ?? '' })
    return obj
  })
}

/**
 * Read the three handoff CSV files into normalised assets.  Missing files are
 * simply absent: an installation may only have mail boxes or only bots.
 */
export function readHandoffAssets(dir) {
  const out = []
  const read = name => {
    try { return parseCsv(fs.readFileSync(path.join(dir, name), 'utf8')) } catch { return [] }
  }
  for (const row of read('feishu-agent-mailboxes.csv')) {
    out.push({
      ...row,
      kind: 'mail',
      source: 'feishu-agent-mailboxes.csv',
      sourceIndex: intOf(row.index, 0),
    })
  }
  for (const row of read('feishu-bots.csv')) {
    out.push({
      ...row,
      kind: 'bot',
      platform: 'feishu',
      appId: row.key,
      appSecret: row.secret,
      source: 'feishu-bots.csv',
      sourceIndex: 0,
    })
  }
  for (const row of read('wecom-bots.csv')) {
    out.push({
      ...row,
      kind: 'bot',
      platform: 'wecom',
      source: 'wecom-bots.csv',
      sourceIndex: 0,
    })
  }
  return normalizeAssetList(out)
}

export function importHandoffDir(store, dir) {
  return store.addMany(readHandoffAssets(dir))
}
