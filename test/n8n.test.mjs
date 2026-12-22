/**
 * n8n 网口的门禁：`/n8n/mail` 把一封邮件投进绑定的会话并等这一轮说完，
 * `/n8n/push` 另走一条主动推送。
 *
 * 这两条口是**从外面能打到的**，所以每个拒绝路径都要有断言：没有 token、
 * token 不对、没有绑定、机器人没起来、上一封还没判完、超时。全部用假 ctx /
 * 假 agent / 假 res，没有 host、没有 socket、没有真实 HTTP。
 */
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

import { createN8nPort } from '../lib/host/n8n.js'
import { SOURCE_KIND } from '../lib/host/message.js'

const SESSION = '11111111-2222-4333-8444-555555555555'
const BOT = 'aib-test-bot'
const BINDING = 'bind-n8n'
const TOKEN = 'n8n-token-value'

const MAIL = '/api-wecom-bridge/n8n/mail'
const PUSH = '/api-wecom-bridge/n8n/push'

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

/** 一个只做本测试需要的那几件事的假 host Context。 */
function fakeCtx() {
  /** @type {Map<string, Set<Function>>} */
  const events = new Map()
  /** @type {Map<string, Function>} */
  const routes = new Map()
  /** @type {Map<string, any>} */
  const routeSpecs = new Map()
  return {
    effects: [],
    effect(fn, label) {
      const dispose = fn()
      this.effects.push({ label, dispose })
      return dispose
    },
    on(name, fn) {
      if (!events.has(name)) events.set(name, new Set())
      events.get(name).add(fn)
      return () => { events.get(name)?.delete(fn) }
    },
    webServer: {
      register(spec) {
        const { path, handler } = spec
        routes.set(path, handler)
        routeSpecs.set(path, spec)
        return () => { routes.delete(path) }
      },
    },
    emit(name, payload) {
      for (const fn of [...(events.get(name) ?? [])]) fn(payload)
    },
    route(path) {
      const handler = routes.get(path)
      assert.ok(handler !== undefined, `route ${path} is not registered`)
      return handler
    },
    routes,
    routeSpecs,
  }
}

/** 假 agent：记录 `followup()`，其余交给测试手动发事件。 */
function fakeAgent() {
  return {
    id: SESSION,
    injected: [],
    followup(message) {
      this.injected.push(message)
    },
  }
}

function fakeBot() {
  return {
    sent: [],
    /** 下一次 `sendMessage` 的回执；`null` 表示用企微成功时的空 body。 */
    ack: null,
    async sendMessage(chatId, payload) {
      this.sent.push({ chatId, payload })
      if (this.ack !== null) return this.ack
      return { body: {} }
    },
  }
}

/** `res.end()` 被调用时结算，测试就不用真的开端口。 */
function fakeRes() {
  let settle
  const done = new Promise(resolve => { settle = resolve })
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value },
    end(text) {
      this.body = typeof text === 'string' ? text : ''
      settle(this)
    },
    done,
  }
  return res
}

/** 一个最小的 `IncomingMessage`：只喂 body 和方法。 */
function fakeReq({ body, method = 'POST', headers = {} } = {}) {
  const text = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body))
  const req = Readable.from(text === '' ? [] : [Buffer.from(text, 'utf8')])
  req.method = method
  req.headers = { 'content-type': 'application/json', ...headers }
  return req
}

/**
 * @param {{ token?: string, binding?: any, agent?: any, bot?: any }} [options]
 */
function makeRig(options = {}) {
  const ctx = fakeCtx()
  const agent = options.agent === undefined ? fakeAgent() : options.agent
  const bot = options.bot === undefined ? fakeBot() : options.bot
  const binding = options.binding === undefined
    ? { id: BINDING, sessionId: SESSION, chatId: 'CHAT-ALPHA' }
    : options.binding
  const token = options.token === undefined ? TOKEN : options.token
  const port = createN8nPort({
    ctx,
    log: { info() {}, warn() {} },
    resolveAgent: async () => agent,
    getBot: () => bot,
    bindingFor: () => binding,
    readToken: () => token,
  })
  const dispose = port.mount()
  return { ctx, agent, bot, port, dispose }
}

/**
 * 打一次口：返回 `{status, json}`。
 * @param {Function} handler
 * @param {{ body?: any, method?: string, headers?: Record<string, string> }} [request]
 */
async function call(handler, request = {}) {
  const res = fakeRes()
  handler(fakeReq(request), res)
  await res.done
  return { status: res.statusCode, json: JSON.parse(res.body) }
}

const AUTH = { authorization: `Bearer ${TOKEN}` }

test('both n8n routes opt out of host credential auth (they carry their own token guard)', () => {
  const rig = makeRig()
  for (const routePath of [MAIL, PUSH]) {
    const spec = rig.ctx.routeSpecs.get(routePath)
    assert.ok(spec, `${routePath} is not registered`)
    assert.equal(spec.auth, 'anonymous', `${routePath} must declare auth:anonymous on DSH 0.3`)
  }
})

/**
 * 推到「邮件已注入、还等模型说完」这一步，返回那一轮在飞的消息。
 * @param {ReturnType<typeof makeRig>} rig
 */
async function startMail(rig, body = { messages: [{ role: 'user', content: '一封邮件' }] }) {
  const res = fakeRes()
  rig.ctx.route(MAIL)(fakeReq({ body, headers: AUTH }), res)
  await tick()
  assert.equal(rig.agent.injected.length, 1, 'the mail must be injected before we can claim it')
  return { res, message: rig.agent.injected[0] }
}

/**
 * 让这一轮说完：认领 → 两个 text-delta → turn-stopping。
 * @param {ReturnType<typeof makeRig>} rig
 * @param {any} message
 * @param {string[]} deltas
 */
function completeTurn(rig, message, deltas) {
  const turn = 7
  rig.ctx.emit('agent/inbox/claimed', { agent: rig.agent, message, turn })
  rig.ctx.emit('agent/assistant-stream', {
    agent: rig.agent,
    frame: { type: 'start', attemptId: 'a1', revision: 1, turn, step: 1 },
  })
  for (const text of deltas) {
    rig.ctx.emit('agent/assistant-stream', {
      agent: rig.agent,
      frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text } },
    })
  }
  rig.ctx.emit('agent/turn-stopping', { agent: rig.agent, turn })
}

test('a mail is injected as an n8n message on the bound session', async () => {
  const rig = makeRig()
  const { message } = await startMail(rig)

  assert.equal(message.source.kind, SOURCE_KIND)
  assert.equal(message.source.bindingId, BINDING)
  assert.equal(message.source.chatId, 'n8n')
  assert.match(message.source.msgid, /^n8n-[0-9a-f-]{36}$/)
  assert.equal(message.role, 'user')
})

test('the reply text becomes the http body, both raw and openai-shaped', async () => {
  const rig = makeRig()
  const { res, message } = await startMail(rig)
  completeTurn(rig, message, ['{"type":', '"candidate"}'])
  const answer = JSON.parse((await res.done).body)

  assert.equal(res.statusCode, 200)
  assert.equal(answer.ok, true)
  assert.equal(answer.content, '{"type":"candidate"}')
  assert.deepEqual(answer.choices, [
    { index: 0, message: { role: 'assistant', content: '{"type":"candidate"}' }, finish_reason: 'stop' },
  ])
})

test('the triage rules travel with every mail instead of being assumed known', async () => {
  const rig = makeRig()
  const { message } = await startMail(rig, {
    messages: [
      { role: 'system', content: '你是邮件分诊助手。' },
      { role: 'user', content: '主题：磁盘告警' },
    ],
  })
  const text = message.content[0].text

  assert.ok(text.includes('【分诊规则】'), 'the system prompt must be in the injected text')
  assert.ok(text.includes('你是邮件分诊助手。'))
  assert.ok(text.includes('【新到的一封邮件】'))
  assert.ok(text.includes('主题：磁盘告警'))
  assert.ok(text.trimEnd().endsWith('请只输出 JSON。'))
})

test('only the last user message is used and content parts are flattened', async () => {
  const rig = makeRig()
  const { message } = await startMail(rig, {
    messages: [
      { role: 'user', content: '旧邮件' },
      { role: 'user', content: [{ type: 'text', text: '第一行' }, { type: 'text', text: '第二行' }] },
    ],
  })
  const text = message.content[0].text
  assert.ok(text.includes('第一行\n第二行'))
  assert.equal(text.includes('旧邮件'), false)
})

test('an explicit text field wins over the messages array', async () => {
  const rig = makeRig()
  const { message } = await startMail(rig, { text: '直接给一句话', messages: [{ role: 'user', content: '被忽略' }] })
  assert.equal(message.content[0].text, '直接给一句话')
})

test('a missing or wrong token is refused before anything is injected', async () => {
  const rig = makeRig()
  const noHeader = await call(rig.ctx.route(MAIL), { body: { text: 'x' } })
  assert.equal(noHeader.status, 403)
  assert.equal(noHeader.json.ok, false)
  assert.equal(rig.agent.injected.length, 0)

  const wrong = await call(rig.ctx.route(MAIL), { body: { text: 'x' }, headers: { authorization: 'Bearer nope' } })
  assert.equal(wrong.status, 403)
  assert.equal(rig.agent.injected.length, 0)
})

test('the ask token header is accepted as well as a bearer token', async () => {
  const rig = makeRig()
  const res = fakeRes()
  rig.ctx.route(MAIL)(fakeReq({ body: { text: 'x' }, headers: { 'x-ask-token': TOKEN } }), res)
  await tick()
  assert.equal(rig.agent.injected.length, 1)
  completeTurn(rig, rig.agent.injected[0], ['ok'])
  await res.done
  assert.equal(res.statusCode, 200)
})

test('a server without a token refuses every call instead of running open', async () => {
  const rig = makeRig({ token: '' })
  const answer = await call(rig.ctx.route(MAIL), { body: { text: 'x' }, headers: AUTH })
  assert.equal(answer.status, 403)
  assert.match(answer.json.error, /token/)
})

test('no binding is a 503, not an exception', async () => {
  const rig = makeRig({ binding: null })
  const answer = await call(rig.ctx.route(MAIL), { body: { text: 'x' }, headers: AUTH })
  assert.equal(answer.status, 503)
})

test('an empty mail is a 400 and never reaches the session', async () => {
  const rig = makeRig()
  const answer = await call(rig.ctx.route(MAIL), { body: { messages: [] }, headers: AUTH })
  assert.equal(answer.status, 400)
  assert.equal(rig.agent.injected.length, 0)
})

test('a second mail while one is in flight is a 429, and the first one still answers', async () => {
  const rig = makeRig()
  const first = await startMail(rig)
  const second = await call(rig.ctx.route(MAIL), { body: { text: '第二封' }, headers: AUTH })

  assert.equal(second.status, 429)
  assert.equal(rig.agent.injected.length, 1, 'the queued mail must not be injected twice')

  completeTurn(rig, first.message, ['第一封的答案'])
  const answer = JSON.parse((await first.res.done).body)
  assert.equal(answer.content, '第一封的答案')
})

test('the last attempt with text wins, same as the wecom reply path', async () => {
  const rig = makeRig()
  const { res, message } = await startMail(rig)
  const turn = 7
  rig.ctx.emit('agent/inbox/claimed', { agent: rig.agent, message, turn })
  for (const [attemptId, text] of [['a1', ''], ['a2', '第二次'], ['a3', '第三次']]) {
    rig.ctx.emit('agent/assistant-stream', {
      agent: rig.agent,
      frame: { type: 'start', attemptId, revision: 1, turn, step: 1 },
    })
    if (text !== '') {
      rig.ctx.emit('agent/assistant-stream', {
        agent: rig.agent,
        frame: { type: 'chunk', attemptId, revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text } },
      })
    }
  }
  rig.ctx.emit('agent/turn-stopping', { agent: rig.agent, turn })

  assert.equal(JSON.parse((await res.done).body).content, '第三次')
})

test('an idle status still answers when turn-stopping never arrives', async () => {
  const rig = makeRig()
  const { res, message } = await startMail(rig)
  const turn = 7
  rig.ctx.emit('agent/inbox/claimed', { agent: rig.agent, message, turn })
  rig.ctx.emit('agent/assistant-stream', {
    agent: rig.agent,
    frame: { type: 'start', attemptId: 'a1', revision: 1, turn, step: 1 },
  })
  rig.ctx.emit('agent/assistant-stream', {
    agent: rig.agent,
    frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: '兜底答案' } },
  })
  rig.ctx.emit('agent/status', { agent: rig.agent, status: 'idle' })

  assert.equal(JSON.parse((await res.done).body).content, '兜底答案')
})

test('a turn that belongs to someone else does not answer our mail', async () => {
  const rig = makeRig()
  const { res, message } = await startMail(rig)
  rig.ctx.emit('agent/inbox/claimed', { agent: rig.agent, message, turn: 7 })
  // Another turn's deltas must be ignored: turn 8 is not ours.
  rig.ctx.emit('agent/assistant-stream', {
    agent: rig.agent,
    frame: { type: 'start', attemptId: 'x', revision: 1, turn: 8, step: 1 },
  })
  rig.ctx.emit('agent/assistant-stream', {
    agent: rig.agent,
    frame: { type: 'chunk', attemptId: 'x', revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: '别人的' } },
  })
  rig.ctx.emit('agent/turn-stopping', { agent: rig.agent, turn: 8 })
  assert.equal(rig.port.busy(), true, 'our mail must still be in flight')

  rig.ctx.emit('agent/turn-stopping', { agent: rig.agent, turn: 7 })
  assert.equal(JSON.parse((await res.done).body).content, '')
})

test('an agent error comes back as a failure with a status', async () => {
  const rig = makeRig()
  const { res, message } = await startMail(rig)
  rig.ctx.emit('agent/inbox/claimed', { agent: rig.agent, message, turn: 7 })
  rig.ctx.emit('agent/error', { agent: rig.agent, turn: 7, error: new Error('模型炸了') })

  const answer = JSON.parse((await res.done).body)
  assert.equal(res.statusCode, 500)
  assert.equal(answer.ok, false)
  assert.match(answer.error, /模型炸了/)
})

test('a timeout is a 504 and releases the port for the next mail', async () => {
  const rig = makeRig()
  // 网口的超时定时器是 `unref()` 的（不替宿主保命），所以这里要自己留一个
  // 引用中的定时器，否则跑到 20ms 之前事件循环就空了。
  const keepAlive = setTimeout(() => {}, 200)
  try {
    await assert.rejects(
      () => rig.port.ask({ id: BINDING, sessionId: SESSION }, '没人接', 20),
      error => error.status === 504,
    )
  } finally {
    clearTimeout(keepAlive)
  }
  assert.equal(rig.port.busy(), false)
})

test('an unusable session is a 503 instead of hanging until the timeout', async () => {
  const rig = makeRig({ agent: null })
  const answer = await call(rig.ctx.route(MAIL), { body: { text: 'x' }, headers: AUTH })
  assert.equal(answer.status, 503)
})

test('unmounting fails the in-flight mail instead of leaving it hanging', async () => {
  const rig = makeRig()
  const pending = rig.port.ask({ id: BINDING, sessionId: SESSION }, '在飞')
  pending.catch(() => {})
  // `ask()` 先 await 解析会话，`current` 要到下一个微任务才立起来。
  await tick()
  assert.equal(rig.port.busy(), true)
  rig.dispose()
  await assert.rejects(() => pending, /卸载/)
  assert.equal(rig.port.busy(), false)
})

test('get/head is refused with 405 so a browser cannot trigger a push', async () => {
  const rig = makeRig()
  const answer = await call(rig.ctx.route(PUSH), { method: 'GET', headers: AUTH })
  assert.equal(answer.status, 405)
  assert.equal(rig.bot.sent.length, 0)
})

test('push sends markdown to the bound chat', async () => {
  const rig = makeRig()
  const answer = await call(rig.ctx.route(PUSH), { body: { markdown: '## 判定\n- 通过' }, headers: AUTH })

  assert.equal(answer.status, 200)
  assert.equal(answer.json.ok, true)
  assert.deepEqual(rig.bot.sent, [
    { chatId: 'CHAT-ALPHA', payload: { msgtype: 'markdown', markdown: { content: '## 判定\n- 通过' } } },
  ])
})

test('push can target an explicit chatId', async () => {
  const rig = makeRig()
  await call(rig.ctx.route(PUSH), { body: { markdown: 'hi', chatId: 'CHAT-BETA' }, headers: AUTH })
  assert.equal(rig.bot.sent[0].chatId, 'CHAT-BETA')
})

// ── 12-05：两格地址下的推送目标 ───────────────────────────────────
//
// `/push` 是**生产在跑的路径**（例如 `n8n push` 到私聊的邮件分诊）：
// 老单聊行的 `chatId` 迁移后变成 `null`，目标全靠 `senderId` 兜住。这里三条用例
// 就是那条链的回退顺序，改错就是静默失联（design R3）。

test('push still reaches the person when only the private cell is claimed', async () => {
  const rig = makeRig({ binding: { id: BINDING, sessionId: SESSION, chatId: null, senderId: 'demo-user' } })
  const answer = await call(rig.ctx.route(PUSH), { body: { markdown: '## 判定\n- 通过' }, headers: AUTH })

  assert.equal(answer.status, 200)
  assert.equal(answer.json.ok, true)
  assert.equal(rig.bot.sent.length, 1)
  assert.equal(rig.bot.sent[0].chatId, 'demo-user', '私聊格是迁移后唯一还活着的地址')
})

test('push prefers the person when both cells are claimed', async () => {
  const rig = makeRig({ binding: { id: BINDING, sessionId: SESSION, chatId: 'CHAT-GROUP', senderId: 'demo-user' } })
  await call(rig.ctx.route(PUSH), { body: { markdown: 'hi' }, headers: AUTH })
  // 私聊优先（2026-12-05 复核 F3）：群是公开场合，邮件分诊结论、agent 生成的文件
  // 一旦推进群就收不回来。纯群绑定仍然推群——那时没有私聊格，谁也没变。
  assert.equal(rig.bot.sent[0].chatId, 'demo-user')
})

test('an explicit body.chatId outranks both cells', async () => {
  const rig = makeRig({ binding: { id: BINDING, sessionId: SESSION, chatId: 'CHAT-GROUP', senderId: 'demo-user' } })
  await call(rig.ctx.route(PUSH), { body: { markdown: 'hi', chatId: 'CHAT-BETA' }, headers: AUTH })
  assert.equal(rig.bot.sent[0].chatId, 'CHAT-BETA')
})

test('push refuses an empty markdown', async () => {
  const rig = makeRig()
  const answer = await call(rig.ctx.route(PUSH), { body: { markdown: '   ' }, headers: AUTH })
  assert.equal(answer.status, 400)
  assert.equal(rig.bot.sent.length, 0)
})

test('push refuses a binding that has not learned a chat yet', async () => {
  const rig = makeRig({ binding: { id: BINDING, sessionId: SESSION, chatId: null } })
  const answer = await call(rig.ctx.route(PUSH), { body: { markdown: 'hi' }, headers: AUTH })
  assert.equal(answer.status, 409)
  assert.match(answer.json.error, /单聊/)
})

test('push is a 503 while the bot socket is down', async () => {
  const rig = makeRig({ bot: null })
  const answer = await call(rig.ctx.route(PUSH), { body: { markdown: 'hi' }, headers: AUTH })
  assert.equal(answer.status, 503)
})

test('a wecom error receipt is a 502, not a silent success', async () => {
  const rig = makeRig()
  rig.bot.ack = { body: { errcode: 40001, errmsg: 'invalid chatid' } }
  const answer = await call(rig.ctx.route(PUSH), { body: { markdown: 'hi' }, headers: AUTH })
  assert.equal(answer.status, 502)
  assert.equal(answer.json.errcode, 40001)
  assert.equal(answer.json.ok, false)
})

test('an empty receipt body counts as success (wecom aibot answers 200 with no body)', async () => {
  const rig = makeRig()
  const answer = await call(rig.ctx.route(PUSH), { body: { markdown: 'hi' }, headers: AUTH })
  assert.equal(answer.status, 200)
  assert.equal(answer.json.errcode, null)
})

test('push checks the token too', async () => {
  const rig = makeRig()
  const answer = await call(rig.ctx.route(PUSH), { body: { markdown: 'hi' } })
  assert.equal(answer.status, 403)
  assert.equal(rig.bot.sent.length, 0)
})
