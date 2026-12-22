/**
 * The router is where the bridge can silently do the wrong thing, so the gates
 * are pinned here instead of being verified by hand against a live group.
 *
 * Everything is a stand-in: a fake agent records `followup()` calls, a fake bot
 * records streamed replies. No host, no socket, no WeCom.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import { createBridgeState } from '../lib/host/state.js'
import { createRouter } from '../lib/host/router.js'
import { createAttachmentStore } from '../lib/host/attachment.js'
import { resolveWorkspaceFile } from '../lib/host/outbound.js'
import { SOURCE_KIND } from '../lib/host/message.js'
import { normalizeInbound, stripMention, truncateUtf8 } from '../lib/host/ingest.js'
// 与 platform 测试共用同一份假 WSClient：两套测试验的是同一份 SDK 契约，
// 各写一个「差不多的」假货只会让适配器改动在一份上绿、在另一份上悄悄坏。
import { fakeWecomClient } from './helpers/fake-wecom-client.mjs'
// 出站走的是**真的**企微适配器（下半个 `platform/wecom.js`）：文件那一段
// （上传 → 被动回复 → 主动推送 → 每回合一次的 media_id 缓存）是从 router 搬过去的，
// 断言必须钉在真正干活的那一层，而不是钉在一个假句柄上。
import { createWecomConnection } from '../lib/host/platform/wecom.js'

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

const SESSION = '11111111-2222-4333-8444-555555555555'
const BOT = 'aib-test-bot'
const CHAT = 'CHAT-ALPHA'

/**
 * 假 agent 的会话工作区：附件现在落在这里（`<cwd>/attachments/`），所以它必须是
 * 一个**真实存在**的绝对路径 —— 落盘逻辑会 realpath 它。
 */
const WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), 'wecom-bridge-router-'))

/** 这一次跑出来的临时目录，跑完一起删（不留一打目录在 %TEMP% 里）。 */
const madeDirs = [WORKSPACE]

after(() => {
  for (const dir of madeDirs) fs.rmSync(dir, { recursive: true, force: true })
})

function fakeAgent(workspace = WORKSPACE) {
  const header = { title: '巡检会话' }
  if (workspace !== null) header.cwd = workspace
  return {
    id: SESSION,
    session: { header },
    injected: [],
    followup(message) {
      this.injected.push(message)
    },
  }
}

/**
 * router → 它的真适配器与路由目标。`feed()` 不手搓 `ctx`：它把一帧从假的企微
 * socket 推进**真的** `createWecomConnection`，归一化与 `replyContextOf`（`str_<msgid>`
 * + 原始帧）全走生产路径。手搓那一份曾经让 `frame` 缺 `body`、让 `inbound === null`
 * 的分支喂进 router 一个生产永远不会出现的值，还能在适配器改了 ctx 形状时照样绿。
 */
const feedRoutes = new WeakMap()

/**
 * 把一条企微 `body` 当作 socket 推来的 `message` 帧喂进去。
 *
 * @param {any} router
 * @param {string} bindingId
 * @param {any} frame - 帧头（`{ headers }`）；`body` 由这里补上，与生产帧同形状
 * @param {any} body
 * @returns {any} 实际推给适配器的那一帧（出站断言用它比 `ctx.frame`）
 */
function feed(router, bindingId, frame, body) {
  const route = feedRoutes.get(router)
  assert.ok(route !== undefined, 'feed() 需要 makeRig() 建出来的真适配器')
  // 测试里换绑定的那一格（unbind → rebind）会让同一个 router 指向新 id；生产里
  // 那是新建一条连接，这里把回调的去向同步过去。
  route.bindingId = bindingId
  const payload = { ...frame, body }
  route.bot.emit('message', payload)
  return payload
}

/**
 * @param {{ routerOptions?: any, stateData?: any, workspace?: string | null }} [options]
 *   `workspace: null` 造一个「报不出工作区」的会话。
 */
function makeRig({ routerOptions = {}, stateData = null, workspace = WORKSPACE } = {}) {
  const state = createBridgeState({
    bindings: [{ sessionId: SESSION, botId: BOT, secret: 's3cr3t', prompt: '你是值班员。' }],
  })
  if (stateData !== null) state.loadPersisted(stateData)
  const bot = fakeWecomClient()
  const agent = fakeAgent(workspace)
  const bindingId = state.listBindings()[0].id
  /** 适配器回调的去向；`feed()` 也通过它把消息推进同一个 socket。 */
  const route = { bot, bindingId }
  /** @type {any} */
  let connection
  const router = createRouter({
    state,
    log: { info() {}, warn() {} },
    getBot: () => connection,
    ...routerOptions,
  })
  connection = createWecomConnection({
    credentials: { botId: BOT, secret: 's3cr3t' },
    log: { info() {}, warn() {} },
    // 注入假 SDK：`new WSClient(...)` 直接返回上面那个假 client。
    sdk: { WSClient: function FakeWSClient() { return bot } },
    hooks: { onMessage: (inbound, ctx) => router.handleInbound(route.bindingId, inbound, ctx) },
  })
  connection.start()
  router.attach(bindingId, agent)
  feedRoutes.set(router, route)
  return { state, bot, agent, router, connection, bindingId }
}

function groupMessage(overrides = {}) {
  return {
    msgid: 'MSG-1',
    aibotid: BOT,
    chatid: CHAT,
    chattype: 'group',
    from: { userid: 'zhangsan' },
    msgtype: 'text',
    text: { content: '@值班机器人 磁盘满了' },
    ...overrides,
  }
}

test('the first group message teaches the binding its chatid', async () => {
  const { state, agent, router, bindingId } = makeRig()
  assert.equal(state.getBinding(bindingId).chatId, null)

  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()

  const binding = state.getBinding(bindingId)
  assert.equal(binding.chatId, CHAT)
  assert.equal(binding.state, 'active')
  assert.equal(agent.injected.length, 1)
  assert.ok(agent.injected[0].content[0].text.includes('磁盘满了'))
  // The @mention is the transport's, not the model's.
  assert.equal(agent.injected[0].content[0].text.includes('@值班机器人'), false)
  // The fixed preamble and the per-binding prompt both survive.
  assert.ok(agent.injected[0].content[0].text.includes('企业微信群'))
  assert.ok(agent.injected[0].content[0].text.includes('你是值班员。'))
})

test('our own source tag rides on the injected message', async () => {
  const { agent, router, bindingId } = makeRig()
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()
  const source = agent.injected[0].source
  assert.equal(source.kind, SOURCE_KIND)
  assert.equal(source.msgid, 'MSG-1')
  assert.equal(source.chatId, CHAT)
  assert.equal(source.bindingId, bindingId)
  assert.equal(agent.injected[0].role, 'user')
  assert.equal(typeof agent.injected[0].id, 'string')
})

test('a duplicate msgid is dropped and injects nothing', async () => {
  const { agent, router, bindingId } = makeRig()
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()
  assert.equal(agent.injected.length, 1)
})

test('a message from another chat is dropped', async () => {
  const { state, agent, router, bindingId } = makeRig()
  state.patchBinding(bindingId, { chatId: CHAT, state: 'active' })

  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage({ chatid: 'CHAT-BETA', msgid: 'M2' }))
  await flush()
  assert.equal(agent.injected.length, 0)
})

test('a single chat is a real conversation, not a hint to go find a group', async () => {
  const { state, agent, bot, router, bindingId } = makeRig()
  const body = groupMessage({ chatid: undefined, chattype: 'single', msgid: 'M3' })
  feed(router, bindingId, { headers: { req_id: 'r1' } }, body)
  await flush()

  assert.equal(agent.injected.length, 1)
  // 认领落在**私聊格**：群格仍旧空着，等第一条群消息（两格互不覆盖）。
  const binding = state.getBinding(bindingId)
  assert.equal(binding.chatId, null)
  assert.equal(binding.senderId, 'zhangsan')
  assert.equal(binding.state, 'active')
  // 提示词不许把私聊说成群聊，也不许借用「未知群」这种谎话。
  const text = agent.injected[0].content[0].text
  assert.ok(text.includes('这个单聊'), text)
  assert.equal(text.includes('未知群'), false, text)
  assert.ok(text.includes('—— 单聊消息 ——'), text)
  assert.equal(bot.replies[0].content.includes('群里'), false)
})

test('the first single-chat sender is claimed once and remembered', async () => {
  const { state, router, bindingId } = makeRig()
  const body = { msgid: 'M1', aibotid: BOT, chattype: 'single', from: { userid: 'lisi' }, msgtype: 'text', text: { content: '你好' } }
  feed(router, bindingId, { headers: { req_id: 'r1' } }, body)
  await flush()
  assert.equal(state.getBinding(bindingId).senderId, 'lisi')
  // 单聊帧只写私聊格：群格必须留着给真正的群（PRD A2「不再覆盖」）。
  assert.equal(state.getBinding(bindingId).chatId, null)
})

test('a second single-chat message from the same person is routed straight through', async () => {
  const { agent, router, bindingId } = makeRig()
  const first = { msgid: 'M1', aibotid: BOT, chattype: 'single', from: { userid: 'lisi' }, msgtype: 'text', text: { content: '你好' } }
  feed(router, bindingId, { headers: { req_id: 'r1' } }, first)
  await flush()
  // 第一轮跑完（队列是串行的，不结束就不会投第二条）。
  router.handleAgentEvent('agent/inbox/claimed', { agent, message: agent.injected[0], turn: 1 })
  router.handleAgentEvent('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal })
  await flush()

  const second = { ...first, msgid: 'M2', text: { content: '再来一条' } }
  feed(router, bindingId, { headers: { req_id: 'r2' } }, second)
  await flush()

  assert.equal(agent.injected.length, 2)
  assert.ok(agent.injected[1].content[0].text.includes('再来一条'))
  assert.ok(agent.injected[1].content[0].text.includes('这个单聊'))
})

test('a single chat from a stranger is dropped once the binding has claimed someone', async () => {
  const { state, agent, router, bindingId } = makeRig()
  const first = { msgid: 'M1', aibotid: BOT, chattype: 'single', from: { userid: 'lisi' }, msgtype: 'text', text: { content: '你好' } }
  feed(router, bindingId, { headers: { req_id: 'r1' } }, first)
  await flush()

  const stranger = { ...first, msgid: 'M2', from: { userid: 'wangwu' }, text: { content: '我是别人' } }
  feed(router, bindingId, { headers: { req_id: 'r2' } }, stranger)
  await flush()

  assert.equal(agent.injected.length, 1, 'the claimed person must not be replaced by a stranger')
  assert.equal(state.getBinding(bindingId).senderId, 'lisi')
})

test('a mention with no question gets a hint, not a turn', async () => {
  const { agent, bot, router, bindingId } = makeRig()
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage({ text: { content: '@值班机器人' } }))
  await flush()
  assert.equal(agent.injected.length, 0)
  assert.equal(bot.replies.length, 1)
})

test('the ack is opened as an unfinished stream before the model runs', async () => {
  const { bot, router, bindingId } = makeRig()
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()
  assert.equal(bot.replies.length, 1)
  assert.equal(bot.replies[0].finish, false)
  assert.equal(bot.replies[0].streamId, 'str_MSG-1')
  assert.ok(bot.replies[0].content.includes('正在处理'))
})

test('the reply follows the turn our message was claimed in', async () => {
  const { agent, bot, router, bindingId } = makeRig()
  const frame = { headers: { req_id: 'r1' } }
  feed(router, bindingId, frame, groupMessage())
  await flush()

  // The runtime claims our message into turn 7.
  router.handleAgentEvent('agent/inbox/claimed', {
    agent,
    message: agent.injected[0],
    turn: 7,
  })
  router.handleAgentEvent('agent/assistant-stream', {
    agent,
    frame: { type: 'start', attemptId: 'a1', revision: 1, turn: 7, step: 1 },
  })
  router.handleAgentEvent('agent/assistant-stream', {
    agent,
    frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: '结论：' } },
  })
  router.handleAgentEvent('agent/assistant-stream', {
    agent,
    frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 1, time: 2, chunk: { type: 'text-delta', index: 0, text: '清理 /tmp。' } },
  })
  router.handleAgentEvent('agent/assistant-stream', {
    agent,
    frame: { type: 'end', attemptId: 'a1', revision: 1, index: 2, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 12 } },
  })
  router.handleAgentEvent('agent/turn-stopping', { agent, turn: 7, signal: new AbortController().signal })
  await flush()

  const final = bot.replies.at(-1)
  assert.equal(final.finish, true)
  assert.equal(final.streamId, 'str_MSG-1')
  assert.equal(final.content, '结论：清理 /tmp。')
})

test('a turn the bridge does not own is never posted to the group', async () => {
  const { agent, bot, router, bindingId } = makeRig()
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()
  const before = bot.replies.length

  // The user types in the panel: the claimed message has no bridge source.
  router.handleAgentEvent('agent/inbox/claimed', {
    agent,
    message: { id: 'm-x', role: 'user', content: [{ type: 'text', text: '手打的一句' }], source: { kind: 'user' } },
    turn: 3,
  })
  router.handleAgentEvent('agent/assistant-stream', {
    agent,
    frame: { type: 'start', attemptId: 'a2', revision: 1, turn: 3, step: 1 },
  })
  router.handleAgentEvent('agent/assistant-stream', {
    agent,
    frame: { type: 'chunk', attemptId: 'a2', revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: '不该出现在群里' } },
  })
  router.handleAgentEvent('agent/turn-stopping', { agent, turn: 3, signal: new AbortController().signal })
  await flush()

  assert.equal(bot.replies.length, before)
})

test('a turn error is reported to the group and marks the row', async () => {
  const { state, agent, bot, router, bindingId } = makeRig()
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()
  router.handleAgentEvent('agent/inbox/claimed', { agent, message: agent.injected[0], turn: 5 })
  router.handleAgentEvent('agent/assistant-stream', {
    agent,
    frame: { type: 'start', attemptId: 'a3', revision: 1, turn: 5, step: 1 },
  })
  router.handleAgentEvent('agent/error', { agent, turn: 5, step: 1, error: new Error('模型调用超时') })
  await flush()

  assert.equal(bot.replies.at(-1).finish, true)
  assert.ok(bot.replies.at(-1).content.includes('模型调用超时'))
  assert.equal(state.getBinding(bindingId).turn, 'error')
})

test('a second message queues behind the running turn', async () => {
  const { state, agent, bot, router, bindingId } = makeRig()
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage({ msgid: 'Q1' }))
  await flush()
  feed(router, bindingId, { headers: { req_id: 'r2' } }, groupMessage({ msgid: 'Q2' }))
  await flush()

  assert.equal(agent.injected.length, 1)
  assert.equal(state.getBinding(bindingId).queueDepth, 1)

  // Finishing the first turn lets the queued one run.
  router.handleAgentEvent('agent/inbox/claimed', { agent, message: agent.injected[0], turn: 1 })
  router.handleAgentEvent('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal })
  await flush()

  assert.equal(agent.injected.length, 2)
  assert.equal(state.getBinding(bindingId).queueDepth, 0)
  // Both used their own stream id, so the two bubbles never overwrite each other.
  const streamIds = new Set(bot.replies.map(item => item.streamId))
  assert.equal(streamIds.has('str_Q1'), true)
  assert.equal(streamIds.has('str_Q2'), true)
})

test('an idle status without a claimed turn does not emit anything', async () => {
  const { agent, bot, router, bindingId } = makeRig()
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()
  const before = bot.replies.length
  router.handleAgentEvent('agent/status', { agent, status: 'idle' })
  await flush()
  assert.equal(bot.replies.length, before)
})

test('the last attempt with text wins when a turn ran tools', async () => {
  const { agent, bot, router, bindingId } = makeRig()
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()
  router.handleAgentEvent('agent/inbox/claimed', { agent, message: agent.injected[0], turn: 2 })
  for (const [attemptId, text] of [['a1', '我查一下。'], ['a2', '结论：一切正常。']]) {
    router.handleAgentEvent('agent/assistant-stream', {
      agent,
      frame: { type: 'start', attemptId, revision: 1, turn: 2, step: 1 },
    })
    router.handleAgentEvent('agent/assistant-stream', {
      agent,
      frame: { type: 'chunk', attemptId, revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text } },
    })
  }
  router.handleAgentEvent('agent/turn-stopping', { agent, turn: 2, signal: new AbortController().signal })
  await flush()
  assert.equal(bot.replies.at(-1).content, '结论：一切正常。')
})

test('ingest rejects frames with no identity and keeps the group text', () => {
  assert.equal(normalizeInbound({}), null)
  assert.equal(normalizeInbound(null), null)
  const inbound = normalizeInbound(groupMessage())
  assert.equal(inbound.chatId, CHAT)
  assert.equal(inbound.chatType, 'group')
  assert.equal(inbound.senderId, 'zhangsan')
  assert.equal(normalizeInbound(groupMessage({ msgtype: 'image' })).text, '')
})

test('voice messages use the transcript WeCom already produced', () => {
  const inbound = normalizeInbound(groupMessage({ msgtype: 'voice', text: undefined, voice: { content: '磁盘满了吗' } }))
  assert.equal(inbound.text, '磁盘满了吗')
})

test('stripMention removes exactly one leading mention', () => {
  assert.equal(stripMention('@值班机器人 磁盘满了'), '磁盘满了')
  assert.equal(stripMention('＠值班机器人　full disk'), 'full disk')
  assert.equal(stripMention('@值班机器人'), '')
  assert.equal(stripMention('磁盘满了'), '磁盘满了')
  // A second @ is the user's own text, not the transport's.
  assert.equal(stripMention('@值班机器人 @张三 你看下'), '@张三 你看下')
})

test('a long answer is clamped inside the 20 KB budget without splitting a character', () => {
  const text = '汉'.repeat(10_000) // 30 000 bytes
  const clamped = truncateUtf8(text, 20_480)
  assert.ok(Buffer.byteLength(clamped, 'utf8') <= 20_480)
  assert.ok(clamped.startsWith('汉汉'))
  assert.equal(clamped.includes('\uFFFD'), false)
  // Short text is untouched.
  assert.equal(truncateUtf8('短'), '短')
})

// ── P6-A：msgid 去重跨重启 ────────────────────────────────────────

test('a msgid the previous process finished is dropped after a restart', async () => {
  // 状态文件里带着上一次进程记下的 msgid，等价于「宿主刚重启、企微重投同一条」。
  const { agent, router, bindingId } = makeRig({
    stateData: {
      bindings: [{
        id: 'bind-a',
        sessionId: SESSION,
        botId: BOT,
        secret: 'k',
        chatId: CHAT,
        chatName: '巡检群',
        prompt: 'p',
        recentMsgIds: ['MSG-1'],
      }],
    },
  })

  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()
  assert.equal(agent.injected.length, 0, '重投的旧消息必须被丢弃')

  // 新的 msgid 照常处理，去重不能变成「永久静音」。
  feed(router, bindingId, { headers: { req_id: 'r2' } }, groupMessage({ msgid: 'MSG-2' }))
  await flush()
  assert.equal(agent.injected.length, 1)
})

test('a finished turn is remembered, and a fresh process honours it', async () => {
  const { state, agent, router, bindingId } = makeRig()
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()

  router.handleAgentEvent('agent/inbox/claimed', { agent, message: agent.injected[0], turn: 3 })
  router.handleAgentEvent('agent/turn-stopping', { agent, turn: 3, signal: new AbortController().signal })
  await flush()

  assert.deepEqual(state.getBinding(bindingId).recentMsgIds, ['MSG-1'])

  // 同一份落盘投影换一个进程重来：新的 state / router / 真适配器，只把落盘投影
  // 喂进去。消息已经答过，不该再答一次。
  const rig2 = makeRig({ stateData: { bindings: state.toPersisted() } })
  feed(rig2.router, rig2.bindingId, { headers: { req_id: 'r9' } }, groupMessage())
  await flush()
  assert.equal(rig2.agent.injected.length, 0)
})

test('a turn that never settled is not remembered, so a redelivery runs', async () => {
  const { state, agent, router, bindingId } = makeRig()
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()

  // 没有 claimed / turn-stopping ⇒ 这一轮还没跑完，等于进程在这里崩了。
  assert.deepEqual(state.getBinding(bindingId).recentMsgIds, [])

  // 重启后的新进程只认落盘的那份：这条消息必须还能跑（at-least-once）。
  const rig2 = makeRig({ stateData: { bindings: state.toPersisted() } })
  feed(rig2.router, rig2.bindingId, { headers: { req_id: 'r9' } }, groupMessage())
  await flush()
  assert.equal(rig2.agent.injected.length, 1)
})

test('unbinding and rebinding the same bot does not inherit the old msgid ring', async () => {
  const { state, agent, router, bindingId } = makeRig()
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()
  router.handleAgentEvent('agent/inbox/claimed', { agent, message: agent.injected[0], turn: 3 })
  router.handleAgentEvent('agent/turn-stopping', { agent, turn: 3, signal: new AbortController().signal })
  await flush()
  assert.deepEqual(state.getBinding(bindingId).recentMsgIds, ['MSG-1'])

  // 解绑 = 删行，环形表跟着行一起消失；同一个 bot 重新绑是全新的一行。
  router.detach(bindingId)
  state.removeBinding(bindingId)
  state.addBinding({
    id: 'bind-new',
    sessionId: '99999999-2222-4333-8444-555555555555',
    sessionTitle: '',
    botId: BOT,
    secret: 'k',
    chatId: CHAT,
    chatName: '巡检群',
    prompt: 'p',
    state: 'active',
    turn: 'idle',
    queueDepth: 0,
    botState: 'offline',
    lastError: null,
    createdAt: Date.now(),
  })
  const agent2 = fakeAgent()
  agent2.id = '99999999-2222-4333-8444-555555555555'
  router.attach('bind-new', agent2)

  feed(router, 'bind-new', { headers: { req_id: 'r2' } }, groupMessage())
  await flush()
  assert.equal(agent2.injected.length, 1, '新绑定不该被旧绑定的 msgid 挡住')
})

// ── P6-B：附件 ────────────────────────────────────────────────────

test('a pure image message is queued and the agent is told the path', async () => {
  const saved = '/home/dsh/attachments/1.png'
  const calls = []
  const rig = makeRig({
    routerOptions: {
      attachmentStore: {
        async save(input) {
          calls.push(input)
          return { ok: true, path: saved, filename: '1.png', bytes: 12 }
        },
      },
    },
  })

  feed(rig.router, 
    rig.bindingId,
    { headers: { req_id: 'r1' } },
    groupMessage({ msgid: 'MSG-IMG', msgtype: 'image', text: undefined, image: { url: 'https://example.invalid/a', aeskey: 'key' } }),
  )
  await flush()
  await flush()

  assert.equal(calls.length, 1)
  assert.equal(calls[0].msgid, 'MSG-IMG')
  assert.equal(calls[0].index, 0)
  assert.equal(calls[0].attachment.kind, 'image')
  // 落点由这一行绑定的会话决定，不是桥的位置。
  assert.equal(calls[0].workspace, WORKSPACE)

  // 只有图片也是「问了问题」：要进队列、要注入路径，不能回「直接说你的问题」。
  assert.equal(rig.agent.injected.length, 1)
  const text = rig.agent.injected[0].content[0].text
  assert.ok(text.includes(`[附件已保存：${saved}]`))
  assert.ok(text.includes('—— 群消息 ——'))
  assert.equal(text.includes('在的，直接说你的问题就行'), false)

  // 被动回复窗口在下载前就被占住了。
  assert.equal(rig.bot.replies[0].content.includes('附件'), true)
})

test('an attachment that cannot be downloaded costs one hint, not a turn', async () => {
  const rig = makeRig({
    routerOptions: { attachmentStore: { save: async () => ({ ok: false, reason: '下载失败（超时）' }) } },
  })

  feed(rig.router, 
    rig.bindingId,
    { headers: { req_id: 'r1' } },
    groupMessage({ msgid: 'MSG-BAD', msgtype: 'file', text: undefined, file: { url: 'https://example.invalid/f' } }),
  )
  await flush()
  await flush()

  assert.equal(rig.agent.injected.length, 0)
  const last = rig.bot.replies.at(-1)
  assert.equal(last.finish, true)
  assert.ok(last.content.startsWith('附件没能收下：'))
  assert.ok(last.content.includes('超时'))
})

test('a mixed message keeps its text and downloads the image beside it', async () => {
  const saved = '/tmp/attachments/MSG-MIX/1.jpg'
  const rig = makeRig({
    routerOptions: { attachmentStore: { save: async () => ({ ok: true, path: saved }) } },
  })

  feed(rig.router, 
    rig.bindingId,
    { headers: { req_id: 'r1' } },
    groupMessage({
      msgid: 'MSG-MIX',
      msgtype: 'mixed',
      text: undefined,
      mixed: {
        msg_item: [
          { msgtype: 'text', text: { content: '@值班机器人 看这张图' } },
          { msgtype: 'image', image: { url: 'https://example.invalid/i', aeskey: 'k' } },
        ],
      },
    }),
  )
  await flush()
  await flush()

  assert.equal(rig.agent.injected.length, 1)
  const text = rig.agent.injected[0].content[0].text
  assert.ok(text.includes('看这张图'))
  assert.ok(text.includes(`[附件已保存：${saved}]`))
})

test('two attachments that land on the same path are reported once, not twice', async () => {
  const saved = '/tmp/attachments/MSG-DUP/photo.png'
  const rig = makeRig({
    routerOptions: { attachmentStore: { save: async () => ({ ok: true, path: saved }) } },
  })

  feed(rig.router, 
    rig.bindingId,
    { headers: { req_id: 'r1' } },
    groupMessage({
      msgid: 'MSG-DUP',
      msgtype: 'mixed',
      text: undefined,
      mixed: {
        msg_item: [
          { msgtype: 'image', image: { url: 'https://example.invalid/a', aeskey: 'k' } },
          { msgtype: 'image', image: { url: 'https://example.invalid/b', aeskey: 'k' } },
        ],
      },
    }),
  )
  await flush()
  await flush()

  const text = rig.agent.injected[0].content[0].text
  // 后一个覆盖了前一个的文件，路径只该出现一次；否则 agent 会以为有两份。
  assert.equal(text.split(`[附件已保存：${saved}]`).length - 1, 1)
  assert.ok(text.includes('同名附件'))
})

test('ingest surfaces attachments instead of swallowing them as "no text"', () => {
  const image = normalizeInbound(groupMessage({
    msgtype: 'image',
    text: undefined,
    image: { url: 'https://example.invalid/i', aeskey: 'k' },
  }))
  assert.equal(image.text, '')
  assert.deepEqual(image.attachments, [{ kind: 'image', url: 'https://example.invalid/i', aesKey: 'k' }])

  const mixed = normalizeInbound(groupMessage({
    msgtype: 'mixed',
    text: undefined,
    mixed: {
      msg_item: [
        { msgtype: 'text', text: { content: '两张图' } },
        { msgtype: 'image', image: { url: 'https://example.invalid/1' } },
        { msgtype: 'image', image: { url: 'https://example.invalid/2' } },
      ],
    },
  }))
  assert.equal(mixed.text, '两张图')
  assert.equal(mixed.attachments.length, 2)
  assert.equal(mixed.attachments[0].aesKey, undefined)
  // 没有 url 的形态（例如被服务端裁掉）当作没有附件。
  assert.deepEqual(normalizeInbound(groupMessage({ msgtype: 'video', text: undefined, video: {} })).attachments, [])
})

test('a media quote is an attachment; a text quote is not', () => {
  // 群里「引用」一张图再 @ 机器人：企微给的是一句 text + quote.image，
  // 图只在 quote 里。只看顶层就等于把用户特意指过来的那张图扔掉。
  const quotedImage = normalizeInbound(groupMessage({
    msgtype: 'text',
    text: { content: '@值班机器人 介绍一下这张梗图' },
    quote: { msgtype: 'image', image: { url: 'https://example.invalid/q', aeskey: 'k' } },
  }))
  assert.equal(quotedImage.text, '@值班机器人 介绍一下这张梗图')
  assert.deepEqual(quotedImage.attachments, [
    { kind: 'image', url: 'https://example.invalid/q', aesKey: 'k', quoted: true },
  ])

  // 引用的是一条文字消息：没有附件可收，正文保持原样。
  const quotedText = normalizeInbound(groupMessage({
    quote: { msgtype: 'text', text: { content: '磁盘 /var 满了' } },
  }))
  assert.deepEqual(quotedText.attachments, [])

  // 引用的文件与视频同样是附件。
  const quotedFile = normalizeInbound(groupMessage({
    msgtype: 'text',
    quote: { msgtype: 'file', file: { url: 'https://example.invalid/f', aeskey: 'k' } },
  }))
  assert.deepEqual(quotedFile.attachments, [
    { kind: 'file', url: 'https://example.invalid/f', aesKey: 'k', quoted: true },
  ])

  // 引用的文字是单独一段，不混进正文：正文开头的 @ 只能来自正文，
  // 否则「引用了一条提到别人的消息」会被当成机器人被 @ 了。
  const quotedWords = normalizeInbound(groupMessage({
    msgtype: 'text',
    text: { content: '@值班机器人 这条怎么说' },
    quote: { msgtype: 'text', text: { content: '@张三 你去看下' } },
  }))
  assert.equal(quotedWords.text, '@值班机器人 这条怎么说')
  assert.equal(quotedWords.quoteText, '@张三 你去看下')

  // 过长的引用按字节截断：引用是上下文，不该把整段群聊搬进提示词。
  const long = normalizeInbound(groupMessage({
    quote: { msgtype: 'text', text: { content: '啊'.repeat(3000) } },
  }))
  assert.ok(Buffer.byteLength(long.quoteText, 'utf8') <= 2000)
  assert.ok(long.quoteText.endsWith('…（引用过长已截断）'))

  // 正文与引用是同一张图（把自己发的图再引用一次）：只收一份。
  const twice = normalizeInbound(groupMessage({
    msgtype: 'image',
    text: undefined,
    image: { url: 'https://example.invalid/same', aeskey: 'k' },
    quote: { msgtype: 'image', image: { url: 'https://example.invalid/same', aeskey: 'k' } },
  }))
  assert.equal(twice.attachments.length, 1)
})

test('the real attachment store writes into the bound session workspace and says so', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'wecom-bridge-ws-'))
  const store = createAttachmentStore({
    download: async () => ({ buffer: Buffer.from('89504e470d0a1a0a', 'hex'), filename: '截图.png' }),
    log: { info() {}, warn() {} },
  })
  const rig = makeRig({ routerOptions: { attachmentStore: store }, workspace })

  feed(rig.router, 
    rig.bindingId,
    { headers: { req_id: 'r1' } },
    groupMessage({ msgid: 'MSG-EOE', msgtype: 'image', text: undefined, image: { url: 'https://example.invalid/i', aeskey: 'k' } }),
  )
  await flush()
  await flush()

  assert.equal(rig.agent.injected.length, 1)
  const text = rig.agent.injected[0].content[0].text
  // 注入文本给的是工作区相对路径：agent 的文件工具就以工作区为根。
  assert.ok(text.includes(`[附件已保存：${path.join('attachments', '截图.png')}]`))
  const target = path.join(workspace, 'attachments', '截图.png')
  assert.equal(fs.existsSync(target), true)
  assert.equal(fs.readFileSync(target).length, 8)
  // 工作区根上不多出任何东西。
  assert.deepEqual(fs.readdirSync(workspace), ['attachments'])
})

test('a quoted text reaches the agent above the body', async () => {
  const { agent, router, bindingId } = makeRig()
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage({
    msgid: 'MSG-QT',
    msgtype: 'text',
    text: { content: '@值班机器人 这个怎么处理' },
    quote: { msgtype: 'text', text: { content: '磁盘 /var 满了' } },
  }))
  await flush()

  assert.equal(agent.injected.length, 1)
  const text = agent.injected[0].content[0].text
  assert.ok(text.includes('[引用了一条消息]'), text)
  assert.ok(text.includes('> 磁盘 /var 满了'), text)
  // 「这个」在正文里，指的东西在引用里：顺序反了模型就会答错对象。
  assert.ok(text.indexOf('磁盘 /var 满了') < text.indexOf('这个怎么处理'), text)
})

test('a quote with nothing but the mention still counts as a question', async () => {
  const { agent, router, bindingId } = makeRig()
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage({
    msgid: 'MSG-QT2',
    msgtype: 'text',
    text: { content: '@值班机器人' },
    quote: { msgtype: 'text', text: { content: '磁盘 /var 满了' } },
  }))
  await flush()

  // 引用一条消息再 @ 机器人、正文一字不打，就是「看看这条」。
  assert.equal(agent.injected.length, 1)
  assert.ok(agent.injected[0].content[0].text.includes('磁盘 /var 满了'))
})

test('a quoted image is downloaded into the workspace and labelled as quoted', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'wecom-bridge-quote-'))
  const store = createAttachmentStore({
    download: async () => ({ buffer: Buffer.from('89504e470d0a1a0a', 'hex'), filename: '梗图.png' }),
    log: { info() {}, warn() {} },
  })
  const rig = makeRig({ routerOptions: { attachmentStore: store }, workspace })

  feed(rig.router, 
    rig.bindingId,
    { headers: { req_id: 'r1' } },
    groupMessage({
      msgid: 'MSG-QUOTE',
      msgtype: 'text',
      text: { content: '@值班机器人 介绍一下这张梗图' },
      quote: { msgtype: 'image', image: { url: 'https://example.invalid/q', aeskey: 'k' } },
    }),
  )
  await flush()
  await flush()

  assert.equal(rig.agent.injected.length, 1)
  const text = rig.agent.injected[0].content[0].text
  assert.ok(text.includes('介绍一下这张梗图'))
  // 「引用」这两个字有关系：正文里没有图，不标出来 agent 会以为用户刚发了一张。
  assert.ok(text.includes(`[引用的附件已保存：${path.join('attachments', '梗图.png')}]`), text)
  assert.equal(fs.existsSync(path.join(workspace, 'attachments', '梗图.png')), true)
})

test('a session without a workspace refuses a bare image instead of storing it elsewhere', async () => {
  const store = { save: async () => ({ ok: false, reason: '这个会话没有工作区' }) }
  const rig = makeRig({ routerOptions: { attachmentStore: store }, workspace: null })

  feed(rig.router, 
    rig.bindingId,
    { headers: { req_id: 'r1' } },
    groupMessage({ msgid: 'MSG-NOWS', msgtype: 'image', text: undefined, image: { url: 'https://example.invalid/a', aeskey: 'k' } }),
  )
  await flush()
  await flush()

  // 没有可读的东西 ⇒ 不产生轮次，只在群里说清楚为什么。
  assert.equal(rig.agent.injected.length, 0)
  const last = rig.bot.replies.at(-1)
  assert.equal(last.finish, true)
  assert.ok(last.content.includes('这个会话没有工作区'), last.content)
})

test('a session without a workspace still delivers the text that came with the image', async () => {
  const store = { save: async () => ({ ok: false, reason: '这个会话没有工作区' }) }
  const rig = makeRig({ routerOptions: { attachmentStore: store }, workspace: null })

  feed(rig.router, 
    rig.bindingId,
    { headers: { req_id: 'r1' } },
    groupMessage({
      msgid: 'MSG-NOWS2',
      msgtype: 'mixed',
      text: undefined,
      mixed: {
        msg_item: [
          { msgtype: 'text', text: { content: '@值班机器人 看这张图，磁盘是不是满了' } },
          { msgtype: 'image', image: { url: 'https://example.invalid/i', aeskey: 'k' } },
        ],
      },
    }),
  )
  await flush()
  await flush()

  assert.equal(rig.agent.injected.length, 1)
  const text = rig.agent.injected[0].content[0].text
  assert.ok(text.includes('磁盘是不是满了'))
  // 附件失败要留一行，否则 agent 会以为「用户只发了文字」，答非所问。
  assert.ok(text.includes('[附件没能收下：这个会话没有工作区]'), text)
})

// ── P6-C：截断闸门与计时器 ───────────────────────────────────────

test('a failed turn with a huge reason is still clamped to the WeCom budget', async () => {
  const { state, agent, bot, router, bindingId } = makeRig()
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()
  router.handleAgentEvent('agent/inbox/claimed', { agent, message: agent.injected[0], turn: 4 })
  router.handleAgentEvent('agent/error', { agent, turn: 4, error: new Error('x'.repeat(30_000)) })
  await flush()

  const final = bot.replies.at(-1)
  assert.equal(final.finish, true)
  assert.ok(Buffer.byteLength(final.content, 'utf8') <= 20_480)
  assert.ok(final.content.endsWith('…（内容过长已截断）'))
  // 面板每 3 秒搬一次 `/state`：行上的错误文案也必须截，不能整段 30KB 跟着走。
  const lastError = state.getBinding(bindingId).lastError || ''
  assert.ok(Buffer.byteLength(lastError, 'utf8') <= 2_000)
})

test('a timed-out turn answers with the fallback text and leaves no timer behind', async () => {
  const { state, agent, bot, router, bindingId } = makeRig({ routerOptions: { turnTimeoutMs: 20 } })
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()

  assert.equal(router.stats().timers, 1)
  assert.equal(agent.injected.length, 1)

  await new Promise(resolve => setTimeout(resolve, 80))

  assert.deepEqual(router.stats(), { bindings: 1, pending: 0, queued: 0, timers: 0 })
  assert.equal(state.getBinding(bindingId).turn, 'error')
  const final = bot.replies.at(-1)
  assert.equal(final.finish, true)
  assert.ok(final.content.includes('单轮超时'))
  // 超时也算「这一轮答过了」，重启后不该再答一次。
  assert.deepEqual(state.getBinding(bindingId).recentMsgIds, ['MSG-1'])
})

test('detach and dispose clear the per-turn timer', async () => {
  const first = makeRig()
  feed(first.router, first.bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()
  assert.equal(first.router.stats().timers, 1)

  first.router.detach(first.bindingId)
  assert.deepEqual(first.router.stats(), { bindings: 0, pending: 0, queued: 0, timers: 0 })

  const second = makeRig()
  feed(second.router, second.bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()
  second.router.dispose()
  assert.equal(second.router.stats().timers, 0)
})

// ── P7：出站附件（把文件发回群） ──────────────────────────────────

/** 一个只属于这个用例的工作区，外加几个真实文件。 */
function outbox(files = { 'photo.png': 'png-bytes' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wecom-bridge-outbox-'))
  madeDirs.push(root)
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(root, name), body)
  return root
}

/** 这一行已经学过了群 id，但当前没有在跑的回合（没有帧可挂）。 */
function idleRig(workspace, routerOptions = {}) {
  const rig = makeRig({ workspace, routerOptions })
  rig.state.patchBinding(rig.bindingId, { chatId: CHAT, state: 'active' })
  return rig
}

/** 开一轮：`pending.frame` 就是这条群消息的原始帧。 */
async function runningRig(workspace, routerOptions = {}) {
  const rig = makeRig({ workspace, routerOptions })
  // `feed` 返回真的推给适配器的那一帧（带 `body`）。`ctx.frame` 就是它——生产里
  // 就是完整 WsFrame，所以出站挂帧的断言拿这一份比。
  rig.frame = feed(rig.router, rig.bindingId, { headers: { req_id: 'r-out' } }, groupMessage({ msgid: 'MSG-OUT' }))
  await flush()
  return rig
}

test('a file sent during a turn rides the inbound frame', async () => {
  const root = outbox()
  const rig = await runningRig(root)
  const file = await resolveWorkspaceFile(root, 'photo.png')

  const result = await rig.router.sendAttachment(rig.bindingId, file)

  assert.equal(result.via, 'reply')
  assert.equal(result.kind, 'image')
  assert.equal(result.bytes, 9)
  assert.equal(result.name, 'photo.png')
  assert.equal(rig.bot.uploads.length, 1)
  assert.deepEqual(rig.bot.uploads[0].options, { type: 'image', filename: 'photo.png' })
  assert.equal(rig.bot.uploads[0].buffer.equals(Buffer.from('png-bytes')), true)
  // 挂在**触发消息**那一帧上：企微按它的 req_id 把附件挂到这次 @ 下面。
  assert.equal(rig.bot.mediaReplies.length, 1)
  assert.equal(rig.bot.mediaReplies[0].frame, rig.frame)
  assert.equal(rig.bot.mediaReplies[0].mediaType, 'image')
  assert.equal(rig.bot.pushes.length, 0)
})

test('without a running turn the file is pushed to the bound chat', async () => {
  const root = outbox({ '报告.pdf': 'pdf' })
  const rig = idleRig(root)
  const file = await resolveWorkspaceFile(root, '报告.pdf')

  const result = await rig.router.sendAttachment(rig.bindingId, file)

  assert.equal(result.via, 'push')
  assert.equal(result.kind, 'file')
  assert.equal(rig.bot.mediaReplies.length, 0)
  assert.deepEqual(rig.bot.pushes, [{ chatId: CHAT, mediaType: 'file', mediaId: 'media-1' }])
})

test('a rejected passive reply falls back to a push without uploading twice', async () => {
  const root = outbox()
  const rig = await runningRig(root)
  rig.bot.replyMedia = async () => {
    throw new Error('aibot_respond_msg rejected')
  }
  const file = await resolveWorkspaceFile(root, 'photo.png')

  const result = await rig.router.sendAttachment(rig.bindingId, file)

  assert.equal(result.via, 'push')
  assert.equal(rig.bot.uploads.length, 1, '回退不该重新上传')
  assert.deepEqual(rig.bot.pushes, [{ chatId: CHAT, mediaType: 'image', mediaId: 'media-1' }])
})

test('the same path is uploaded once per turn but sent every time (A7)', async () => {
  const root = outbox()
  const rig = await runningRig(root)
  const file = await resolveWorkspaceFile(root, 'photo.png')

  // 同时发两次：串行链保证第二次看到第一次的缓存。
  const [first, second] = await Promise.all([
    rig.router.sendAttachment(rig.bindingId, file),
    rig.router.sendAttachment(rig.bindingId, file),
  ])

  assert.equal(rig.bot.uploads.length, 1, '同一回合同一路径只上传一次')
  assert.equal(rig.bot.mediaReplies.length, 2, '但每次调用都真的发一条消息')
  assert.equal(first.mediaId, second.mediaId)
})

test('the media cache dies with the turn, so it can never outlive the process', async () => {
  const root = outbox()
  const rig = await runningRig(root)
  const file = await resolveWorkspaceFile(root, 'photo.png')
  await rig.router.sendAttachment(rig.bindingId, file)

  // 这一轮跑完：`settle()` 把 `pending` 置空，挂在它上面的 media_id 缓存随之消失。
  rig.router.handleAgentEvent('agent/inbox/claimed', {
    agent: rig.agent,
    message: rig.agent.injected[0],
    turn: 4,
  })
  rig.router.handleAgentEvent('agent/turn-stopping', {
    agent: rig.agent,
    turn: 4,
    signal: new AbortController().signal,
  })
  await flush()

  const again = await rig.router.sendAttachment(rig.bindingId, file)
  assert.equal(again.via, 'push', '没有在跑的回合 ⇒ 主动推送')
  assert.equal(rig.bot.uploads.length, 2, '缓存不跨回合')
})

test('two sends on one binding are serialised, whatever order they were started in', async () => {
  const root = outbox({ 'a.png': 'A', 'b.png': 'B' })
  const rig = await runningRig(root)
  const first = await resolveWorkspaceFile(root, 'a.png')
  const second = await resolveWorkspaceFile(root, 'b.png')

  const order = []
  rig.bot.replyMedia = async (frame, mediaType, mediaId) => {
    order.push(`start-${mediaId}`)
    await new Promise(resolve => setTimeout(resolve, 5))
    order.push(`end-${mediaId}`)
    rig.bot.mediaReplies.push({ frame, mediaType, mediaId })
  }

  await Promise.all([
    rig.router.sendAttachment(rig.bindingId, first),
    rig.router.sendAttachment(rig.bindingId, second),
  ])

  assert.deepEqual(order, ['start-media-1', 'end-media-1', 'start-media-2', 'end-media-2'])
})

test('an unknown binding is an error, never a silent drop', async () => {
  const root = outbox()
  const rig = idleRig(root)
  const file = await resolveWorkspaceFile(root, 'photo.png')

  await assert.rejects(rig.router.sendAttachment('bind-gone', file), {
      message: /^这个会话没有绑定 IM 会话（企业微信或飞书）/,
  })
  assert.equal(rig.bot.uploads.length, 0)
})

test('a binding that never learned its chat id refuses before reading the file', async () => {
  const root = outbox()
  // makeRig 的绑定两格都还空着（awaiting_chat），也没有在跑的回合。
  const rig = makeRig({ workspace: root })
  const file = await resolveWorkspaceFile(root, 'photo.png')

  await assert.rejects(rig.router.sendAttachment(rig.bindingId, file), {
    message: /^发送失败：这个绑定还没有群或私聊地址/,
  })
  assert.equal(rig.bot.uploads.length, 0, '发不出去就别上传')
  assert.equal(rig.bot.mediaReplies.length, 0)
  assert.equal(rig.bot.pushes.length, 0)
})

test('a failed upload is reported and does not break the next send', async () => {
  const root = outbox()
  const rig = await runningRig(root)
  const real = rig.bot.uploadMedia.bind(rig.bot)
  let calls = 0
  rig.bot.uploadMedia = async (buffer, options) => {
    calls += 1
    if (calls === 1) throw new Error('wecom said no')
    return real(buffer, options)
  }
  const file = await resolveWorkspaceFile(root, 'photo.png')

  await assert.rejects(rig.router.sendAttachment(rig.bindingId, file), {
    message: /^上传失败：wecom said no/,
  })
  const second = await rig.router.sendAttachment(rig.bindingId, file)
  // 第一次抛错没有留下 cache，所以第二次是真上传（uploads 里这才有第 1 条）。
  assert.equal(rig.bot.uploads.length, 1)
  assert.equal(second.mediaId, 'media-1')
  assert.equal(rig.bot.mediaReplies.length, 1, '一次失败不打断后面的调用')
})

test('a binding with no live bot says the upload could not even start', async () => {
  const root = outbox()
  const rig = idleRig(root, { getBot: () => undefined })
  const file = await resolveWorkspaceFile(root, 'photo.png')

  await assert.rejects(rig.router.sendAttachment(rig.bindingId, file), {
    message: /^上传失败：这个机器人当前没有连接/,
  })
})

test('a file that vanished after it was resolved fails as a read, not as a send', async () => {
  const root = outbox()
  const rig = idleRig(root)
  // `resolveWorkspaceFile` 通过之后文件被删掉（或换成一个读不了的东西）：
  // 失败发生在 `readFile`，必须是 `读取失败：`，不能冒充成「上传失败」。
  const stale = { realPath: path.join(root, 'gone.png'), name: 'gone.png', bytes: 1, kind: 'image' }

  await assert.rejects(rig.router.sendAttachment(rig.bindingId, stale), {
    message: /^读取失败：/,
  })
  assert.equal(rig.bot.uploads.length, 0, '读不到就没得传')
  assert.equal(rig.bot.mediaReplies.length, 0)
})

test('an upload that comes back without a media_id is a failure of its own', async () => {
  const root = outbox()
  const rig = await runningRig(root)
  // 与 SDK 同形状的「成功」：没有 `media_id`。往下走只会拿一个空串去发消息。
  rig.bot.uploadMedia = async () => ({})
  const file = await resolveWorkspaceFile(root, 'photo.png')

  await assert.rejects(rig.router.sendAttachment(rig.bindingId, file), {
    message: /^上传失败：企微没有返回 media_id/,
  })
  assert.equal(rig.bot.mediaReplies.length, 0, '没拿到 media_id 就别发')
  assert.equal(rig.bot.pushes.length, 0)
})

test('a push the SDK rejects is reported with the SDK text', async () => {
  const root = outbox()
  const rig = await runningRig(root)
  // 「上传成功、发送失败」唯一的那条分支：回退也失败，错误原样交给模型。
  rig.bot.replyMedia = async () => {
    throw new Error('reply rejected')
  }
  rig.bot.sendMediaMessage = async () => {
    throw new Error('push rejected')
  }
  const file = await resolveWorkspaceFile(root, 'photo.png')

  await assert.rejects(rig.router.sendAttachment(rig.bindingId, file), {
    message: /^发送失败：push rejected/,
  })
  assert.equal(rig.bot.uploads.length, 1, '上传已经成功，不该重试')
})

test('the same path with new bytes is uploaded again, and the group gets the new version', async () => {
  const root = outbox({ 'chart.png': 'first' })
  const rig = await runningRig(root)

  const first = await rig.router.sendAttachment(rig.bindingId, await resolveWorkspaceFile(root, 'chart.png'))
  // 模型在同一回合里把同名文件重新生成了一遍，再发一次。
  fs.writeFileSync(path.join(root, 'chart.png'), 'second!')
  const second = await rig.router.sendAttachment(rig.bindingId, await resolveWorkspaceFile(root, 'chart.png'))

  assert.equal(rig.bot.uploads.length, 2, '内容变了就必须重传')
  assert.notEqual(first.mediaId, second.mediaId)
  assert.equal(rig.bot.uploads[1].buffer.equals(Buffer.from('second!')), true, '第二次传的是新内容')
  assert.equal(rig.bot.mediaReplies.length, 2)
})

// ── 12-05：两格地址（群格 + 私聊格） ──────────────────────────────
//
// 一行绑定同时持有群 id 与私聊对方 userid，两格各自认领、互不覆盖；私聊的准入
// 是「在绑定群里 @ 过机器人的人」。这一节把每条准入规则与「不许写对方那一格」
// 都钉住——它们是这个特性唯一会悄悄做错的地方。

/** 造一行绑定的落盘形态（`makeRig` 会用 `loadPersisted` 读它）。 */
function rowOf(overrides = {}) {
  return {
    id: 'bind-dual',
    sessionId: SESSION,
    botId: BOT,
    secret: 'k',
    prompt: 'p',
    ...overrides,
  }
}

/** 一条私聊帧：企微的单聊帧没有 `chatid`，对方就是 `from.userid`。 */
function singleMessage(overrides = {}) {
  return {
    msgid: 'S-1',
    aibotid: BOT,
    chattype: 'single',
    from: { userid: 'zhangsan' },
    msgtype: 'text',
    text: { content: '私聊一句话' },
    ...overrides,
  }
}

/** 让这一轮跑完，队列里的下一条才能进（入站是串行的）。 */
function finishTurn(router, agent, turn = 1) {
  router.handleAgentEvent('agent/inbox/claimed', { agent, message: agent.injected.at(-1), turn })
  router.handleAgentEvent('agent/turn-stopping', { agent, turn, signal: new AbortController().signal })
}

test('a group row accepts a member private message and never touches the group cell', async () => {
  const rig = makeRig({
    stateData: { bindings: [rowOf({ chatId: CHAT, chatName: '巡检群', members: ['zhangsan'] })] },
  })

  feed(rig.router, rig.bindingId, { headers: { req_id: 'r1' } }, singleMessage())
  await flush()

  assert.equal(rig.agent.injected.length, 1, '群成员私聊必须能进会话')
  const binding = rig.state.getBinding(rig.bindingId)
  assert.equal(binding.senderId, 'zhangsan')
  assert.equal(binding.chatId, CHAT, '私聊帧不许改写群格（PRD A2）')
  assert.ok(rig.agent.injected[0].content[0].text.includes('这个单聊'))
})

test('a private message from a stranger is dropped while the group is known', async () => {
  const rig = makeRig({ stateData: { bindings: [rowOf({ chatId: CHAT, members: ['zhangsan'] })] } })

  feed(rig.router, rig.bindingId, { headers: { req_id: 'r1' } }, singleMessage({ from: { userid: 'wangwu' } }))
  await flush()

  assert.equal(rig.agent.injected.length, 0, '没在群里 @ 过的人不能私聊进来')
  const binding = rig.state.getBinding(rig.bindingId)
  assert.equal(binding.senderId, null, '陌生人一个字节都写不进私聊格')
  assert.equal(binding.chatId, CHAT)
})

test('a private row still accepts group frames and keeps its private cell', async () => {
  const rig = makeRig({ stateData: { bindings: [rowOf({ senderId: 'demo-user' })] } })
  assert.equal(rig.state.getBinding(rig.bindingId).chatId, null)

  feed(rig.router, rig.bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()

  assert.equal(rig.agent.injected.length, 1, '先私聊过的机器人照样要在群里干活')
  const binding = rig.state.getBinding(rig.bindingId)
  assert.equal(binding.chatId, CHAT)
  assert.equal(binding.senderId, 'demo-user', '群帧不许改写私聊格（PRD A2）')
  assert.deepEqual(binding.members, ['zhangsan'], '群帧顺手记下这个群的成员')
})

test('with both cells claimed, group and private messages both reach the session', async () => {
  const rig = makeRig({
    stateData: { bindings: [rowOf({ chatId: CHAT, chatName: '巡检群', senderId: 'zhangsan', members: ['zhangsan'] })] },
  })

  feed(rig.router, rig.bindingId, { headers: { req_id: 'r1' } }, groupMessage({ msgid: 'G-1' }))
  await flush()
  finishTurn(rig.router, rig.agent, 1)
  await flush()

  feed(rig.router, rig.bindingId, { headers: { req_id: 'r2' } }, singleMessage({ msgid: 'S-1' }))
  await flush()

  assert.equal(rig.agent.injected.length, 2, '两格并存：两条消息都要进同一个会话')
  const [group, single] = rig.agent.injected.map(item => item.content[0].text)
  assert.ok(group.includes('—— 群消息 ——'), group)
  assert.ok(group.includes('磁盘满了'))
  assert.ok(single.includes('—— 单聊消息 ——'), single)
  assert.ok(single.includes('私聊一句话'))
  // 两格都还在，谁也没被谁顶掉。
  const binding = rig.state.getBinding(rig.bindingId)
  assert.equal(binding.chatId, CHAT)
  assert.equal(binding.senderId, 'zhangsan')
})

test('a group row with no members recorded yet refuses the first private message', async () => {
  // 2026-12-05 复核 F2：这里**曾经**是"名单空 ⇒ 放行第一条"的防死锁。那是错的：
  // 升级瞬间每一行群绑定的名单都是空的，任何人只要在这个窗口里私聊一句就永久占住
  // 私聊格，而真正的主人在群里 @ 过之后仍然进不来（senderId 只认一个值，面板也没
  // 有清空入口）。一个"陌生人抢走带宿主工具权限的 agent"的窗口不能拿防死锁来换。
  //
  // 代价写在明处：这一行必须先在群里 @ 一次，私聊才开门（README「私聊准入」）。
  const rig = makeRig({ stateData: { bindings: [rowOf({ chatId: CHAT, members: [] })] } })

  // msgid 与下面那条一样的话，去重会先把这条吃掉——测的就是准入，不是去重。
  feed(rig.router, rig.bindingId, { headers: { req_id: 'r1' } }, singleMessage({ msgid: 'S-0', from: { userid: 'wangwu' } }))
  await flush()

  assert.equal(rig.agent.injected.length, 0, '名单还空着时不许认领')
  assert.equal(rig.state.getBinding(rig.bindingId).senderId, null, '一格都不许写')
  // 群里 @ 过之后，同一个人再私聊就进得来：拒的是"还没人证明自己"，不是那个人。
  feed(rig.router, rig.bindingId, { headers: { req_id: 'r2' } }, groupMessage({ msgid: 'G-1' }))
  await flush()
  assert.deepEqual(rig.state.getBinding(rig.bindingId).members, ['zhangsan'])

  feed(rig.router, 
    rig.bindingId,
    { headers: { req_id: 'r3' } },
    singleMessage({ msgid: 'S-1', from: { userid: 'zhangsan' } }),
  )
  await flush()
  assert.equal(rig.state.getBinding(rig.bindingId).senderId, 'zhangsan')
})

test('a member is locked out once another member owns the private cell', async () => {
  // PRD A3 的实际边界：准入只决定"第一个"能不能认领；格被占之后，别的成员也进不来
  // （换人 = 解绑重建）。这条用例把这个边界钉住，免得它被读成"所有成员都能私聊"。
  const rig = makeRig({
    stateData: { bindings: [rowOf({ chatId: CHAT, senderId: 'zhangsan', members: ['zhangsan', 'lisi'] })] },
  })

  feed(rig.router, rig.bindingId, { headers: { req_id: 'r1' } }, singleMessage({ msgid: 'S-2', from: { userid: 'lisi' } }))
  await flush()

  assert.equal(rig.agent.injected.length, 0, '第二个成员不许顶掉第一个')
  const binding = rig.state.getBinding(rig.bindingId)
  assert.equal(binding.senderId, 'zhangsan', '私聊格还是原来那个人')
  assert.equal(binding.chatId, CHAT, '群格也不许动')
})

test('a full group→private→group→private sequence keeps both cells and reaches the session', async () => {
  // PRD A1 的字面序列：群认领 → 私聊认领 → 再来一条群 → 再来一条私聊。
  // 前三条用例分别预置了两格，只有这条走完"认领过程"本身。
  const rig = makeRig({ stateData: { bindings: [rowOf({ members: [] })] } })

  feed(rig.router, rig.bindingId, { headers: { req_id: 'r1' } }, groupMessage({ msgid: 'G-1' }))
  await flush()
  finishTurn(rig.router, rig.agent, 1)
  await flush()

  feed(rig.router, rig.bindingId, { headers: { req_id: 'r2' } }, singleMessage({ msgid: 'S-1' }))
  await flush()
  finishTurn(rig.router, rig.agent, 2)
  await flush()

  feed(rig.router, rig.bindingId, { headers: { req_id: 'r3' } }, groupMessage({ msgid: 'G-2' }))
  await flush()
  finishTurn(rig.router, rig.agent, 3)
  await flush()

  feed(rig.router, rig.bindingId, { headers: { req_id: 'r4' } }, singleMessage({ msgid: 'S-2' }))
  await flush()

  assert.equal(rig.agent.injected.length, 4, '四条消息都要进同一个会话')
  const binding = rig.state.getBinding(rig.bindingId)
  assert.equal(binding.chatId, CHAT)
  assert.equal(binding.senderId, 'zhangsan')
  assert.deepEqual(binding.members, ['zhangsan'])
  const headings = rig.agent.injected.map(item => item.content[0].text)
  assert.ok(headings[0].includes('—— 群消息 ——'), headings[0])
  assert.ok(headings[1].includes('—— 单聊消息 ——'), headings[1])
  assert.ok(headings[2].includes('—— 群消息 ——'), headings[2])
  assert.ok(headings[3].includes('—— 单聊消息 ——'), headings[3])
})

test('the first private frame migrates an old row whose chatId is really a userid', async () => {
  // 云端主 bot 现在就是这一行：`chatId=demo-user`，没有 senderId、没有 chatType。
  // 判不出是哪种地址，所以不动它——等第一个来自同一个人的单聊帧来回答。
  const rig = makeRig({ stateData: { bindings: [rowOf({ chatId: 'demo-user' })] } })
  assert.equal(rig.state.getBinding(rig.bindingId).senderId, null)

  feed(rig.router, rig.bindingId, { headers: { req_id: 'r1' } }, singleMessage({ from: { userid: 'demo-user' } }))
  await flush()

  const binding = rig.state.getBinding(rig.bindingId)
  assert.equal(binding.senderId, 'demo-user')
  assert.equal(binding.chatId, null, 'userid 从群格搬进私聊格，不能同时占两格')
  assert.equal(binding.state, 'active')
  assert.equal(rig.agent.injected.length, 1)
})

test('a private frame without a sender is dropped and writes nothing', async () => {
  const rig = makeRig({ stateData: { bindings: [rowOf({ chatId: CHAT, members: ['zhangsan'] })] } })

  feed(rig.router, 
    rig.bindingId,
    { headers: { req_id: 'r1' } },
    singleMessage({ chattype: 'single', chatid: 'ignored-chat', from: {} }),
  )
  await flush()

  assert.equal(rig.state.getBinding(rig.bindingId).senderId, null)
  assert.equal(rig.agent.injected.length, 0)
})

test('learning an address or a member list goes through the one save hook', async () => {
  const saves = []
  const rig = makeRig({ routerOptions: { onCaptured: (bindingId, address) => saves.push(`${bindingId}:${address}`) } })

  feed(rig.router, rig.bindingId, { headers: { req_id: 'r1' } }, groupMessage({ msgid: 'G-1' }))
  await flush()
  // 认领群格 + 记下成员：两次写入，都落在同一个钩子上（不许另造保存通道）。
  assert.deepEqual(saves, [`${rig.bindingId}:${CHAT}`, `${rig.bindingId}:${CHAT}`])

  finishTurn(rig.router, rig.agent, 1)
  await flush()
  // 同一个人再说一句话：名单没变，不该再写一次盘。
  feed(rig.router, rig.bindingId, { headers: { req_id: 'r2' } }, groupMessage({ msgid: 'G-2' }))
  await flush()
  assert.equal(saves.length, 2)
})

test('a successful reply clears a stale 回复失败 marker', async () => {
  const { state, bot, router, bindingId } = makeRig()
  const original = bot.replyStream
  let fail = true
  bot.replyStream = async (...args) => {
    if (fail) throw new Error('socket down')
    return original.apply(bot, args)
  }

  // 一条纯 @：router 会回「在的，直接说你的问题就行」，失败后整行变红。
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage({ msgid: 'R-1', text: { content: '@值班机器人' } }))
  await flush()
  assert.match(String(state.getBinding(bindingId).lastError), /^回复失败：socket down/)

  fail = false
  feed(router, bindingId, { headers: { req_id: 'r2' } }, groupMessage({ msgid: 'R-2', text: { content: '@值班机器人' } }))
  await flush()
  assert.equal(state.getBinding(bindingId).lastError, null, '后续回复成功后，旧的回复失败红字必须消失')
})

test('a successful reply does not wipe a turn-level error', async () => {
  const { state, agent, bot, router, bindingId } = makeRig()
  feed(router, bindingId, { headers: { req_id: 'r1' } }, groupMessage({ msgid: 'T-1' }))
  await flush()
  router.handleAgentEvent('agent/inbox/claimed', { agent, message: agent.injected[0], turn: 1 })
  router.handleAgentEvent('agent/error', { agent, turn: 1, step: 1, error: new Error('模型调用超时') })
  await flush()
  assert.equal(bot.replies.at(-1).finish, true, '收尾回复确实发出去了')
  assert.match(
    String(state.getBinding(bindingId).lastError),
    /^这一轮运行失败了：模型调用超时/,
    '收尾回复成功也不许抹掉这一轮的失败原因',
  )
})

test('a group inbound that omits mentionsBot is dropped instead of letting every message through', async () => {
  const { state, agent, router, bindingId } = makeRig()
  router.handleInbound(bindingId, {
    msgid: 'NO-MENTIONS-FIELD',
    chatId: CHAT,
    senderId: 'zhangsan',
    chatType: 'group',
    text: '磁盘满了',
  }, { frame: { headers: { req_id: 'r1' } }, streamId: 'str_NO-MENTIONS-FIELD', msgid: 'NO-MENTIONS-FIELD', chatId: CHAT, chatType: 'group' })
  await flush()
  assert.equal(agent.injected.length, 0, '缺 mentionsBot 必须按「没 @ 我」处理（fail-closed）')
  assert.equal(state.getBinding(bindingId).chatId, null, '被门禁丢掉的消息不该认领群格')
})

test('one agent, two rows: a turn settles on the row that started it (双入口)', async () => {
  // 一个会话同时挂着企微行与飞书行。旧实现用 `bySession`（单值表）找「这一行」，
  // 后 attach 的行会把先来的挤掉：先来的那一轮再也收不到 `turn-stopping`，
  // 于是永远 running、永不回复。
  const rig = makeRig()
  const second = rig.state.addBinding({
    id: 'bind-feishu',
    sessionId: SESSION,
    platform: 'feishu',
    appId: 'cli_abc123456789',
    appSecret: 's3cr3t',
  })
  rig.router.attach(second.id, rig.agent)

  feed(rig.router, rig.bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()
  assert.equal(rig.agent.injected.length, 1)

  rig.router.handleAgentEvent('agent/inbox/claimed', { agent: rig.agent, message: rig.agent.injected[0], turn: 1 })
  rig.router.handleAgentEvent('agent/turn-stopping', { agent: rig.agent, turn: 1, signal: new AbortController().signal })
  await flush()

  assert.deepEqual(
    rig.state.getBinding(rig.bindingId).recentMsgIds,
    ['MSG-1'],
    '企微行自己的一轮必须由自己收尾',
  )
  assert.deepEqual(rig.state.getBinding(second.id).recentMsgIds ?? [], [], '另一行不该认领这一轮')
})

test('one agent, two rows: queued second row must not absorb the running row frames', async () => {
  const rig = makeRig()
  const second = rig.state.addBinding({
    id: 'bind-feishu',
    sessionId: SESSION,
    platform: 'feishu',
    appId: 'cli_abc123456789',
    appSecret: 's3cr3t',
  })
  rig.router.attach(second.id, rig.agent)

  // 企微行先占住 agent（已 followup，尚未 claimed）
  feed(rig.router, rig.bindingId, { headers: { req_id: 'r1' } }, groupMessage())
  await flush()
  assert.equal(rig.agent.injected.length, 1)

  // 飞书行此时插进来：它有自己的 pending，但 agent 还在跑企微那轮
  rig.router.handleInbound(second.id, {
    msgid: 'MSG-2',
    chatId: 'oc_1',
    senderId: 'ou_1',
    chatType: 'single',
    text: '第二行的问题',
  }, { frame: { headers: { req_id: 'r2' } }, streamId: 'str_MSG-2', msgid: 'MSG-2', chatId: 'oc_1', chatType: 'single' })
  await flush()
  assert.equal(rig.agent.injected.length, 2)

  // 企微那轮：claimed turn 1，流出一段 A-ANSWER
  rig.router.handleAgentEvent('agent/inbox/claimed', { agent: rig.agent, message: rig.agent.injected[0], turn: 1 })
  rig.router.handleAgentEvent('agent/assistant-stream', {
    agent: rig.agent,
    frame: { type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1 },
  })
  rig.router.handleAgentEvent('agent/assistant-stream', {
    agent: rig.agent,
    frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: 'A-ANSWER' } },
  })
  rig.router.handleAgentEvent('agent/turn-stopping', { agent: rig.agent, turn: 1, signal: new AbortController().signal })
  await flush()

  // 飞书那轮：claimed turn 2，但没有任何文本（空回复）
  rig.router.handleAgentEvent('agent/inbox/claimed', { agent: rig.agent, message: rig.agent.injected[1], turn: 2 })
  rig.router.handleAgentEvent('agent/assistant-stream', {
    agent: rig.agent,
    frame: { type: 'start', attemptId: 'b1', revision: 1, turn: 2, step: 1 },
  })
  rig.router.handleAgentEvent('agent/turn-stopping', { agent: rig.agent, turn: 2, signal: new AbortController().signal })
  await flush()

  const feishuReply = rig.bot.replies.filter(reply => reply.streamId === 'str_MSG-2').at(-1)
  assert.ok(feishuReply, '飞书行应有一个收尾回复')
  assert.equal(feishuReply.content.includes('A-ANSWER'), false, '飞书行不能把企微行的回复文本当成自己的空回复')
})
