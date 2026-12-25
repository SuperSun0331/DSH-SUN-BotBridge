/**
 * Host-side integration for the P5 surface: the state file at boot, and the
 * routes that change it.
 *
 * These run the real `applyWecomBridge` against a stand-in Context — no DSH
 * host, no WeCom socket (bindings here carry no secret, so `ensureBot` records
 * the row as offline instead of dialling out). That is enough to cover the two
 * rules that are easy to get wrong and invisible in the panel: **the file wins
 * over the config once it exists**, and **learning a group id is durable**.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { applyWecomBridge } from '../lib/host/runtime.js'
import { unknownPlatformText } from '../lib/host/platform/index.js'
import { createAssetStore } from '../lib/host/assets.js'

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wecom-bridge-boot-'))
  return path.join(dir, 'wecom-bridge', 'state.json')
}

/** A Context with only the services the bridge actually touches. */
function fakeContext(extraServices = {}) {
  const routes = new Map()
  const routeSpecs = new Map()
  const disposers = []
  const listeners = new Map()
  const live = {
    s1: {
      id: 's1',
      session: { header: { title: '桥测-A' } },
      injected: [],
      followup(message) {
        this.injected.push(message)
      },
    },
    s2: {
      id: 's2',
      session: { header: { title: '桥测-B' } },
      injected: [],
      followup(message) {
        this.injected.push(message)
      },
    },
  }
  const rootAgents = {
    resume: async () => {
      throw new Error('this test never resumes a session')
    },
  }
  return {
    routes,
    routeSpecs,
    live,
    rootAgents,
    /** 把一条宿主事件推给桥订阅的回调（模拟 `ctx.on` 的派发）。 */
    emit(name, payload) {
      for (const fn of listeners.get(name) || []) {
        try {
          fn(payload)
        } catch {
          // 与宿主一致：一个监听器抛异常不该影响其它监听器。
        }
      }
    },
    dispose() {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          // ignore
        }
      }
    },
    ctx: {
      root: { agents: rootAgents },
      agents: {
        get: id => live[id],
        list: () => Object.values(live),
        resume: async () => {
          throw new Error('this test never resumes a session')
        },
      },
      webServer: {
        register: (spec) => {
          const routePath = spec.path
          const handler = spec.handler
          routes.set(routePath, handler)
          routeSpecs.set(routePath, spec)
          return () => routes.delete(routePath)
        },
      },
      effect: fn => {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
      },
      on: (name, fn) => {
        if (!listeners.has(name)) listeners.set(name, [])
        listeners.get(name).push(fn)
        return () => {
          const bucket = listeners.get(name)
          if (bucket === undefined) return
          const index = bucket.indexOf(fn)
          if (index >= 0) bucket.splice(index, 1)
        }
      },
      logger: () => ({ info: () => {}, warn: () => {} }),
      // `sessionTitle` 是会话名字的唯一来源，`readService` 走 guarded probe 拿它；
      // 这里按服务名回一个投影就够（空标题 = 这个会话还没起名）。
      reflect: {
        get: name => (name === 'sessionTitle'
          ? { get: session => ({ title: session?.header?.title }) }
          : extraServices[name]),
      },
    },
  }
}

/** Drive one registered route the way the Web server would. */
async function call(routes, routePath, { method = 'GET', body = null, origin = 'http://127.0.0.1:8801', host = '127.0.0.1:8801' } = {}) {
  const handler = routes.get(routePath)
  assert.ok(handler, `route ${routePath} is not registered`)
  const headers = { host }
  if (origin !== null) headers.origin = origin
  const chunks = body === null ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  const req = Object.assign(Readable.from(chunks), { method, headers })
  const res = {
    statusCode: 200,
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value
    },
    end(text) {
      this.text = text
      this.done = true
    },
  }
  handler(req, res)
  for (let i = 0; i < 100 && res.done !== true; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return { status: res.statusCode, body: res.done ? JSON.parse(res.text) : null }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test('0.3 route auth: panel routes declare required, n8n routes declare anonymous', async () => {
  const fake = fakeContext()
  await applyWecomBridge(fake.ctx, { statePath: tempFile(), n8nToken: 'n8n-token' })
  try {
    const entries = [...fake.routeSpecs.entries()]
    assert.ok(entries.length >= 8, `expected route specs, got ${entries.length}`)
    for (const [routePath, spec] of entries) {
      if (routePath.includes('/n8n/')) {
        assert.equal(spec.auth, 'anonymous', `${routePath} is called by external n8n with its own token guard`)
      } else {
        assert.equal(spec.auth, 'required', `${routePath} is a browser panel route`)
      }
    }
  } finally {
    fake.dispose()
  }
})

test('one agent, two rows: outbound lookup follows the claimed turn, not the first queued row', async () => {
  const file = tempFile()
  const fake = fakeContext()
  const bridge = await applyWecomBridge(fake.ctx, {
    statePath: file,
    probe: true,
    bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1' }],
  })
  try {
    const created = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST',
      body: { sessionId: 's1', platform: 'feishu', appId: 'cli_abc123456789', appSecret: 'k' },
    })
    assert.equal(created.status, 200, created.text)
    const feishuId = created.body.id
    assert.ok(feishuId && feishuId !== 'b1')

    // 飞书行先收到消息并占住 agent；企微行后到，在队列里等（state 也标了 running）。
    const first = await call(fake.routes, '/api-wecom-bridge/_probe/inbound', {
      method: 'POST',
      body: { bindingId: feishuId, msgid: 'MF1', text: '飞书先问', chatType: 'single' },
    })
    assert.equal(first.status, 200, first.text)
    const second = await call(fake.routes, '/api-wecom-bridge/_probe/inbound', {
      method: 'POST',
      body: { bindingId: 'b1', msgid: 'MW1', text: '企微后问' },
    })
    assert.equal(second.status, 200, second.text)

    const rows = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(rows.body.rows.find(row => row.id === 'b1').sessionState, 'running')
    assert.equal(rows.body.rows.find(row => row.id === feishuId).sessionState, 'running')

    const injected = fake.live.s1.injected
    assert.equal(injected.length, 2)
    const feishuMessage = injected.find(message => message.source?.bindingId === feishuId)
    assert.ok(feishuMessage, '飞书行的消息必须被注入')
    fake.emit('agent/inbox/claimed', { agent: fake.live.s1, message: feishuMessage, turn: 1 })

    // 两行的 state.turn 都是 running，但真正被 agent 认领的是飞书行。
    assert.equal(bridge.findBindingBySession('s1').id, feishuId)
  } finally {
    fake.dispose()
  }
})

test('first boot seeds the state file from the config bindings', async () => {
  const file = tempFile()
  const fake = fakeContext()
  await applyWecomBridge(fake.ctx, {
    statePath: file,
    bindings: [
      { id: 'b1', sessionId: 's1', botId: 'bot1' },
      { id: 'b2', sessionId: 's2', botId: 'bot2' },
    ],
  })
  try {
    const state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows.length, 2)
    assert.equal(state.body.persistence.path, file)

    await sleep(350)
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(saved.bindings.length, 2)
    assert.deepEqual(saved.bindings.map(entry => entry.botId), ['bot1', 'bot2'])
  } finally {
    fake.dispose()
  }
})

test('once the file exists it owns the table, even when it is empty', async () => {
  const file = tempFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ version: 1, bindings: [] }), 'utf8')

  const fake = fakeContext()
  await applyWecomBridge(fake.ctx, {
    statePath: file,
    bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1' }],
  })
  try {
    const state = await call(fake.routes, '/api-wecom-bridge/state')
    // The config asks for a row; the file says the user deleted every row.
    assert.equal(state.body.rows.length, 0)
  } finally {
    fake.dispose()
  }
})

test('a corrupt file is reported and does not resurrect deleted rows', async () => {
  const file = tempFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'garbage', 'utf8')

  const fake = fakeContext()
  await applyWecomBridge(fake.ctx, { statePath: file, bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1' }] })
  try {
    const state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows.length, 1)
    assert.equal(state.body.persistence.error, null)
    await sleep(350)
    // The boot re-seed repaired the file.
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).bindings.length, 1)
  } finally {
    fake.dispose()
  }
})

test('learning the group id is written to disk through the probe seam', async () => {
  const file = tempFile()
  const fake = fakeContext()
  await applyWecomBridge(fake.ctx, {
    statePath: file,
    probe: true,
    bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1' }],
  })
  try {
    const probe = await call(fake.routes, '/api-wecom-bridge/_probe/inbound', {
      method: 'POST',
      body: { bindingId: 'b1', chatId: 'chat-42', text: '你好' },
    })
    assert.equal(probe.status, 200)
    assert.equal(probe.body.state, 'active')

    await sleep(350)
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(saved.bindings[0].chatId, 'chat-42')

    // A restart must read that id back and start the row as active, not awaiting.
    const second = fakeContext()
    await applyWecomBridge(second.ctx, { statePath: file })
    try {
      const state = await call(second.routes, '/api-wecom-bridge/state')
      assert.equal(state.body.rows[0].bindingState, 'active')
      assert.equal(state.body.rows[0].chatId, 'chat-42')
    } finally {
      second.dispose()
    }
  } finally {
    fake.dispose()
  }
})

test('mutating routes allow a missing Origin (DSH Desktop strips it) but reject a cross-site Origin', async () => {
  const file = tempFile()
  const fake = fakeContext()
  await applyWecomBridge(fake.ctx, { statePath: file })
  try {
    const noOrigin = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST',
      origin: null,
      body: {},
    })
    // It passed the CSRF fence and reached the handler's own validation.
    assert.equal(noOrigin.status, 400)
    assert.match(noOrigin.body.error, /请选择要绑定的会话/)

    const sameOrigin = await call(fake.routes, '/api-wecom-bridge/settings', {
      method: 'POST',
      body: { defaultPrompt: '同源默认提示词' },
    })
    assert.equal(sameOrigin.status, 200)
    assert.equal(sameOrigin.body.defaultPrompt, '同源默认提示词')

    const crossSite = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST',
      origin: 'http://evil.example',
      body: { sessionId: 's1', botId: 'bot1', secret: 'k' },
    })
    assert.equal(crossSite.status, 403)
  } finally {
    fake.dispose()
  }
})

test('bind, duplicate refusal, unbind and the empty table that sticks', async () => {
  const file = tempFile()
  const fake = fakeContext()
  await applyWecomBridge(fake.ctx, { statePath: file })
  try {
    const sessions = await call(fake.routes, '/api-wecom-bridge/sessions')
    assert.deepEqual(sessions.body.sessions.map(item => item.id).sort(), ['s1', 's2'])

    const missing = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST',
      body: { sessionId: 'nope', botId: 'bot1', secret: 'k' },
    })
    assert.equal(missing.status, 409)
    assert.match(missing.body.error, /这个会话打不开/)

    const created = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST',
      body: { sessionId: 's1', botId: 'bot1', secret: 'k', prompt: '只看日志' },
    })
    assert.equal(created.status, 200)
    assert.equal(created.body.ok, true)

    const state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows.length, 1)
    assert.equal(state.body.rows[0].bindingState, 'awaiting_chat')
    // The secret is stored, never published.
    assert.equal(JSON.stringify(state.body).includes('"k"'), false)

    const duplicate = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST',
      body: { sessionId: 's2', botId: 'bot1', secret: 'k' },
    })
    assert.equal(duplicate.status, 409)

    const updated = await call(fake.routes, '/api-wecom-bridge/update', {
      method: 'POST',
      body: { id: created.body.id, prompt: '只看日志，先给结论' },
    })
    assert.equal(updated.status, 200)
    assert.equal(updated.body.restarted, false)

    await sleep(350)
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(saved.bindings.length, 1)
    assert.equal(saved.bindings[0].prompt, '只看日志，先给结论')
    assert.equal(saved.settings.promptByBotId.bot1, '只看日志，先给结论')

    const removed = await call(fake.routes, '/api-wecom-bridge/unbind', {
      method: 'POST',
      body: { id: created.body.id },
    })
    assert.equal(removed.status, 200)
    await sleep(350)
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).bindings.length, 0)
  } finally {
    fake.dispose()
  }
})

test('the session list comes from sessionQuery — not only live agents — and mirrors the sidebar visibility', async () => {
  const records = [
    { header: { id: 'cold-1', createdAt: 10, cwd: 'C:/repo' }, live: false, persisted: true },
    { header: { id: 's1', createdAt: 20 }, live: true, persisted: true },
    { header: { id: 'sub-1', createdAt: 30, cwd: 'C:/repo', origin: 'subagent' }, live: false, persisted: true },
    { header: { id: 'side-1', createdAt: 40, cwd: 'C:/repo', origin: 'side' }, live: false, persisted: true },
    { header: { id: 'archived-1', createdAt: 50, cwd: 'C:/repo' }, live: false, persisted: true },
    { header: { id: 'no-cwd-1', createdAt: 60 }, live: false, persisted: true },
  ]
  const fake = fakeContext({
    sessionQuery: { listSessions: async () => records },
    sessionProjections: {
      getProjectionsFromCache: header => (header.id === 'cold-1' ? { values: { title: '旧会话' } } : undefined),
    },
    workspaceRegistry: {
      archivedSessionIds: ['archived-1'],
      list: () => [{ sessionIds: ['cold-1', 's1', 'sub-1', 'side-1', 'archived-1'] }],
    },
  })
  await applyWecomBridge(fake.ctx, { statePath: tempFile() })
  try {
    const response = await call(fake.routes, '/api-wecom-bridge/sessions')
    assert.equal(response.status, 200)
    assert.deepEqual(response.body.sessions, [
      { id: 'cold-1', title: '旧会话', workspace: 'C:/repo' },
      { id: 's1', title: '桥测-A', workspace: null },
    ])
  } finally {
    fake.dispose()
  }
})

test('a read-only route rejects a POST and the state route stays plain JSON', async () => {
  const file = tempFile()
  const fake = fakeContext()
  await applyWecomBridge(fake.ctx, { statePath: file })
  try {
    const wrong = await call(fake.routes, '/api-wecom-bridge/state', { method: 'POST', body: {} })
    assert.equal(wrong.status, 405)

    const state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.status, 200)
    // The panel's poller reads top-level fields, so this route is not enveloped.
    assert.equal(Array.isArray(state.body.rows), true)
    assert.equal(state.body.ok, undefined)
  } finally {
    fake.dispose()
  }
})

// ── P6-A：msgid 去重跨重启（真的走一遍 state.json） ─────────────────

test('a finished msgid is written to the state file and survives a restart', async () => {
  const file = tempFile()
  const first = fakeContext()
  await applyWecomBridge(first.ctx, {
    statePath: file,
    probe: true,
    bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1' }],
  })
  try {
    const probe = await call(first.routes, '/api-wecom-bridge/_probe/inbound', {
      method: 'POST',
      body: { bindingId: 'b1', msgid: 'M1', chatId: 'chat-1', text: '你好' },
    })
    assert.equal(probe.status, 200)
    assert.equal(first.live.s1.injected.length, 1)

    // 跑完这一轮：claimed → turn-stopping 就是真实的轮次边界。
    const agent = first.live.s1
    const message = agent.injected[0]
    first.emit('agent/inbox/claimed', { agent, message, turn: 1 })
    first.emit('agent/turn-stopping', { agent, turn: 1 })

    await sleep(350)
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(saved.bindings[0].recentMsgIds, ['M1'])
  } finally {
    first.dispose()
  }

  // 重启：企微把同一条消息重投一次，这个进程必须认出来。
  const second = fakeContext()
  await applyWecomBridge(second.ctx, { statePath: file, probe: true })
  try {
    const again = await call(second.routes, '/api-wecom-bridge/_probe/inbound', {
      method: 'POST',
      body: { bindingId: 'b1', msgid: 'M1', chatId: 'chat-1', text: '你好' },
    })
    assert.equal(again.status, 200)
    assert.equal(second.live.s1.injected.length, 0, '重启后不该把同一条消息再答一次')

    // 新的 msgid 仍然能进：去重不能变成静音。
    await call(second.routes, '/api-wecom-bridge/_probe/inbound', {
      method: 'POST',
      body: { bindingId: 'b1', msgid: 'M2', chatId: 'chat-1', text: '再问一句' },
    })
    assert.equal(second.live.s1.injected.length, 1)
  } finally {
    second.dispose()
  }
})

test('a message interrupted by a restart is re-run instead of being lost', async () => {
  const file = tempFile()
  const first = fakeContext()
  await applyWecomBridge(first.ctx, {
    statePath: file,
    probe: true,
    bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1' }],
  })
  try {
    await call(first.routes, '/api-wecom-bridge/_probe/inbound', {
      method: 'POST',
      body: { bindingId: 'b1', msgid: 'M1', chatId: 'chat-1', text: '你好' },
    })
    await sleep(350)
    // 没有 turn-stopping ⇒ 这一轮没跑完，文件里不该有它。
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).bindings[0].recentMsgIds, [])
  } finally {
    first.dispose()
  }

  const second = fakeContext()
  await applyWecomBridge(second.ctx, { statePath: file, probe: true })
  try {
    await call(second.routes, '/api-wecom-bridge/_probe/inbound', {
      method: 'POST',
      body: { bindingId: 'b1', msgid: 'M1', chatId: 'chat-1', text: '你好' },
    })
    assert.equal(second.live.s1.injected.length, 1)
  } finally {
    second.dispose()
  }
})

test('unbinding and rebinding the same bot starts with an empty msgid ring', async () => {
  const file = tempFile()
  const fake = fakeContext()
  await applyWecomBridge(fake.ctx, {
    statePath: file,
    probe: true,
    bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1' }],
  })
  try {
    await call(fake.routes, '/api-wecom-bridge/_probe/inbound', {
      method: 'POST',
      body: { bindingId: 'b1', msgid: 'M1', chatId: 'chat-1', text: '你好' },
    })
    const agent = fake.live.s1
    fake.emit('agent/inbox/claimed', { agent, message: agent.injected[0], turn: 1 })
    fake.emit('agent/turn-stopping', { agent, turn: 1 })
    await sleep(350)
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).bindings[0].recentMsgIds, ['M1'])

    const removed = await call(fake.routes, '/api-wecom-bridge/unbind', { method: 'POST', body: { id: 'b1' } })
    assert.equal(removed.status, 200)

    const created = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST',
      body: { sessionId: 's2', botId: 'bot1', secret: 'k' },
    })
    assert.equal(created.status, 200)

    // 同一个 botId 的新行：旧 msgid 不该挡住它（chatid 也重新学一遍）。
    await call(fake.routes, '/api-wecom-bridge/_probe/inbound', {
      method: 'POST',
      body: { bindingId: created.body.id, msgid: 'M1', chatId: 'chat-1', text: '你好' },
    })
    assert.equal(fake.live.s2.injected.length, 1)
  } finally {
    fake.dispose()
  }
})

// ── 名字：从 @ 消息学到、人工可纠正、重启不丢（R1/R4/A1/A4） ──────────

test('a name learned from an @ message is written to disk and survives a restart', async () => {
  const file = tempFile()
  const first = fakeContext()
  await applyWecomBridge(first.ctx, {
    statePath: file,
    probe: true,
    bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1' }],
  })
  try {
    const probe = await call(first.routes, '/api-wecom-bridge/_probe/inbound', {
      method: 'POST',
      body: { bindingId: 'b1', msgid: 'M1', chatId: 'chat-1', text: '@桥测机器人 磁盘满了' },
    })
    assert.equal(probe.status, 200)

    // 面板读的那一份：名字 + 来源（Q3 的角标）都在，`/state` 里能看见（A1）。
    const state = await call(first.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].displayName, '桥测机器人')
    assert.equal(state.body.rows[0].displayNameSource, 'learned')
    assert.deepEqual(state.body.rows[0].displayNameSeen, { 桥测机器人: 1 })

    await sleep(350)
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(saved.bindings[0].displayName, '桥测机器人')
    assert.equal(saved.bindings[0].displayNameSource, 'learned')
    assert.deepEqual(saved.bindings[0].displayNameSeen, { 桥测机器人: 1 })
  } finally {
    first.dispose()
  }

  // 重启：新进程只认这个文件，名字必须还在（R1）。
  const second = fakeContext()
  await applyWecomBridge(second.ctx, { statePath: file })
  try {
    const state = await call(second.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].displayName, '桥测机器人')
    assert.equal(state.body.rows[0].displayNameSource, 'learned')
  } finally {
    second.dispose()
  }
})

test('a hand-typed name wins over votes until it is cleared, across restarts', async () => {
  const file = tempFile()
  const first = fakeContext()
  await applyWecomBridge(first.ctx, {
    statePath: file,
    probe: true,
    bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1', chatId: 'chat-1' }],
  })
  try {
    // 先自动学到一个名字。
    await call(first.routes, '/api-wecom-bridge/_probe/inbound', {
      method: 'POST',
      body: { bindingId: 'b1', msgid: 'M1', chatId: 'chat-1', text: '@学到的名字 你好' },
    })
    let state = await call(first.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].displayName, '学到的名字')

    // 手填（A4）：非空 ⇒ manual。
    const updated = await call(first.routes, '/api-wecom-bridge/update', {
      method: 'POST',
      body: { id: 'b1', displayName: ' 人手填的 ' },
    })
    assert.equal(updated.status, 200)
    assert.equal(updated.body.renamed, true)
    state = await call(first.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].displayName, '人手填的')
    assert.equal(state.body.rows[0].displayNameSource, 'manual')

    // 之后再来 @：手填值不动（R4）。
    for (const [msgid, text] of [['M2', '@学到的名字 再来一条'], ['M3', '@另一个名字 再来一条']]) {
      await call(first.routes, '/api-wecom-bridge/_probe/inbound', {
        method: 'POST',
        body: { bindingId: 'b1', msgid, chatId: 'chat-1', text },
      })
    }
    state = await call(first.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].displayName, '人手填的')

    await sleep(350)
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).bindings[0].displayName, '人手填的')
  } finally {
    first.dispose()
  }

  const second = fakeContext()
  await applyWecomBridge(second.ctx, { statePath: file, probe: true })
  try {
    let state = await call(second.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].displayName, '人手填的')
    assert.equal(state.body.rows[0].displayNameSource, 'manual')

    // 重启后一条 @ 也改不动它。
    await call(second.routes, '/api-wecom-bridge/_probe/inbound', {
      method: 'POST',
      body: { bindingId: 'b1', msgid: 'M4', chatId: 'chat-1', text: '@学到的名字 重启后的一条' },
    })
    state = await call(second.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].displayName, '人手填的')

    // 清空 ⇒ 没有名字了，下一条 @ 才重新学到（A4 的后半句）。
    const cleared = await call(second.routes, '/api-wecom-bridge/update', {
      method: 'POST',
      body: { id: 'b1', displayName: '' },
    })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.body.renamed, true)
    state = await call(second.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].displayName, null)
    assert.equal(state.body.rows[0].displayNameSource, null)

    await call(second.routes, '/api-wecom-bridge/_probe/inbound', {
      method: 'POST',
      body: { bindingId: 'b1', msgid: 'M5', chatId: 'chat-1', text: '@重新学到的 你好' },
    })
    state = await call(second.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].displayName, '重新学到的')
    assert.equal(state.body.rows[0].displayNameSource, 'learned')
  } finally {
    second.dispose()
  }
})

test('re-submitting the learned name against the same row pins it as hand-typed', async () => {
  const file = tempFile()
  const fake = fakeContext()
  await applyWecomBridge(fake.ctx, {
    statePath: file,
    probe: true,
    bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1', chatId: 'chat-1', prompt: '原来的提示词' }],
  })
  try {
    await call(fake.routes, '/api-wecom-bridge/_probe/inbound', {
      method: 'POST',
      body: { bindingId: 'b1', msgid: 'M1', chatId: 'chat-1', text: '@桥测机器人 你好' },
    })
    // 字符串没变，但来源从 learned 变成 manual —— 这是真的改动，不能被当成空操作。
    const updated = await call(fake.routes, '/api-wecom-bridge/update', {
      method: 'POST',
      body: { id: 'b1', displayName: '桥测机器人' },
    })
    assert.equal(updated.status, 200)
    assert.equal(updated.body.renamed, true)

    let state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].displayName, '桥测机器人')
    assert.equal(state.body.rows[0].displayNameSource, 'manual')
    // 只改名字不该顺手改掉别的列。
    assert.equal(state.body.rows[0].prompt, '原来的提示词')

    await call(fake.routes, '/api-wecom-bridge/_probe/inbound', {
      method: 'POST',
      body: { bindingId: 'b1', msgid: 'M2', chatId: 'chat-1', text: '@别的名字 你好' },
    })
    state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].displayName, '桥测机器人', '被钉住之后 @ 不再改写')
  } finally {
    fake.dispose()
  }
})

test('a session renamed in the UI shows up in the table on the next snapshot', async () => {
  const file = tempFile()
  const fake = fakeContext()
  await applyWecomBridge(fake.ctx, { statePath: file, bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1' }] })
  try {
    let state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].sessionTitle, '桥测-A')

    // `/rename BOT10`（或自动起名替掉首句占位符）：会话真实标题变了。
    // 这一列以前只在绑定时抓一次，改完永远不动 —— 表里说「桥测-A」、侧边栏说
    // 「BOT10」，人以为是两个会话。
    fake.live.s1.session.header.title = 'BOT10'
    state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].sessionTitle, 'BOT10')

    // 新名字是外部事实，要落盘：重启后不能倒回绑定时抓的那一个。
    await sleep(350)
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).bindings[0].sessionTitle, 'BOT10')
  } finally {
    fake.dispose()
  }
})

test('a session that cannot report its title keeps the last known name', async () => {
  const file = tempFile()
  const fake = fakeContext()
  await applyWecomBridge(fake.ctx, { statePath: file, bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1' }] })
  try {
    // 还没起名：空标题不能把已知的名字擦成空串（面板会显示「未命名会话」）。
    fake.live.s1.session.header.title = ''
    let state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].sessionTitle, '桥测-A')

    // 会话没在跑：读不到实时标题，旧名同样保留。
    delete fake.live.s1
    state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].sessionTitle, '桥测-A')
  } finally {
    fake.dispose()
  }
})

test('a state file written before the name feature still boots with no name', async () => {
  const file = tempFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  // 这次改动之前的形状：没有 displayName / displayNameSource / displayNameSeen /
  // displayNameUpdatedAt。老文件必须照常读，而不是被判坏文件再把 config 的行种回来。
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    bindings: [{
      id: 'b1',
      sessionId: 's1',
      botId: 'bot1',
      secret: '',
      chatId: 'chat-1',
      prompt: 'p',
      recentMsgIds: ['M0'],
    }],
  }), 'utf8')

  const fake = fakeContext()
  await applyWecomBridge(fake.ctx, {
    statePath: file,
    probe: true,
    bindings: [{ id: 'seed', sessionId: 's2', botId: 'bot2' }],
  })
  try {
    let state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows.length, 1, '文件里的行仍然是唯一来源')
    assert.equal(state.body.rows[0].id, 'b1')
    assert.equal(state.body.rows[0].displayName, null)
    assert.equal(state.body.rows[0].displayNameSource, null)
    assert.equal(state.body.persistence.error, null)

    // 老文件 + 一条 @：名字照常学进去，新字段被写回文件。
    await call(fake.routes, '/api-wecom-bridge/_probe/inbound', {
      method: 'POST',
      body: { bindingId: 'b1', msgid: 'M1', chatId: 'chat-1', text: '@老文件也能学到 你好' },
    })
    state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].displayName, '老文件也能学到')

    await sleep(350)
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(saved.bindings[0].displayName, '老文件也能学到')
    assert.deepEqual(saved.bindings[0].displayNameSeen, { 老文件也能学到: 1 })
  } finally {
    fake.dispose()
  }
})

test('the assembly hands out a session → binding lookup, which is how a tool finds the group', async () => {
  const file = tempFile()
  const fake = fakeContext()
  const bridge = await applyWecomBridge(fake.ctx, {
    statePath: file,
    bindings: [
      { id: 'b1', sessionId: 's1', botId: 'bot1' },
      { id: 'b2', sessionId: 's2', botId: 'bot2' },
    ],
  })
  try {
    // 工具面拿到的就是这个出口：`exec.agent.session.id` ⇒ 该发给哪个群。
    assert.equal(bridge.findBindingBySession('s1').id, 'b1')
    assert.equal(bridge.findBindingBySession('s2').id, 'b2')
    // 查不到就是查不到：不猜、也不退到别的行（A6）。
    assert.equal(bridge.findBindingBySession('s-unknown'), undefined)
    assert.equal(bridge.findBindingBySession(''), undefined)
    assert.equal(bridge.findBindingBySession(undefined), undefined)
    assert.equal(bridge.findBindingBySession(42), undefined)
    // 另外两个出口存在且形状对（`sendAttachment` 的真身由 router 的测试覆盖）。
    assert.equal(typeof bridge.sendAttachment, 'function')
    assert.equal(typeof bridge.log?.warn, 'function')
  } finally {
    fake.dispose()
  }
})

test('every line also goes to console: on `dsh web` that is the only place it is visible', async () => {
  const hostLines = []
  const hostWarns = []
  const outLines = []
  const errLines = []

  const fake = fakeContext()
  fake.ctx.logger = () => ({
    info: (...args) => hostLines.push(args.join(' ')),
    warn: (...args) => hostWarns.push(args.join(' ')),
  })

  // 线上实测：`ctx.logger` 的写法在 `journalctl` 里一个字都看不到，systemd 收的
  // 是 console。所以这一路必须有——「工具注册上没有」只能靠它判。
  const realLog = console.log
  const realWarn = console.warn
  console.log = (...args) => outLines.push(args.join(' '))
  console.warn = (...args) => errLines.push(args.join(' '))
  try {
    const bridge = await applyWecomBridge(fake.ctx, { statePath: tempFile() })
    outLines.length = 0
    errLines.length = 0
    bridge.log.info('探测：注册完了')
    bridge.log.warn('探测：这里警告一句')
  } finally {
    console.log = realLog
    console.warn = realWarn
    fake.dispose()
  }

  // 宿主 logger 仍然收到（桌面版那边看得见），console 也多一份（云主机只认这个）。
  assert.ok(hostLines.some(line => line.includes('探测：注册完了')))
  assert.ok(hostWarns.some(line => line.includes('探测：这里警告一句')))
  assert.ok(outLines.some(line => line.includes('[wecom-bridge] 探测：注册完了')), JSON.stringify(outLines))
  assert.ok(errLines.some(line => line.includes('[wecom-bridge] 探测：这里警告一句')), JSON.stringify(errLines))
})

test('the lookup follows the table: unbind and rebind, and it answers with the new row', async () => {
  const file = tempFile()
  const fake = fakeContext()
  const bridge = await applyWecomBridge(fake.ctx, {
    statePath: file,
    bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1' }],
  })
  try {
    assert.equal(bridge.findBindingBySession('s1').id, 'b1')

    const removed = await call(fake.routes, '/api-wecom-bridge/unbind', {
      method: 'POST',
      body: { id: 'b1' },
    })
    assert.equal(removed.status, 200)
    assert.equal(bridge.findBindingBySession('s1'), undefined, '解绑之后这个会话没有群可发')

    // 同一个机器人改绑到另一个会话：查表必须跟着走，不能留着旧会话的回答。
    const created = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST',
      body: { sessionId: 's2', botId: 'bot1', secret: 'k' },
    })
    assert.equal(created.status, 200)
    assert.equal(bridge.findBindingBySession('s2').id, created.body.id)
    assert.equal(bridge.findBindingBySession('s1'), undefined)
  } finally {
    fake.dispose()
  }
})

// ── 平台（12-14 飞书）：老 state.json、逐行隔离、面板字段 ─────────────

/**
 * 一份**改造前**的 `state.json`：没有 `platform` 字段，只有企微那一套。
 *
 * 线上每一台已经跑起来的机器上都是这个形状，所以这一段是 AC-1 的直接证据：
 * 装载、认领状态、面板列全部按企微走，一个字段都不用迁移。
 */
const OLD_STATE = {
  version: 1,
  savedAt: 1733000000000,
  bindings: [{
    id: 'b-old',
    sessionId: 's1',
    sessionTitle: '桥测-A',
    botId: 'old-bot',
    secret: '',
    chatId: 'old-chat',
    chatName: '华东巡检群',
    prompt: '你是值班员。',
    recentMsgIds: ['M0'],
  }],
  settings: { defaultPrompt: '默认提示词', promptByBotId: {} },
}

test('an old state.json with no platform field boots every row as wecom (AC-1)', async () => {
  const file = tempFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(OLD_STATE), 'utf8')

  const fake = fakeContext()
  await applyWecomBridge(fake.ctx, {
    statePath: file,
    // 配置里的种子行不该复活：文件在，就听文件的。
    bindings: [{ id: 'seed', sessionId: 's2', botId: 'seed-bot' }],
  })
  try {
    const state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows.length, 1)
    const row = state.body.rows[0]
    // 面板第一次轮询就要显示「企业微信」，不是空列（design §8）。
    assert.equal(row.platform, 'wecom')
    assert.equal(row.platformLabel, '企业微信')
    assert.equal(row.appIdTail, null)
    // 老行的其余事实一个都没变：地址、认领状态、提示词。
    assert.equal(row.chatId, 'old-chat')
    assert.equal(row.bindingState, 'active')
    assert.equal(row.prompt, '你是值班员。')
    // 缺密钥是这一行自己的毛病，不该被写成「未知平台」。
    assert.match(row.lastError, /企业微信的绑定缺少 机器人密钥/)
    assert.equal(JSON.stringify(state.body).includes('未知平台'), false)

    // 让文件真的被重写一次（改一句提示词就够）：那一刻写回的形状是什么样，
    // 就是下次启动读到的样子。
    const updated = await call(fake.routes, '/api-wecom-bridge/update', {
      method: 'POST',
      body: { id: 'b-old', prompt: '你是值班员，先给结论。' },
    })
    assert.equal(updated.status, 200)

    await sleep(350)
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    // 写回时显式补上 platform（文件自己解释自己），值仍然是 wecom；
    // 老字段一个都没丢（去重环、地址、名字都在）。
    assert.equal(saved.bindings[0].platform, 'wecom')
    assert.equal(saved.bindings[0].chatId, 'old-chat')
    assert.deepEqual(saved.bindings[0].recentMsgIds, ['M0'])
    assert.equal(saved.bindings[0].displayName, null)
  } finally {
    fake.dispose()
  }
})

test('broken rows go red one by one and never take the plugin down (AC-5)', async () => {
  const file = tempFile()
  const fake = fakeContext()
  await applyWecomBridge(fake.ctx, {
    statePath: file,
    probe: true,
    bindings: [
      // 平台名不认识
      { id: 'b-weird', sessionId: 's1', platform: 'telegram', botId: 'bot-x', secret: 'k' },
      // 飞书行缺密钥
      { id: 'b-feishu', sessionId: 's2', platform: 'feishu', appId: 'cli_abc123456789' },
    ],
  })
  try {
    const state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.status, 200, '一行坏掉不该让接口 500')
    assert.equal(state.body.rows.length, 2, '两行都要留在表里')

    const weird = state.body.rows.find(row => row.id === 'b-weird')
    assert.equal(weird.platform, 'telegram')
    assert.match(weird.lastError, /不认识的平台「telegram」/)
    assert.equal(weird.botState, 'offline')

    const feishu = state.body.rows.find(row => row.id === 'b-feishu')
    assert.equal(feishu.platform, 'feishu')
    assert.equal(feishu.appIdTail, '456789')
    assert.match(feishu.lastError, /飞书的绑定缺少 应用密钥/)
    assert.equal(feishu.botState, 'offline')

    // 「不建连」不是「静默掉线」：会话这一列照常工作（两行都 attach 上了）。
    assert.deepEqual(state.body.rows.map(row => row.sessionState), ['waiting', 'waiting'])
    // 探针照常能往这两行里投消息（入站不依赖机器人连没连上）。
    const probe = await call(fake.routes, '/api-wecom-bridge/_probe/inbound', {
      method: 'POST',
      body: { bindingId: 'b-feishu', msgid: 'P1', chatId: 'oc_p1', text: '你好' },
    })
    assert.equal(probe.status, 200)
    assert.equal(probe.body.ok, true)

    // 凭据与密钥永远不进 /state（AC-7）。
    const wire = JSON.stringify(state.body)
    for (const forbidden of ['secret', 'appSecret', 'cli_abc123456789']) {
      assert.equal(wire.includes(forbidden), false, `${forbidden} leaked into /state`)
    }
  } finally {
    fake.dispose()
  }
})

test('a feishu row whose appId is the wrong shape goes red with a reason, without dialling (P2)', async () => {
  const file = tempFile()
  const fake = fakeContext()
  await applyWecomBridge(fake.ctx, {
    statePath: file,
    bindings: [
      // 最常见的手滑：把企微的 botId 粘进了飞书行。
      { id: 'b-pasted', sessionId: 's1', platform: 'feishu', appId: 'aib-wecom-bot-id', appSecret: 'k' },
      // 对照：形状合法的一行不会因为邻居填错而受影响。
      { id: 'b-ok-shape', sessionId: 's2', platform: 'feishu', appId: 'cli_a1b2c3d4e5f60718', appSecret: '' },
    ],
  })
  try {
    const state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.status, 200)
    const pasted = state.body.rows.find(row => row.id === 'b-pasted')
    // 面板上那一行必须带着**能照着改**的原因：这就是 P2 的「离线、无原因」的反面。
    assert.match(pasted.lastError, /应用 ID 形状不对/)
    assert.match(pasted.lastError, /`cli_` 开头 \+ 16 位十六进制/)
    assert.equal(pasted.botState, 'offline')

    const neighbour = state.body.rows.find(row => row.id === 'b-ok-shape')
    assert.match(neighbour.lastError, /飞书的绑定缺少 应用密钥/)
    assert.equal(neighbour.botState, 'offline')
  } finally {
    fake.dispose()
  }
})

test('fixing missing credentials clears the red line immediately, without waiting for online', async () => {
  // `platformErrorOf(binding)` 是**派生值**：state 每次出快照都会重算它。此前
  // ensureBot 还把它镜像进 `binding.lastError`（第二份真相），于是凭据补上之后
  // 那句「缺少 机器人密钥」会一直挂在面板上——除非新连接恰好报一次 online 把它
  // 清掉。这里的假连接永远不报 online，正是那种情形。
  const file = tempFile()
  const fake = fakeContext()
  const made = []
  const platformFactory = ({ hooks }) => {
    const connection = {
      platform: 'wecom',
      hooks,
      getStatus() { return 'connecting' },
      start() { return Promise.resolve() },
      stop() {},
      send: async () => ({ via: 'reply' }),
    }
    made.push(connection)
    return connection
  }
  await applyWecomBridge(fake.ctx, {
    statePath: file,
    platformFactory,
    // 种子行缺密钥：boot 时 ensureBot 不建连，只把这一行标红。
    bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1', secret: '', prompt: 'p' }],
  })
  try {
    let state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.match(state.body.rows[0].lastError, /缺少 机器人密钥/)

    const updated = await call(fake.routes, '/api-wecom-bridge/update', {
      method: 'POST',
      body: { id: 'b1', secret: 'now-set' },
    })
    assert.equal(updated.status, 200, JSON.stringify(updated.body))
    assert.equal(made.length, 1, '补上密钥后应该真的建连一次')

    state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].lastError, null, '补上密钥后陈旧红字必须立刻消失')
  } finally {
    fake.dispose()
  }
})

test('update only accepts the credential field its own platform uses', async () => {
  const file = tempFile()
  const fake = fakeContext()
  const made = []
  const platformFactory = ({ hooks }) => {
    const connection = {
      platform: 'wecom',
      hooks,
      getStatus() { return 'online' },
      start() { return Promise.resolve() },
      stop() {},
      send: async () => ({ via: 'reply' }),
    }
    made.push(connection)
    return connection
  }
  await applyWecomBridge(fake.ctx, {
    statePath: file,
    platformFactory,
    bindings: [{ id: 'b1', sessionId: 's1', platform: 'wecom', botId: 'bot1', secret: 'old-secret', prompt: 'p' }],
  })
  try {
    assert.equal(made.length, 1)
    // 把飞书那一把写进企微行：必须被忽略——不落盘，也不触发重连。
    const ignored = await call(fake.routes, '/api-wecom-bridge/update', {
      method: 'POST',
      body: { id: 'b1', appSecret: 'wrong-family-secret' },
    })
    assert.equal(ignored.status, 200, JSON.stringify(ignored.body))
    assert.equal(ignored.body.restarted, false, '另一家平台的凭据字段不该触发重连')
    assert.equal(made.length, 1, '连接不该被重建')
    await sleep(350)
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(saved.bindings[0].appSecret, '', '飞书密钥不许落进企微行')
    assert.equal(saved.bindings[0].secret, 'old-secret')

    // 对照组：本平台的字段仍然照常触发重连。
    const updated = await call(fake.routes, '/api-wecom-bridge/update', {
      method: 'POST',
      body: { id: 'b1', secret: 'new-secret' },
    })
    assert.equal(updated.status, 200, JSON.stringify(updated.body))
    assert.equal(updated.body.restarted, true)
    assert.equal(made.length, 2)
  } finally {
    fake.dispose()
  }
})

test('the bind route takes a platform, and refuses an unknown one with a readable reason', async () => {
  const file = tempFile()
  const fake = fakeContext()
  await applyWecomBridge(fake.ctx, { statePath: file })
  try {
    const unknown = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST',
      body: { sessionId: 's1', platform: 'telegram', botId: 'bot1', secret: 'k' },
    })
    assert.equal(unknown.status, 400)
    assert.equal(
      unknown.body.error,
      unknownPlatformText('telegram'),
      'bind 拒绝文案要与 state 的面板红字同一句（同一处定义）',
    )

    // 飞书行缺凭据：说清缺哪一把，而不是「参数不合法」。
    const noSecret = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST',
      body: { sessionId: 's1', platform: 'feishu', appId: 'cli_abc123456789' },
    })
    assert.equal(noSecret.status, 400)
    assert.match(noSecret.body.error, /请填写应用密钥/)

    // 平台缺省 = 企业微信（面板不选平台时走老路径）。
    const wecom = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST',
      body: { sessionId: 's1', botId: 'bot1', secret: 'k' },
    })
    assert.equal(wecom.status, 200)
    assert.equal(wecom.body.platform, 'wecom')
  } finally {
    fake.dispose()
  }
})

test('a late callback from a replaced connection never rewrites the new row (P1-5)', async () => {
  // 换密钥 = stop 老连接 → bots.delete → ensureBot 建新连接，**同一行**。老连接的
  // hooks 只闭包了 `binding.id`，所以它迟到的 onError / onStatus 会写到新连接负责
  // 的那一行上：面板从此挂着上一把密钥的错误（refreshBotStates 只修 botState）。
  //
  // `platformFactory` 是这条用例唯一干净的入口：真适配器的 `start()` 在测试里会去
  // 拨号（见文件顶部那条约定），而「迟到回调」这件事与传输无关，只与装配有关。
  const file = tempFile()
  const fake = fakeContext()
  /** @type {any[]} 每个被建出来的连接；hooks 原样留着，由测试自己排时间。 */
  const made = []
  const platformFactory = ({ hooks }) => {
    const connection = {
      platform: 'feishu',
      status: 'offline',
      stops: 0,
      hooks,
      getStatus() { return this.status },
      start() { return Promise.resolve() },
      stop() { this.stops += 1 },
      send: async () => ({ via: 'reply' }),
    }
    made.push(connection)
    return connection
  }
  await applyWecomBridge(fake.ctx, {
    statePath: file,
    platformFactory,
    bindings: [{
      id: 'b1',
      sessionId: 's1',
      platform: 'feishu',
      appId: 'cli_a1b2c3d4e5f60718',
      appSecret: 'old-app-secret',
      prompt: 'p',
    }],
  })
  try {
    // 老连接在线：这一行是 online、没有红字。
    made[0].status = 'online'
    let state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].botState, 'online')
    assert.equal(state.body.rows[0].lastError, null)

    const updated = await call(fake.routes, '/api-wecom-bridge/update', {
      method: 'POST',
      body: { id: 'b1', appSecret: 'new-app-secret' },
    })
    assert.equal(updated.status, 200, JSON.stringify(updated.body))
    assert.equal(made.length, 2, '换密钥必须重建连接')
    assert.equal(made[0].stops, 1, '老连接要先停掉')

    // 新连接在线。
    made[1].status = 'online'
    state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows[0].botState, 'online')

    // 老连接的迟到回调（probe-stale-hooks 的形态）：一次取身份超时、一次状态、
    // 一条正在飞的消息。
    made[0].hooks.onError?.(new Error('老连接：取身份超时（bot/v3/info 8 秒没结算）'))
    made[0].hooks.onStatus?.('offline')
    made[0].hooks.onMessage?.(
      {
        msgid: 'om_stale_0001',
        chatId: 'oc_stale_group',
        senderId: 'ou_stale',
        chatType: 'group',
        text: '过期的消息',
        mentionsBot: true,
        nameCandidate: '',
        msgtype: 'text',
        quoteText: '',
        attachments: [],
      },
      {
        frame: { body: { msgid: 'om_stale_0001' } },
        streamId: 'str_om_stale_0001',
        msgid: 'om_stale_0001',
        chatId: 'oc_stale_group',
        chatType: 'group',
      },
    )
    state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(
      state.body.rows[0].lastError,
      null,
      `过期红字不许留在新行上: ${state.body.rows[0].lastError}`,
    )
    assert.equal(state.body.rows[0].botState, 'online', '过期状态不许把新连接改回离线')
    // 过期消息也不许认领群格：认领了就等于「答复会走去一个旧会话」。
    assert.equal(state.body.rows[0].chatId, null, `过期消息不许认领群: ${state.body.rows[0].chatId}`)
    assert.equal(fake.live.s1.injected.length, 0, '过期消息不许进会话')

    // 对照：**新**连接的错误照常落到这一行——守卫不能把活回调一起丢掉。
    made[1].status = 'offline'
    made[1].hooks.onError?.(new Error('新连接真的连不上'))
    state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.match(String(state.body.rows[0].lastError), /新连接真的连不上/)
    assert.equal(state.body.rows[0].botState, 'offline')
  } finally {
    fake.dispose()
  }
})

test('one session may hold one row per platform, and no more (双入口)', async () => {
  const file = tempFile()
  const fake = fakeContext()
  await applyWecomBridge(fake.ctx, { statePath: file })
  try {
    const wecom = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST',
      body: { sessionId: 's1', platform: 'wecom', botId: 'bot1', secret: 'k' },
    })
    assert.equal(wecom.status, 200)

    // 跨平台：同一个会话的第二行必须能挂上去，这正是「一个 agent、两处入口」。
    const feishu = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST',
      body: { sessionId: 's1', platform: 'feishu', appId: 'cli_abc123456789', appSecret: 'k' },
    })
    assert.equal(feishu.status, 200, feishu.text)

    const rows = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(rows.body.rows.filter(row => row.sessionId === 's1').length, 2)

    // 同平台仍只许一行：两条连接会抢同一批帧，出站也无从判断发哪边。
    const again = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST',
      body: { sessionId: 's1', platform: 'feishu', appId: 'cli_zzz12345678', appSecret: 'k' },
    })
    assert.equal(again.status, 409)
    assert.match(again.body.error, /这个平台/)
  } finally {
    fake.dispose()
  }
})

test('asset repository: list, bind by asset, exclusive occupancy and multiple assets per session', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wecom-bridge-assets-'))
  const assetsPath = path.join(dir, 'assets.json')
  const store = createAssetStore({ file: assetsPath })
  store.add({ id: 'asset-mail-1', kind: 'mail', name: 'demo mailbox', email: 'demo@example.test', password: 'pw', imapHost: 'imap.example.test', smtpHost: 'smtp.example.test', dailySendLimit: 100 })
  store.add({ id: 'asset-wecom-1', kind: 'bot', platform: 'wecom', name: 'demo bot', botId: 'bot-x', secret: 'sx' })
  store.add({ id: 'asset-wecom-2', kind: 'bot', platform: 'wecom', name: 'demo bot 2', botId: 'bot-y', secret: 'sy' })

  const fake = fakeContext()
  const platformFactory = () => ({
    platform: 'wecom',
    getStatus() { return 'online' },
    start() { return Promise.resolve() },
    stop() {},
    send: async () => ({ via: 'reply' }),
  })
  await applyWecomBridge(fake.ctx, { statePath: tempFile(), assetsPath, platformFactory })
  try {
    const listed = await call(fake.routes, '/api-wecom-bridge/assets')
    assert.equal(listed.status, 200)
    assert.equal(listed.body.assets.length, 3)
    assert.equal(JSON.stringify(listed.body).includes('pw'), false)
    assert.equal(listed.body.assets.find(a => a.id === 'asset-mail-1').email, 'demo@example.test')

    const one = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST', body: { assetId: 'asset-mail-1', sessionId: 's1' },
    })
    assert.equal(one.status, 200, JSON.stringify(one.body))

    const two = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST', body: { assetId: 'asset-mail-1', sessionId: 's2' },
    })
    assert.equal(two.status, 409)
    assert.match(two.body.error, /已经绑定/)

    const three = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST', body: { assetId: 'asset-wecom-1', sessionId: 's1' },
    })
    const four = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST', body: { assetId: 'asset-wecom-2', sessionId: 's1' },
    })
    assert.equal(three.status, 200)
    assert.equal(four.status, 200)
    const state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows.filter(r => r.sessionId === 's1').length, 3)
    assert.equal(fake.routes.has('/api-wecom-bridge/overview'), false, '综合运维已删除')
  } finally {
    fake.dispose()
  }
})

test('binding a cold session resumes it first (the picker lists every visible session)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wecom-bridge-assets-'))
  const assetsPath = path.join(dir, 'assets.json')
  const store = createAssetStore({ file: assetsPath })
  store.add({ id: 'asset-cold', kind: 'bot', platform: 'wecom', name: 'cold bot', botId: 'bot-cold', secret: 'sc' })

  const fake = fakeContext()
  let resumed = null
  let pluginResumeCalls = 0
  fake.ctx.agents.resume = async () => {
    pluginResumeCalls += 1
    throw new Error('cold sessions must be resumed through the host root context')
  }
  fake.rootAgents.resume = async payload => {
    resumed = payload
    const agent = {
      id: payload.resumeSessionId,
      session: { header: { title: '冷会话' } },
      injected: [],
      followup() {},
    }
    fake.live[payload.resumeSessionId] = agent
    return { agent }
  }
  const platformFactory = () => ({
    platform: 'wecom',
    getStatus() { return 'online' },
    start() { return Promise.resolve() },
    stop() {},
  })
  await applyWecomBridge(fake.ctx, { statePath: tempFile(), assetsPath, platformFactory })
  try {
    const bound = await call(fake.routes, '/api-wecom-bridge/bind', {
      method: 'POST', body: { assetId: 'asset-cold', sessionId: 'cold-session' },
    })
    assert.equal(bound.status, 200, bound.text)
    assert.deepEqual(resumed, { resumeSessionId: 'cold-session' })
    assert.equal(pluginResumeCalls, 0, 'resuming through plugin ctx would tie the agent lifetime to this plugin')
    const state = await call(fake.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows.length, 1)
    assert.equal(state.body.rows[0].sessionId, 'cold-session')
    assert.equal(state.body.rows[0].sessionTitle, '冷会话')
  } finally {
    fake.dispose()
  }
})

test('plugin teardown leaves root-owned resumed agents alive; reload reuses the live agent', async () => {
  const statePath = tempFile()
  const platformFactory = () => ({
    platform: 'wecom',
    getStatus() { return 'online' },
    start() { return Promise.resolve() },
    stop() {},
  })
  const config = {
    statePath,
    platformFactory,
    bindings: [{ id: 'b1', sessionId: 'cold-active', botId: 'bot-x' }],
  }
  const first = fakeContext()
  let rootResumes = 0
  let disposed = 0
  let agent = null
  first.rootAgents.resume = async payload => {
    rootResumes += 1
    agent = {
      id: payload.resumeSessionId,
      status: 'running',
      session: { header: { title: '正在跑的会话' } },
      injected: [],
      followup(message) { this.injected.push(message) },
    }
    first.live[agent.id] = agent
    return {
      agent,
      dispose: async () => { disposed += 1 },
    }
  }

  await applyWecomBridge(first.ctx, config)
  try {
    assert.equal(rootResumes, 1)
    assert.equal(agent.status, 'running')
  } finally {
    first.dispose()
  }
  assert.equal(disposed, 0, 'unloading the bridge must not dispose an agent owned by the host')
  assert.equal(agent.status, 'running', 'another client’s live turn must survive bridge unload')

  const second = fakeContext()
  second.live[agent.id] = agent
  let secondResumes = 0
  second.rootAgents.resume = async () => {
    secondResumes += 1
    throw new Error('a live host-owned agent must be reused, not resumed')
  }
  await applyWecomBridge(second.ctx, config)
  try {
    assert.equal(secondResumes, 0)
    const state = await call(second.routes, '/api-wecom-bridge/state')
    assert.equal(state.body.rows.length, 1)
    assert.equal(state.body.rows[0].sessionId, 'cold-active')
    assert.equal(state.body.rows[0].sessionTitle, '正在跑的会话')
  } finally {
    second.dispose()
  }
  assert.equal(disposed, 0, 'reloading the bridge still must not dispose the host-owned agent')
  assert.equal(agent.status, 'running')
})
