import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createStore, defaultStatePath, STATE_VERSION } from '../lib/host/persist.js'
import { createBridgeState } from '../lib/host/state.js'

/** A throwaway directory per test. */
function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wecom-bridge-state-'))
}

test('the default location follows $DSH_HOME, then the home directory', () => {
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = path.join(tempDir(), 'dsh-home')
    assert.equal(defaultStatePath(), path.join(process.env.DSH_HOME, 'wecom-bridge', 'state.json'))
    delete process.env.DSH_HOME
    assert.equal(defaultStatePath(), path.join(os.homedir(), '.dsh', 'wecom-bridge', 'state.json'))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('a missing file is first boot, not an error', () => {
  const store = createStore({ file: path.join(tempDir(), 'nested', 'state.json') })
  const loaded = store.load()
  assert.equal(loaded.found, false)
  assert.equal(loaded.data, null)
  assert.equal(loaded.error, undefined)
})

test('save then load round-trips the payload', () => {
  const file = path.join(tempDir(), 'state.json')
  const store = createStore({ file })
  const payload = { version: STATE_VERSION, savedAt: 1, bindings: [{ id: 'b1', botId: 'bot' }], settings: {} }
  store.writeNow(payload)

  const loaded = createStore({ file }).load()
  assert.equal(loaded.found, true)
  assert.deepEqual(loaded.data, payload)
  assert.equal(fs.existsSync(`${file}.${process.pid}.tmp`), false)
})

test('the file is written 0600 where the platform has modes', { skip: process.platform === 'win32' }, () => {
  const file = path.join(tempDir(), 'state.json')
  createStore({ file }).writeNow({ bindings: [] })
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
})

test('save() debounces and flush() lands the last snapshot', () => {
  const file = path.join(tempDir(), 'state.json')
  const store = createStore({ file })
  store.save({ bindings: [{ id: 'first' }] })
  store.save({ bindings: [{ id: 'last' }] })
  assert.equal(fs.existsSync(file), false)
  store.flush()
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).bindings, [{ id: 'last' }])
})

test('a corrupt file is reported and treated as empty rather than thrown', () => {
  const file = path.join(tempDir(), 'state.json')
  fs.writeFileSync(file, '{ not json', 'utf8')
  const loaded = createStore({ file }).load()
  assert.equal(loaded.found, true)
  assert.equal(loaded.data, null)
  assert.match(loaded.error, /valid JSON/)
})

test('a JSON array is not a state file', () => {
  const file = path.join(tempDir(), 'state.json')
  fs.writeFileSync(file, '[]', 'utf8')
  const loaded = createStore({ file }).load()
  assert.equal(loaded.data, null)
  assert.match(loaded.error, /not an object/)
})

test('an unwritable path reports instead of throwing', () => {
  // A file where the directory should be: mkdir fails, the store must swallow it.
  const dir = tempDir()
  const blocker = path.join(dir, 'blocked')
  fs.writeFileSync(blocker, '', 'utf8')
  const results = []
  const store = createStore({ file: path.join(blocker, 'state.json'), onWrite: result => results.push(result) })
  const result = store.writeNow({ bindings: [] })
  assert.equal(result.ok, false)
  assert.equal(typeof result.error, 'string')
  assert.equal(results.length, 1)
})

test('the persisted projection keeps the group id and drops per-process verdicts', () => {
  const state = createBridgeState({
    bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1', secret: 'shh', chatId: 'chat-1', prompt: 'p' }],
  })
  // A runtime verdict that must not survive a restart.
  state.patchBinding('b1', { turn: 'error', botState: 'online', queueDepth: 4, lastError: 'boom' })

  const [durable] = state.toPersisted()
  assert.equal(durable.chatId, 'chat-1')
  assert.equal(durable.secret, 'shh')
  assert.equal(durable.turn, undefined)
  assert.equal(durable.botState, undefined)
  assert.equal(durable.queueDepth, undefined)
  assert.equal(durable.lastError, undefined)
})

test('loadPersisted restores rows, chat ids and settings', () => {
  const store = createBridgeState({})
  const count = store.loadPersisted({
    bindings: [
      { id: 'b1', sessionId: 's1', sessionTitle: '桥测-A', botId: 'bot1', secret: 'k', chatId: 'chat-1', prompt: 'hello' },
      { id: 'b2', sessionId: 's2', botId: 'bot2', secret: 'k2', chatId: null },
    ],
    settings: { defaultPrompt: '默认提示', promptByBotId: { bot2: '记住的' } },
  })
  assert.equal(count, 2)
  const rows = store.snapshot().rows
  assert.deepEqual(rows.map(row => row.bindingState), ['active', 'awaiting_chat'])
  assert.deepEqual(rows.map(row => row.chatId), ['chat-1', null])
  assert.equal(store.snapshot().settings.defaultPrompt, '默认提示')
  assert.equal(store.snapshot().settings.promptByBotId.bot2, '记住的')
  // Volatile fields are rebuilt, never restored: a fresh row is idle and offline.
  assert.equal(rows[0].sessionState, 'waiting')
  assert.equal(rows[0].botState, 'offline')
})

test('persisted entries without an identity are skipped, the rest survive', () => {
  const store = createBridgeState({})
  const count = store.loadPersisted({
    bindings: [null, { sessionId: '', botId: 'x' }, { sessionId: 's1', botId: 'bot1' }],
  })
  assert.equal(count, 1)
})

test('settings only accept a non-empty default prompt', () => {
  const store = createBridgeState({})
  assert.equal(store.setDefaultPrompt('   '), false)
  assert.equal(store.setDefaultPrompt('直答'), true)
  assert.equal(store.snapshot().settings.defaultPrompt, '直答')
})

test('the snapshot carries no secret and does report where it is stored', () => {
  const store = createBridgeState({})
  store.loadPersisted({ bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1', secret: 'top-secret' }] })
  store.setPersistence({ path: '/home/dsh/.dsh/wecom-bridge/state.json', savedAt: 7, error: null })
  const snapshot = store.snapshot()
  assert.equal(JSON.stringify(snapshot).includes('top-secret'), false)
  assert.equal(snapshot.persistence.path, '/home/dsh/.dsh/wecom-bridge/state.json')
  assert.equal(snapshot.persistence.error, null)
})
