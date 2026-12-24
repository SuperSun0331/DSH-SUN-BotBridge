import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createAssetStore, parseCsv, readHandoffAssets, publicAsset } from '../lib/host/assets.js'

test('parseCsv handles quoted commas, escaped quotes and CRLF', () => {
  const rows = parseCsv('a,b,c\r\n"x, y","he said ""hi""",z\r\n')
  assert.deepEqual(rows, [{ a: 'x, y', b: 'he said "hi"', c: 'z' }])
})

test('readHandoffAssets normalises the three handoff CSV files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'botbridge-handoff-'))
  fs.writeFileSync(path.join(dir, 'feishu-agent-mailboxes.csv'), [
    'index,email,display_name,password,imap_host,imap_port,imap_security,smtp_host,smtp_port_ssl,smtp_port_starttls,daily_send_limit,agent_id,note,status,role',
    '1,index1@example.test,index1,pw1,imap.feishu.cn,993,SSL/TLS,smtp.feishu.cn,465,587,100,,预留,登录已验证,agent',
  ].join('\n'))
  fs.writeFileSync(path.join(dir, 'feishu-bots.csv'), 'name,key,secret,note\n飞书机器人2,cli_x,sec,ok\n')
  fs.writeFileSync(path.join(dir, 'wecom-bots.csv'), 'name,bot_id,secret,created_at,note\nBOT2,aib_x,sec2,2026-01-01,待分配\n')
  const assets = readHandoffAssets(dir)
  assert.equal(assets.length, 3)
  assert.equal(assets.find(a => a.kind === 'mail').email, 'index1@example.test')
  assert.equal(assets.find(a => a.platform === 'feishu').appId, 'cli_x')
  assert.equal(assets.find(a => a.platform === 'wecom').botId, 'aib_x')
  assert.equal('password' in publicAsset(assets.find(a => a.kind === 'mail')), false)
})

test('createAssetStore is idempotent and publicAsset hides credentials', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'botbridge-assets-')), 'assets.json')
  const store = createAssetStore({ file })
  store.load()
  const input = { kind: 'mail', name: 'm', email: 'm@example.test', password: 'pw', dailySendLimit: 100 }
  assert.equal(store.addMany([input]), 1)
  assert.equal(store.addMany([input]), 0)
  assert.equal(store.list().length, 1)
  assert.equal(JSON.stringify(publicAsset(store.list()[0])).includes('pw'), false)
  assert.equal(store.summary().mail, 1)
  assert.equal(fs.existsSync(file), true)
})
