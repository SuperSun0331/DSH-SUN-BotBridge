/**
 * 名字：从群消息开头的 `@显示名` 学到、人工可纠正、重启不丢（PRD R1–R8）。
 *
 * 企微的帧里没有 mention 字段（M0 实测只有纯文本），所以正文开头是机器人名字
 * **唯一**出现过的地方。这里钉住三件事：
 *
 * 1. `readMention` 的切分（全角 `＠`、纯 @、`@张三 正文`、名字带空格）；
 * 2. 投票的语义（一票即生效、票多者胜、并列取最近、候选表上限）；
 * 3. 人工优先（手填值不被 @ 覆盖、清空之后才恢复自动学习）。
 *
 * 名字只是**标签**：它不进提示词、不参与路由与身份判定（R7）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

import { readMention, stripMention } from '../lib/host/ingest.js'
import { createRouter } from '../lib/host/router.js'
// 生产里这条归一化在 `platform/wecom.js` 里跑；测试直接调同一个函数，锚的是同一条
// 路径（`ingest.js` 一个字没改）。
import { normalizeWecomInbound } from '../lib/host/platform/wecom.js'
import {
  DISPLAY_NAME_MAX,
  NAME_CANDIDATE_LIMIT,
  createBridgeState,
} from '../lib/host/state.js'

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

const SESSION = '11111111-2222-4333-8444-555555555555'
const BOT = 'aibFAKEBOT-test-bot-9e3f9'
const CHAT = 'CHAT-ALPHA'

/** One state container with one row that is already bound to a group. */
function makeState() {
  const state = createBridgeState({})
  state.loadPersisted({
    bindings: [{ id: 'b1', sessionId: SESSION, botId: BOT, secret: 'k', chatId: CHAT, prompt: 'p' }],
  })
  return state
}

/** 这些字段是「名字」的全部投影，`seen` 用 null-prototype 对象，比较前展开成普通对象。 */
function nameOf(state, id = 'b1') {
  const binding = state.getBinding(id)
  return {
    displayName: binding.displayName,
    source: binding.displayNameSource,
    seen: { ...binding.displayNameSeen },
  }
}

// ── ingest：切分 @ 前缀 ────────────────────────────────────────────

test('readMention splits the head mention from the question', () => {
  assert.deepEqual(readMention('@值班机器人 磁盘满了'), { text: '磁盘满了', name: '值班机器人' })
  // 中文输入法打出来的是全角 ＠，分隔是全角空格。
  assert.deepEqual(readMention('＠值班机器人　full disk'), { text: 'full disk', name: '值班机器人' })
  // 只有一个 @，没有正文：名字学到了，问题没有。
  assert.deepEqual(readMention('@值班机器人'), { text: '', name: '值班机器人' })
  assert.deepEqual(readMention('磁盘满了'), { text: '磁盘满了', name: '' })
  // 第二个 @ 是用户自己的文字，不是传输层加的（R6 的既有行为）。
  assert.deepEqual(readMention('@值班机器人 @张三 你看下'), { text: '@张三 你看下', name: '值班机器人' })
})

test('a bare @ is a prefix with no name, not a name that is empty', () => {
  assert.deepEqual(readMention('@ 正文'), { text: '正文', name: '' })
  assert.deepEqual(readMention('@'), { text: '', name: '' })
  assert.deepEqual(readMention(''), { text: '', name: '' })
  assert.deepEqual(readMention(null), { text: '', name: '' })
  assert.deepEqual(readMention(undefined), { text: '', name: '' })
})

test('a name containing a space can only be learned up to its first word', () => {
  // 已知上限（PRD 约束）：`@值班 助手 你好` 里的「助手 你好」分不清是名字还是正文。
  const mention = readMention('@值班 助手 你好')
  assert.equal(mention.name, '值班')
  assert.equal(mention.text, '助手 你好')
})

test('"@张三 正文" is read as a name too — ingest cannot tell a human from the bot', () => {
  // 这是 A6 的真机实测点：如果企微会把「@别人」的群消息也投给 bot，这一票会记到
  // 张三头上，由投票策略（Q1）与人工优先（R4）兜住。这里只钉住「读得到、剥一次」。
  const mention = readMention('@张三 你看下磁盘')
  assert.equal(mention.name, '张三')
  assert.equal(mention.text, '你看下磁盘')
})

test('stripMention stays a thin wrapper: same body, same trim, for every shape', () => {
  const shapes = [
    '@值班机器人 磁盘满了',
    '＠值班机器人　full disk',
    '@值班机器人',
    '磁盘满了',
    '@值班机器人 @张三 你看下',
    '@ 正文',
    '@',
    '',
  ]
  for (const text of shapes) assert.equal(stripMention(text), readMention(text).text)
})

// ── 投票（Q1） ────────────────────────────────────────────────────

test('one vote takes effect immediately', () => {
  const state = makeState()
  const result = state.learnDisplayName('b1', '值班机器人')
  assert.equal(result.changed, true)
  assert.equal(result.from, null)
  assert.equal(result.to, '值班机器人')

  const row = state.snapshot().rows[0]
  assert.equal(row.displayName, '值班机器人')
  assert.equal(row.displayNameSource, 'learned')
  assert.equal(typeof row.displayNameUpdatedAt, 'number')
  assert.deepEqual(row.displayNameSeen, { 值班机器人: 1 })
})

test('a higher vote count replaces a mis-learned name, and the ties look forward', () => {
  const state = makeState()
  // 误学：群里有人 @ 了别人。
  state.learnDisplayName('b1', '张三')
  assert.equal(nameOf(state).displayName, '张三')

  // 真名第一次出现：1:1 并列，取最近见到的那个。
  state.learnDisplayName('b1', '值班机器人')
  assert.equal(nameOf(state).displayName, '值班机器人')

  state.learnDisplayName('b1', '值班机器人')
  assert.deepEqual(nameOf(state).seen, { 张三: 1, 值班机器人: 2 })

  // 2:2 又并列，最近一次是张三 —— 并列不是「先到先得」，是「最近一次」。
  state.learnDisplayName('b1', '张三')
  assert.equal(nameOf(state).displayName, '张三')

  // 少数的名字再被 @ 一次就重新领先：误学可以被下一条真 @ 自动纠正。
  state.learnDisplayName('b1', '值班机器人')
  assert.equal(nameOf(state).displayName, '值班机器人')
  assert.deepEqual(nameOf(state).seen, { 张三: 2, 值班机器人: 3 })
})

test('a purely numeric name still wins a tie (object key order is not a clock)', () => {
  // `"123"` 这类真整数键会被 [[OwnPropertyKeys]] 与 JSON.stringify 排到最前面，
  // 于是 delete + 重插挪不动它。最近顺序因此单独存一个字段，不能靠键序。
  const state = makeState()
  state.learnDisplayName('b1', '值班机器人')
  state.learnDisplayName('b1', '123')
  assert.equal(nameOf(state).displayName, '123', '后见到的纯数字名字要赢下 1:1 并列')

  // 反过来也一样：数字先出现，后出现的非数字名字必须翻盘。
  const second = makeState()
  second.learnDisplayName('b1', '123')
  second.learnDisplayName('b1', '值班机器人')
  assert.equal(nameOf(second).displayName, '值班机器人')
})

test('the candidate table is capped and the least-voted name is evicted', () => {
  const state = makeState()
  // 一个已经有两票的名字，不该被后面一串一票的新名字挤掉。
  state.learnDisplayName('b1', '老名字')
  state.learnDisplayName('b1', '老名字')
  for (let i = 0; i < NAME_CANDIDATE_LIMIT + 2; i += 1) state.learnDisplayName('b1', `路人${i}`)

  const seen = nameOf(state).seen
  assert.equal(Object.keys(seen).length, NAME_CANDIDATE_LIMIT)
  assert.equal(seen['老名字'], 2)
  assert.equal(nameOf(state).displayName, '老名字', '票数最高的仍然是生效值')
  // 最早的一票的最早候选（路人0）被挤出去了。
  assert.equal(Object.hasOwn(seen, '路人0'), false)
})

test('an unknown row or an empty name is refused without throwing', () => {
  const state = makeState()
  assert.equal(state.learnDisplayName('nope', '名字').ok, false)
  assert.equal(state.learnDisplayName('b1', '').ok, false)
  assert.equal(state.learnDisplayName('b1', '   ').ok, false)
  assert.equal(state.learnDisplayName('b1', null).ok, false)
  assert.equal(state.learnDisplayName('b1', 42).ok, false)
  assert.equal(state.setDisplayName('nope', 'x').ok, false)
  assert.deepEqual(nameOf(state), { displayName: null, source: null, seen: {} })
})

test('an over-long name is truncated, not swallowed', () => {
  const state = makeState()
  state.learnDisplayName('b1', '名'.repeat(DISPLAY_NAME_MAX + 5))
  assert.equal(Array.from(nameOf(state).displayName).length, DISPLAY_NAME_MAX)
})

// ── 人工优先（R4） ────────────────────────────────────────────────

test('a hand-typed name survives votes; clearing it resumes learning', () => {
  const state = makeState()
  state.learnDisplayName('b1', '学到的名')
  assert.equal(nameOf(state).source, 'learned')

  state.setDisplayName('b1', '  人手填的  ')
  assert.equal(nameOf(state).displayName, '人手填的', '首尾空白被修剪')
  assert.equal(nameOf(state).source, 'manual')

  const ignored = state.learnDisplayName('b1', '学到的名')
  assert.equal(ignored.changed, false)
  assert.equal(ignored.reason, 'manual')
  state.learnDisplayName('b1', '别的名')
  state.learnDisplayName('b1', '别的名')
  assert.equal(nameOf(state).displayName, '人手填的', '手填值不被 @ 覆盖')
  assert.equal(nameOf(state).source, 'manual')

  // 清空 = 恢复自动学习，票表一起清掉：留着旧票会让刚清掉的名字立刻复活，
  // 人就分不清自己到底清成功没有（A4）。
  state.setDisplayName('b1', '   ')
  assert.deepEqual(nameOf(state), { displayName: null, source: null, seen: {} })

  state.learnDisplayName('b1', '重新学到的')
  assert.deepEqual(nameOf(state), { displayName: '重新学到的', source: 'learned', seen: { 重新学到的: 1 } })
})

// ── 落盘 / 读回（R1：重启不丢） ───────────────────────────────────

test('the name fields survive toPersisted → loadPersisted, JSON and all', () => {
  const state = makeState()
  state.learnDisplayName('b1', '值班机器人')
  state.learnDisplayName('b1', '值班机器人')
  state.learnDisplayName('b1', '张三')

  const durable = state.toPersisted()[0]
  assert.equal(durable.displayName, '值班机器人')
  assert.equal(durable.displayNameSource, 'learned')
  assert.deepEqual({ ...durable.displayNameSeen }, { 值班机器人: 2, 张三: 1 })
  assert.equal(typeof durable.displayNameUpdatedAt, 'number')

  // 走一遍真的 JSON：state.json 是文本，不是内存对象。
  const restored = createBridgeState({})
  restored.loadPersisted(JSON.parse(JSON.stringify({ bindings: [durable] })))
  assert.equal(restored.getBinding('b1').displayName, '值班机器人')
  assert.equal(restored.getBinding('b1').displayNameSource, 'learned')
  assert.deepEqual({ ...restored.getBinding('b1').displayNameSeen }, { 值班机器人: 2, 张三: 1 })
  assert.equal(restored.getBinding('b1').displayNameUpdatedAt, durable.displayNameUpdatedAt)
})

test('a hand-typed name is still hand-typed after a restart, and votes still cannot touch it', () => {
  const state = makeState()
  state.setDisplayName('b1', '人手填的')

  const restored = createBridgeState({})
  restored.loadPersisted({ bindings: state.toPersisted() })
  assert.equal(restored.getBinding('b1').displayName, '人手填的')
  assert.equal(restored.getBinding('b1').displayNameSource, 'manual')

  restored.learnDisplayName('b1', '别的名')
  assert.equal(restored.getBinding('b1').displayName, '人手填的')
})

test('an old state file without the name fields loads with defaults, not as corrupt', () => {
  // 模拟这次改动之前写出来的 state.json：一个名字字段都没有。
  const state = createBridgeState({})
  const count = state.loadPersisted({
    bindings: [{ id: 'b1', sessionId: SESSION, botId: BOT, secret: 'k', chatId: CHAT, prompt: 'p' }],
  })
  assert.equal(count, 1)

  const binding = state.getBinding('b1')
  assert.equal(binding.displayName, null)
  assert.equal(binding.displayNameSource, null)
  assert.deepEqual({ ...binding.displayNameSeen }, {})
  assert.equal(binding.displayNameUpdatedAt, null)

  // 面板拿到的是显式的 null（不是 undefined），所以「还没学到」和「字段丢了」
  // 在客户端是一回事，都能落到兜底文案上（R3）。
  const row = state.snapshot().rows[0]
  assert.equal(row.displayName, null)
  assert.equal(row.displayNameSource, null)
  assert.deepEqual(row.displayNameSeen, {})
  assert.equal(row.displayNameUpdatedAt, null)
})

test('garbage in the name fields is ignored instead of failing the row', () => {
  const state = createBridgeState({})
  state.loadPersisted({
    bindings: [{
      id: 'b1',
      sessionId: SESSION,
      botId: BOT,
      chatId: CHAT,
      displayName: 42,
      displayNameSource: 'mystery',
      displayNameSeen: ['nope'],
      displayNameUpdatedAt: 'yesterday',
    }],
  })
  const binding = state.getBinding('b1')
  assert.equal(binding.displayName, null)
  assert.equal(binding.displayNameSource, null)
  assert.deepEqual({ ...binding.displayNameSeen }, {})
  assert.equal(binding.displayNameUpdatedAt, null)
})

test('the vote table only keeps names with positive integer counts', () => {
  const state = createBridgeState({})
  state.loadPersisted({
    bindings: [
      { id: 'b1', sessionId: SESSION, botId: BOT, displayNameSeen: { 甲: 3, 乙: 0, 丙: -1, 丁: 'x', '': 5 } },
      // 没有 displayName、只有票表时，生效值从票表里选出来（老文件/手改文件的兜底）。
      { id: 'b2', sessionId: 's2', botId: 'bot2', displayNameSeen: { 戊: 2, 己: 1 } },
    ],
  })
  assert.deepEqual({ ...state.getBinding('b1').displayNameSeen }, { 甲: 3 })
  assert.equal(state.getBinding('b1').displayName, '甲')
  assert.equal(state.getBinding('b1').displayNameSource, 'learned')
  assert.equal(state.getBinding('b2').displayName, '戊')
})

test('the row projection carries the four name fields to the panel', () => {
  const state = makeState()
  state.learnDisplayName('b1', '值班机器人')
  const row = state.snapshot().rows[0]
  assert.deepEqual(
    { name: row.displayName, source: row.displayNameSource, seen: row.displayNameSeen },
    { name: '值班机器人', source: 'learned', seen: { 值班机器人: 1 } },
  )
  // 名字不是身份：路由要用的字段一个都没变。
  assert.equal(row.chatId, CHAT)
  assert.equal(row.botId, BOT)
  assert.equal(JSON.stringify(row).includes('secret'), false)
})

// ── router：谁有权投这一票 ────────────────────────────────────────

/**
 * @param {{ getBot?: () => any }} [options] - `getBot` 缺省是「这一行没有连接」
 *   （所有回复都失败）；AC-3 那条用例要一个「回复发不出去」的机器人。
 */
function makeRig({ getBot = () => undefined } = {}) {
  const state = makeState()
  const learned = []
  const injected = []
  const agent = {
    id: SESSION,
    session: { header: { title: '巡检会话' } },
    followup(message) {
      injected.push(message)
    },
  }
  const router = createRouter({
    state,
    log: { info() {}, warn() {} },
    getBot,
    // 宿主侧的回调（runtime.js）会顺手写绑定表；这里只记录，学习语义另有单测。
    onLearnedName: (bindingId, name) => learned.push({ bindingId, name }),
  })
  router.attach('b1', agent)
  return { state, router, learned, injected, agent }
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

/**
 * 代替平台适配器：把一条企微帧归一化后喂给 router。
 *
 * 归一化用的是**生产同一个函数**（`platform/wecom.js` 的 `normalizeWecomInbound`，
 * 内部就是 `ingest.normalizeInbound` 加两个平台字段），回复上下文按企微的唱法造
 * （帧 + `str_<msgid>`）。
 *
 * @param {any} router
 * @param {string} bindingId
 * @param {any} frame
 * @param {any} body
 */
function feed(router, bindingId, frame, body) {
  const inbound = normalizeWecomInbound(body)
  // 与真实适配器一致：归一化失败（null）的帧在适配器那里就 return 了，router 永远
  // 看不到它。以前这里把 null 继续喂给 `handleInbound`，等于测了一条生产不存在的路。
  if (inbound === null) return
  router.handleInbound(bindingId, inbound, {
    frame,
    streamId: `str_${inbound.msgid}`,
    msgid: inbound.msgid,
    chatId: inbound.chatId,
    chatType: inbound.chatType,
  })
}

test('feed drops a frame the adapter drops, before the router ever sees it', () => {
  const calls = []
  feed({ handleInbound(...args) { calls.push(args) } }, 'b1', { headers: {} }, {})
  assert.equal(calls.length, 0, '归一化失败的帧在适配器就 return，router 不该收到 null')
})

test('a group @ message hands the name over and injects the body without the prefix', async () => {
  const { router, learned, injected } = makeRig()
  feed(router, 'b1', { headers: { req_id: 'r1' } }, groupMessage())
  await flush()

  assert.deepEqual(learned, [{ bindingId: 'b1', name: '值班机器人' }])
  const text = injected[0].content[0].text
  assert.ok(text.includes('磁盘满了'))
  assert.equal(text.includes('@值班机器人'), false)
  // 名字是标签，不是提示词里的身份（R7）。
  assert.equal(text.includes('值班机器人'), false)
})

test('a bare @ learns the name and still asks no question', async () => {
  const { router, learned, injected } = makeRig()
  feed(router, 'b1', { headers: { req_id: 'r1' } }, groupMessage({ text: { content: '@值班机器人' } }))
  await flush()

  assert.deepEqual(learned, [{ bindingId: 'b1', name: '值班机器人' }])
  assert.equal(injected.length, 0, '纯 @ 不产生轮次')
})

test('a full-width ＠ votes too', async () => {
  const { router, learned } = makeRig()
  feed(router, 'b1', { headers: { req_id: 'r1' } }, groupMessage({ text: { content: '＠值班机器人　磁盘满了' } }))
  await flush()
  assert.deepEqual(learned, [{ bindingId: 'b1', name: '值班机器人' }])
})

test('a duplicate msgid votes only once', async () => {
  const { router, learned } = makeRig()
  const frame = { headers: { req_id: 'r1' } }
  feed(router, 'b1', frame, groupMessage())
  feed(router, 'b1', frame, groupMessage())
  await flush()
  assert.equal(learned.length, 1)
})

test('a single chat never teaches a name', async () => {
  const { router, learned } = makeRig()
  feed(router, 'b1', { headers: { req_id: 'r1' } }, groupMessage({
    chattype: 'single',
    chatid: undefined,
    text: { content: '@值班机器人 在吗' },
  }))
  await flush()
  assert.deepEqual(learned, [], '私聊里不猜名字（PRD 约束）')
})

test('a message from another chat never teaches a name', async () => {
  const { router, learned } = makeRig()
  feed(router, 'b1', { headers: { req_id: 'r1' } }, groupMessage({
    chatid: 'CHAT-BETA',
    text: { content: '@别人的机器人 看下' },
  }))
  await flush()
  assert.deepEqual(learned, [])
})

test('a message with no leading @ teaches nothing but is still routed', async () => {
  const { router, learned, injected } = makeRig()
  feed(router, 'b1', { headers: { req_id: 'r1' } }, groupMessage({ text: { content: '磁盘满了' } }))
  await flush()
  assert.deepEqual(learned, [])
  assert.equal(injected.length, 1)
})

test('a missing onLearnedName callback costs the name, not the message', async () => {
  const state = makeState()
  const injected = []
  const agent = { id: SESSION, followup: message => injected.push(message) }
  const router = createRouter({ state, log: { info() {}, warn() {} }, getBot: () => undefined })
  router.attach('b1', agent)

  feed(router, 'b1', { headers: { req_id: 'r1' } }, groupMessage())
  await flush()
  assert.equal(injected.length, 1)
  assert.equal(state.getBinding('b1').displayName, null)
})

// ── 生成的客户端产物 ──────────────────────────────────────────────

test('lib/client.js is exactly the bundle of client-source.cjs (rebuild is not optional)', () => {
  const source = fs.readFileSync(new URL('../client/client-source.cjs', import.meta.url), 'utf8')
  const bundle = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  // 产物是 `头 + 源码 + 尾` 的一次拼接（scripts/build-client.mjs），逐字节相等才算
  // 真的重建过：`startsWith` + `includes` 会放过「末尾被删掉、后面又接了点东西」。
  const header = [
    'window.__ModuleLoader__.load({',
      '  id: "dsh-sun-botbridge",',
    '  factory: (require) => {',
    '    var module = { exports: {} };',
    '    var exports = module.exports;',
    '',
  ].join('\n')
  const footer = [
    '',
    '    return module.exports;',
    '  },',
    '});',
    '',
  ].join('\n')
  assert.equal(bundle, `${header}${source}${footer}`, '改了 client-source.cjs 就要跑 node scripts/build-client.mjs')
})

test('the client loaders share one bundle evaluator (no second copy of the shim)', () => {
  const source = fs.readFileSync(new URL(import.meta.url), 'utf8')
  const matches = source.match(/new Function\(/g) || []
  assert.equal(matches.length, 1, 'bundle 求值只该有一处：loadClient / loadLiveClient 共用同一个入口')
})

// ── 客户端渲染（用桩 React 跑生成产物，不需要浏览器） ────────────────

/**
 * Evaluate the shipped bundle through its own module loader with a stub React.
 *
 * Two things are being checked that no host-side test can see: the label the
 * table actually renders (name + tail-4, R2/R8) and the badge (Q3). The stub
 * renders one pass of each component — enough for plain props, no reconciler.
 */
let clientModule = null
function evaluateClientBundle(react) {
  const bundle = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let entry = null
  const win = { __ModuleLoader__: { load: value => { entry = value } } }
  new Function('window', bundle)(win)
  assert.ok(entry !== null, 'bundle never called window.__ModuleLoader__.load')
  return entry.factory(moduleName => {
    if (moduleName === 'react') return react
    throw new Error(`unexpected module: ${moduleName}`)
  })
}

function loadClient() {
  if (clientModule !== null) return clientModule
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useMemo: fn => fn(),
  }
  clientModule = evaluateClientBundle(react)
  return clientModule
}

/** Every visible string in the stubbed tree, in document order. */
function textsOf(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) {
    for (const item of node) textsOf(item, out)
    return out
  }
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (typeof node === 'object') {
    textsOf(node.children, out)
  }
  return out
}

/**
 * Every `aria-label` in the stubbed tree, in document order.
 *
 *  **Separate from {@link textsOf} on purpose**: an aria-label carries the whole
 *  row summary (e.g. `机器人（飞书）值班机器人，…`), so mixing it into the visible
 *  text list makes assertions like `texts.includes('飞书')` pass even when the
 *  visible `.wb-name-plat` badge is missing or wrong. Visibility is asserted
 *  against visible text only; accessibility against this list.
 */
function ariaLabelsOf(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) {
    for (const item of node) ariaLabelsOf(item, out)
    return out
  }
  if (typeof node === 'object') {
    if (node.props && typeof node.props["aria-label"] === "string") out.push(node.props["aria-label"])
    ariaLabelsOf(node.children, out)
  }
  return out
}

function botRow(overrides = {}) {
  return {
    id: 'b1',
    sessionId: SESSION,
    botId: 'aibFAKEBOTAAAAAAAAe3f9',
    chatId: CHAT,
    chatName: null,
    senderId: null,
    membersCount: 0,
    bindingState: 'active',
    botState: 'online',
    prompt: 'p',
    displayName: '值班机器人',
    displayNameSource: 'learned',
    displayNameSeen: { 值班机器人: 2 },
    displayNameUpdatedAt: Date.now(),
    ...overrides,
  }
}

function renderShore(row) {
  const { Shore } = loadClient()
  return Shore({ side: 'bot', row, gridRow: 1, gridColumn: 3, active: false, onPress() {} })
}

test('the bot row renders the name and the tail-4 as separate nodes (Q2/Q3/R2)', () => {
  const texts = textsOf(renderShore(botRow()))
  assert.ok(texts.includes('值班机器人'), `主标签是名字: ${texts.join(" | ")}`)
  // R2 的要点：尾 4 位必须是**独立节点**，否则窄栏省略号先吃掉它——三台同名机器人正是靠它区分。
  assert.ok(texts.some(text => text.trim() === '· e3f9'), `尾 4 位单独成节点: ${texts.join(" | ")}`)
  assert.ok(texts.includes('学到'), '来源角标')
  // R8：副行 = 机器人的活状态 + 这一行能从哪里被找到（群格 / 私聊格）。
  // 群名企微不回传，所以群格退到群 id 尾 6 位（CHAT-ALPHA ⇒ …-ALPHA）。
  assert.ok(texts.some(text => text === '在线 · 群 …-ALPHA'), `副行是状态 + 地址: ${texts.join(" | ")}`)
})

test('the sub line tells the two cells apart: group, private, or neither', () => {
  const cases = [
    // 两格都认了：两句话都要在，否则「私聊那一格有没有人」在面板上又消失了。
    [botRow({ senderId: 'zhangsan', membersCount: 2 }), '在线 · 群 …-ALPHA · 私聊 zhangsan'],
    // 只认了私聊（老单聊行的形态）：群格空着，副行不能还说「群」。
    [botRow({ chatId: null, senderId: 'demo-user' }), '在线 · 私聊 demo-user'],
    // 两格都空：必须说清还在等什么，而不是「已绑定」这种什么也没说的话。
    [botRow({ chatId: null, bindingState: 'awaiting_chat' }), '在线 · 待第一次 @ 或私聊'],
    // 有了群名就用群名，不用 id 尾号。
    [botRow({ chatName: '华东巡检群' }), '在线 · 群 华东巡检群'],
  ]
  for (const [row, expected] of cases) {
    const texts = textsOf(renderShore(row))
    assert.ok(texts.includes(expected), `期望「${expected}」，实际: ${texts.join(" | ")}`)
    assert.equal(texts.join('').includes('undefined'), false)
  }
})

test('a row that was never @-ed falls back to the group state, never to blank or undefined', () => {
  for (const [row, expected] of [
    [botRow({ displayName: null, displayNameSource: null, displayNameSeen: {} }), '已入群'],
    [botRow({ displayName: null, displayNameSource: null, chatId: null, bindingState: 'awaiting_chat' }), '待认领'],
  ]) {
    const texts = textsOf(renderShore(row))
    assert.ok(texts.includes(expected), `兜底标签: ${texts.join(" | ")}`)
    assert.ok(texts.some(text => text.trim() === '· e3f9'), `兜底行也有尾 4 位: ${texts.join(" | ")}`)
    assert.equal(texts.join('').includes('undefined'), false)
    assert.equal(texts.includes('学到') || texts.includes('手填'), false, '没有名字就不该有角标')
  }
})

test('a source without a name does not wear a 学到 badge', () => {
  // 角标声称的是「这个名字是怎么来的」；没有名字时挂上去就是在说谎（Q3）。
  const texts = textsOf(renderShore(botRow({ displayName: null, displayNameSeen: {} })))
  assert.equal(texts.includes('学到'), false, `不该出现角标: ${texts.join(" | ")}`)
  assert.ok(texts.includes('已入群'), '仍然落到群状态的兜底')
})

test('a row whose session is gone says so in Chinese, not as a raw enum', () => {
  const texts = textsOf(renderShore(botRow({ bindingState: 'session_lost' })))
  assert.ok(texts.some(text => text.includes('会话已丢失')), `副行要翻译 bindingState: ${texts.join(" | ")}`)
  assert.equal(texts.join('').includes('session_lost'), false)
})

test('a hand-typed name gets the 手填 badge', () => {
  const texts = textsOf(renderShore(botRow({ displayNameSource: 'manual' })))
  assert.ok(texts.includes('手填'))
  assert.equal(texts.includes('学到'), false)
})

test('a row that was never @-ed falls back to the group state, never to blank or undefined', () => {
  for (const [row, expected] of [
    [botRow({ displayName: null, displayNameSource: null, displayNameSeen: {} }), '已入群'],
    [botRow({ displayName: null, displayNameSource: null, chatId: null, bindingState: 'awaiting_chat' }), '待认领'],
  ]) {
    const texts = textsOf(renderShore(row))
    assert.ok(texts.includes(expected), `兜底标签: ${texts.join(" | ")}`)
    assert.ok(texts.some(text => text.trim() === '· e3f9'), `兜底行也有尾 4 位: ${texts.join(" | ")}`)
    assert.equal(texts.join('').includes('undefined'), false)
    assert.equal(texts.includes('学到') || texts.includes('手填'), false, '没有名字就不该有角标')
  }
})

test('the row editor carries the name input and the 恢复自动 button', () => {
  const { BindingEditor } = loadClient()
  const tree = BindingEditor({ row: botRow(), onMutate() {}, onDelete() {} })
  const inputs = []
  const walk = node => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const item of node) walk(item); return }
    if (node.type === 'input' && node.props && node.props.value === '值班机器人') inputs.push(node)
    walk(node.children)
  }
  walk(tree)
  assert.equal(inputs.length, 1, '名字输入框要带出当前名字')
  assert.match(inputs[0].props.placeholder, /自动|学/)
  const texts = textsOf(tree)
  assert.ok(texts.includes('恢复自动'), '清空并恢复自动学习的入口')
  // 只改提示词不该把学到的名字钉成手填：名字只在人动过之后才提交。
  assert.equal(texts.join('').includes('undefined'), false)
})

// ── 平台：企微行 / 飞书行 / 老快照 ──────────────────────────────────
//
// 一张表里现在同时可能有企微行与飞书行，所以「这一行是哪家」是**逐行**的事实，
// 而且它必须是从 `/state` 那一行的三个字段读出来的（`platform` / `platformLabel`
//  / `appIdTail`），面板不推导。这里钉的就是这三个字段在场的三种情况，以及尾号
// 为什么会换：飞书行的 `botId` 是空串，照抄尾 4 位只会得到空白。

/** 一个「企微行」：`/state` 给的就是这三个字段。 */
function wecomRow(overrides = {}) {
  return botRow({ platform: 'wecom', platformLabel: '企业微信', appIdTail: null, ...overrides })
}

/** 一个「飞书行」：没有 botId，凭据是应用 id —— 面板只拿得到它的尾 6 位。 */
function feishuRow(overrides = {}) {
  return botRow({
    botId: '',
    platform: 'feishu',
    platformLabel: '飞书',
    appIdTail: 'a1b2c3',
    ...overrides,
  })
}

/** Every node in a stubbed tree whose className is exactly `className`. */
function nodesByClass(tree, className) {
  const found = []
  const visit = node => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    if (node.props && node.props.className === className) found.push(node)
    visit(node.children)
  }
  visit(tree)
  return found
}

/** Render the bot-side detail panel for one row through the shipped bundle. */
function renderDetail(row) {
  const { DetailPanel } = loadClient()
  return DetailPanel({
    sel: { side: 'bot', rowId: row.id },
    rows: [row],
    online: true,
    bridge: { beatAt: 0, uptimeMs: 0 },
    onPick() {},
    onClose() {},
    onMutate() {},
    onDelete() {},
  })
}

/** The `facts` prop of the FactGrid element inside a stubbed DetailPanel tree. */
function factsOf(tree) {
  const find = node => {
    if (node === null || node === undefined || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = find(item)
        if (hit !== null) return hit
      }
      return null
    }
    if (node.props && Array.isArray(node.props.facts)) return node.props.facts
    return find(node.children)
  }
  const facts = find(tree)
  assert.ok(Array.isArray(facts), '详情面板里没有 FactGrid')
  return new Map(facts)
}

test('a WeCom row keeps its bot-id tail and never mentions 飞书', () => {
  const tree = renderShore(wecomRow())
  const texts = textsOf(tree)
  const badge = nodesByClass(tree, 'wb-name-plat')[0]
  assert.ok(badge !== undefined, `平台角标节点要在: ${texts.join(" | ")}`)
  assert.deepEqual(badge.children, ['企业微信'], `平台角标: ${texts.join(" | ")}`)
  assert.equal(badge.props['data-platform'], 'wecom')
  // 企微行一个字都没变：尾 4 位还是那个独立节点，副行还是「状态 · 地址」。
  assert.ok(texts.some(text => text.trim() === '· e3f9'), `尾 4 位单独成节点: ${texts.join(" | ")}`)
  assert.ok(texts.some(text => text === '在线 · 群 …-ALPHA'), `副行没变: ${texts.join(" | ")}`)
  assert.equal(texts.join('').includes('飞书'), false, `企微行不该出现「飞书」: ${texts.join(" | ")}`)
})

test('a Feishu row wears 飞书 and shows the app-id tail where the bot tail would be', () => {
  const tree = renderShore(feishuRow())
  const texts = textsOf(tree)
  // 可见文本里必须有「飞书」这个角标节点本身——aria-label 里那句
  // `机器人（飞书）…` 不算数（那会让「角标丢了」也绿）。
  const badge = nodesByClass(tree, 'wb-name-plat')[0]
  assert.ok(badge !== undefined, `平台角标节点要在: ${texts.join(" | ")}`)
  assert.deepEqual(badge.children, ['飞书'], `平台角标: ${texts.join(" | ")}`)
  assert.equal(badge.props['data-platform'], 'feishu')
  assert.ok(
    ariaLabelsOf(tree).some(label => label.includes('机器人（飞书）')),
    '无障碍标签仍要念出平台（那是另一条断言，不混进可见性）',
  )
  assert.ok(texts.some(text => text.includes('…a1b2c3')), `应用 id 尾 6 位: ${texts.join(" | ")}`)
  // 飞书行没有 botId：尾 4 位那一段必须消失，而不是留一个空节点或 `undefined`。
  assert.equal(texts.some(text => text.trim() === '· e3f9'), false, `不该有企微尾号: ${texts.join(" | ")}`)
  assert.equal(texts.join('').includes('e3f9'), false, `整行都不该出现企微尾号: ${texts.join(" | ")}`)
  assert.equal(texts.join('').includes('undefined'), false)
  // 主标签的逻辑没动：还是名字 + 学到/手填角标。
  assert.ok(texts.includes('值班机器人'), `主标签还是名字: ${texts.join(" | ")}`)
  assert.ok(texts.includes('学到'), '来源角标不动')
})

test('an old snapshot with none of the three platform fields renders as 企业微信, never blank', () => {
  // 升级瞬间的第一次轮询：`/state` 那一行还没有 platform / platformLabel / appIdTail。
  const legacy = botRow()
  for (const field of ['platform', 'platformLabel', 'appIdTail']) {
    assert.equal(Object.hasOwn(legacy, field), false, `老快照不该有 ${field}`)
  }
  const texts = textsOf(renderShore(legacy))
  assert.ok(texts.includes('企业微信'), `老行按企微显示: ${texts.join(" | ")}`)
  assert.ok(texts.some(text => text.trim() === '· e3f9'), `老行还是尾 4 位: ${texts.join(" | ")}`)
  assert.equal(texts.includes('飞书'), false)
  assert.equal(texts.join('').trim() === '', false, '不能空白')
  assert.equal(texts.join('').includes('undefined'), false)
  // 三列里最要命的「什么都不显示」：角标必须真的有一个字，不是空 span。
  const badge = nodesByClass(renderShore(legacy), 'wb-name-plat')[0]
  assert.ok(badge !== undefined, '老快照也要有平台角标这个节点')
  assert.equal(badge.props['data-platform'], 'wecom')
  assert.deepEqual(badge.children, ['企业微信'])
})

test('a half-old row still names its platform: label first, then platform, then 企业微信', () => {
  // 只缺 platformLabel：按 platform 兜底。
  const noLabel = botRow({ platform: 'feishu', botId: '', appIdTail: 'a1b2c3' })
  assert.ok(textsOf(renderShore(noLabel)).includes('飞书'), 'platform 有、label 缺 ⇒ 飞书')
  // 只缺 platform：platformLabel 说了算——而且分类器（角标 / data-platform / 尾号 /
  // 凭据栏）都得跟着同一个判定走，不能角标说飞书、其余几处还当企微。
  const noPlatform = botRow({ platformLabel: '飞书', botId: '', appIdTail: 'a1b2c3' })
  const noPlatformTree = renderShore(noPlatform)
  const noPlatformTexts = textsOf(noPlatformTree)
  assert.ok(noPlatformTexts.includes('飞书'), 'label 有、platform 缺 ⇒ 飞书')
  const noPlatformBadge = nodesByClass(noPlatformTree, 'wb-name-plat')[0]
  assert.ok(noPlatformBadge !== undefined, 'label-only 行也要有平台角标')
  assert.equal(noPlatformBadge.props['data-platform'], 'feishu', '角标与 data-platform 必须说同一件事')
  assert.ok(
    noPlatformTexts.some(text => text.includes('…a1b2c3')),
    `label-only 飞书行也要显示应用尾号: ${noPlatformTexts.join(" | ")}`,
  )
  const noPlatformFields = fieldsOf(loadClient().BindingEditor({
    row: noPlatform,
    onMutate() {},
    onDelete() {},
  }))
  assert.ok(noPlatformFields.has('应用 ID'), 'label-only 飞书行的编辑表单要有应用 ID')
  assert.ok(noPlatformFields.has('应用密钥'))
  assert.equal(noPlatformFields.has('密钥'), false, '不该再长出企微那把密钥')
  // 三个都缺 ⇒ 企业微信（不是「未知」，也不是空白）。
  assert.ok(textsOf(renderShore(botRow())).includes('企业微信'), '三个都缺 ⇒ 企业微信')
})

test('an unknown platform value that hits Object.prototype never renders as a function', () => {
  // 宿主对未知平台**原样保留**（`normalizePlatform('constructor')` 还是它自己）。
  // 老快照没有 `platformLabel` 时会走 `platformName` 的兜底查表——裸对象上
  // `PLATFORM_TEXT['constructor']` 是继承函数，React 会把一个函数当文本渲染。
  // 面板会把平台值折成小写（`platformOf`），所以能撞上原型链的是这些小写同名项
  // （`toString` 折成 `tostring` 反而撞不上——真缺陷是 `constructor` / `__proto__`）。
  for (const raw of ['constructor', '__proto__']) {
    const tree = renderShore(botRow({ platform: raw, platformLabel: null, appIdTail: null }))
    const badge = nodesByClass(tree, 'wb-name-plat')[0]
    assert.ok(badge !== undefined, `${raw}: 平台角标节点要在`)
    assert.deepEqual(badge.children, [raw], `${raw}: 未知平台原样显示，而不是函数`)
    assert.equal(textsOf(tree).includes(raw), true, `${raw}: 可见文本里就是原值`)
  }
})

test('a Feishu row that has no app id yet shows the platform and no tail at all', () => {
  // 缺凭据的飞书行（宿主把它标红）：`appIdTail` 是 null。这一行不能凭空长出尾号，
  // 也不能显示 `…undefined`——宁可少一个节点。
  const tree = renderShore(feishuRow({ appIdTail: null }))
  const texts = textsOf(tree)
  assert.ok(texts.includes('飞书'), `平台角标还在: ${texts.join(" | ")}`)
  // 尾号那个**节点**整个不在了（副行里的「群 …-ALPHA」是群 id，不是尾号）。
  assert.deepEqual(nodesByClass(tree, 'wb-name-tail'), [], `没有尾号就不该有尾号节点: ${texts.join(" | ")}`)
  assert.equal(texts.join('').includes('undefined'), false)
  assert.equal(texts.join('').includes('null'), false)
})

test('a Feishu row\'s detail panel has a real title — it cannot come from botId (P1-2)', () => {
  // 飞书行的 `botId` 是**空串**（凭据是应用 id），所以标题的兜底必须问「这一行的
  // 账号是什么」。照抄 `shortBotId(row.botId)` 会渲染出一个**空标题**：一行还没学到
  // 名字的飞书行在面板上就变成一块空白（评审 2026-12-14 的变异实验：改回
  // `shortBotId` 之后整卷 281 条全绿——因为 `DetailPanel` 当时没导出，测不到）。
  const row = feishuRow({ displayName: null, displayNameSource: null, chatName: null })
  const tree = renderDetail(row)
  assert.ok(tree !== null && tree !== undefined, '详情面板没渲染出来')
  const header = nodesByClass(tree, 'wb-panel-h')[0]
  assert.ok(header !== undefined, '面板头部不见了')
  // 标题是头部第一个 span 的第一个孩子（后面那个 span 是计数，飞书行上是空串）。
  const title = header.children[0].children[0]
  assert.equal(typeof title, 'string')
  assert.notEqual(title.trim(), '', '飞书行的详情标题不许是空的')
  assert.ok(title.includes('…a1b2c3'), `标题要给应用 id 尾 6 位: ${title}`)

  // 详情 facts 也必须按「飞书行」给：应用 ID 尾号在，机器人（企微）那格不在；
  // 「群」回落成飞书自己的说明（另一个平台不回传群名）。
  const facts = factsOf(tree)
  assert.ok(facts.has('应用 ID'), `飞书行的 facts 要有应用 ID: ${[...facts.keys()].join(" / ")}`)
  assert.equal(facts.has('机器人'), false, '飞书行不该有企微那格「机器人」')
  assert.equal(facts.get('应用 ID'), '…a1b2c3', '应用 ID 那格要是尾号')
  assert.equal(facts.get('群'), '已入群（飞书事件不带群名）', '飞书行的群格兜底要说是飞书不回传群名')

  // 缺尾号时应用 ID 那格落在破折号，不是 `…undefined`。
  assert.equal(factsOf(renderDetail(feishuRow({ appIdTail: null }))).get('应用 ID'), '—')
})

test('the detail panel\'s group fallback follows the row\'s platform', () => {
  assert.equal(
    factsOf(renderDetail(wecomRow({ chatName: null }))).get('群'),
    '已入群（WeCom 不回传群名）',
    '企微行的群格兜底文案丢了',
  )
  assert.equal(
    factsOf(renderDetail(wecomRow({ chatName: null, chatId: null }))).get('群'),
    '未绑定群',
    '没群格时要说明未绑定',
  )
})

test('a reply failure reaches the panel as a red line with its reason (AC-3)', async () => {
  // 2026-12-14 复核的探针：`lastError` 原来只在「会话面板 且 sessionState === 'error'」
  // 时渲染。而「回复失败」根本走不到那一格——`settle()` 早把 `turn` 写回 `idle`
  // （面板的 `sessionState` 就是 `waiting`），`markReplyFailed` 只写 `lastError`
  // ⇒ `/state` 里有原因、**面板上一个字都没有**（群里没答复，面板也没红字）。
  //
  // 这一行**不手搓**：真的 router + 真的 state 产生它，再把 `/state` 的那一行（与
  // 浏览器拿到的 JSON 同一个形状）原样喂给面板——断的是「用户看不看得见」。
  const { state, router, injected, agent } = makeRig({
    // 消息进得来、这一轮也跑得完，只有答复发不出去。
    getBot: () => ({ send: async () => { throw new Error('bot is not in the chat') } }),
  })
  feed(router, 'b1', { headers: { req_id: 'r1' } }, groupMessage())
  await flush()
  router.handleAgentEvent('agent/inbox/claimed', { agent, message: injected[0], turn: 1 })
  router.handleAgentEvent('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal })
  await flush()
  await flush()

  const row = state.snapshot().rows[0]
  assert.equal(row.sessionState, 'waiting', '这一轮跑完了、会话是健康的——坏的只是「话没送出去」')
  // 这一行同时就是复核探针的另一半（`bot/offline + lastError`）：机器人这边
  // 也没连上，两种形状都得把原因渲染出来。
  assert.equal(row.botState, 'offline')
  assert.match(String(row.lastError), /^回复失败：bot is not in the chat/)

  // 面板：两种形状（会话 / 机器人）都得把原因写出来——用户点开哪一边都能看见。
  const { DetailPanel } = loadClient()
  for (const side of ['session', 'bot']) {
    const tree = DetailPanel({
      sel: { side, rowId: row.id },
      rows: [row],
      online: true,
      bridge: { beatAt: 0, uptimeMs: 0 },
      onPick() {},
      onClose() {},
      onMutate() {},
      onDelete() {},
    })
    const texts = textsOf(tree)
    assert.ok(
      texts.some(text => text.includes('bot is not in the chat')),
      `${side} 面板必须写出失败原因: ${texts.join(" | ")}`,
    )
    assert.equal(nodesByClass(tree, 'wb-alert').length, 1, `${side} 面板要有那格红字`)
  }
})

// ── 表单：平台切换与按平台提交 ────────────────────────────────────
//
// 上面那个桩每次渲染都从初值开始：够验「画出来是什么」，验不了「选了飞书之后变成
// 什么」。这里给每个 useState 一个槽位（按调用顺序），重渲染 = 把组件函数再调一
// 遍——正是 React 对一个组件做的事，只是不跑调度器。于是「选平台 → 字段换掉 →
// 提交」这条真流程能在 node 里走一遍，`fetch` 的请求体就是断言对象。

/** A stub React whose `useState` keeps its value between explicit re-renders. */
function loadLiveClient() {
  const slots = new Map()
  let cursor = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState(initial) {
      const slot = cursor
      cursor += 1
      if (slots.has(slot) === false) slots.set(slot, typeof initial === 'function' ? initial() : initial)
      const set = next => slots.set(slot, typeof next === 'function' ? next(slots.get(slot)) : next)
      return [slots.get(slot), set]
    },
    useEffect: () => {},
    useMemo: fn => fn(),
  }
  const client = evaluateClientBundle(react)
  const rerender = draw => {
    cursor = 0
    return draw()
  }
  return { client, rerender }
}

/** Every `label.wb-field` in a rendered tree, as `字段名 → 里面的控件`. */
function fieldsOf(tree) {
  const fields = new Map()
  const visit = node => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    if (node.type === 'label' && node.props && node.props.className === 'wb-field') {
      const kids = Array.isArray(node.children) ? node.children : [node.children]
      const key = kids.find(kid => kid && kid.type === 'span' && kid.props && kid.props.className === 'wb-field-k')
      const control = kids.find(kid => kid && (kid.type === 'input' || kid.type === 'select' || kid.type === 'textarea'))
      if (key && control) fields.set(textsOf(key).join(''), control)
    }
    visit(node.children)
  }
  visit(tree)
  return fields
}

/** The one button whose whole label is `label`. */
function buttonOf(tree, label) {
  const visit = node => {
    if (node === null || node === undefined || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const item of node) { const hit = visit(item); if (hit) return hit }
      return null
    }
    if (node.type === 'button' && textsOf(node).join('') === label) return node
    return visit(node.children)
  }
  return visit(tree)
}

/**
 * One live 「新增绑定」 form: render, type into a field by its label, pick a
 * platform, press 绑定 — and capture the body `fetch` was called with.
 */
function makeBindForm(overrides = {}) {
  const live = loadLiveClient()
  const requests = []
  const cancelled = []
  const finished = []
  const original = globalThis.fetch
  globalThis.fetch = async (path, init) => {
    const body = JSON.parse(init.body)
    requests.push({ path: String(path), body })
    return { ok: true, status: 200, json: async () => ({ ok: true, id: 'bind-new', platform: body.platform }) }
  }
  const props = {
    sessions: [{ id: SESSION, title: '巡检会话' }],
    error: null,
    onCancel: () => cancelled.push(true),
    onDone: () => finished.push(true),
    ...overrides,
  }
  let renders = 0
  const render = () => {
    renders += 1
    return live.rerender(() => live.client.BindForm(props))
  }
  return {
    render,
    requests,
    finished,
    get renders() { return renders },
    /** 填一格 / 选一项：走控件自己的 onChange，与人在浏览器里操作同一条路径。 */
    set(key, value) {
      const fields = fieldsOf(render())
      const control = fields.get(key)
      assert.ok(control, `表单里没有「${key}」这一栏：${[...fields.keys()].join(" / ")}`)
      control.props.onChange({ target: { value } })
    },
    button() {
      const button = buttonOf(render(), '绑定')
      assert.ok(button, '没有「绑定」按钮')
      return button
    },
    async submit() {
      const button = this.button()
      assert.equal(button.props.disabled, false, '表单还缺当前平台的凭据，按钮是灰的')
      const before = requests.length
      await button.props.onClick()
      assert.equal(requests.length, before + 1, '提交没有发出请求')
      return requests[requests.length - 1]
    },
    restore() {
      globalThis.fetch = original
    },
  }
}

/**
 * One live row editor (the one embedded in DetailPanel): render, type a secret,
 * press 保存 — and capture the body `fetch` was called with.
 */
function makeEditor(row) {
  const live = loadLiveClient()
  const requests = []
  const original = globalThis.fetch
  globalThis.fetch = async (path, init) => {
    requests.push({ path: String(path), body: JSON.parse(init.body) })
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  const render = () => live.rerender(() => live.client.BindingEditor({
    row,
    onMutate() {},
    onDelete() {},
  }))
  return {
    render,
    requests,
    set(key, value) {
      const fields = fieldsOf(render())
      const control = fields.get(key)
      assert.ok(control, `编辑表单里没有「${key}」这一栏：${[...fields.keys()].join(" / ")}`)
      control.props.onChange({ target: { value } })
    },
    button(label) {
      const button = buttonOf(render(), label)
      assert.ok(button, `没有「${label}」按钮`)
      return button
    },
    restore() {
      globalThis.fetch = original
    },
  }
}

test('the 新增绑定 form opens on 企业微信 with the WeCom pair of fields', () => {
  const form = makeBindForm()
  try {
    const fields = fieldsOf(form.render())
    assert.equal(fields.get('平台').props.value, 'wecom', '缺省平台是企业微信')
    assert.ok(fields.has('机器人 ID'), `企微那两栏: ${[...fields.keys()].join(" / ")}`)
    assert.ok(fields.has('密钥'))
    assert.match(fields.get('机器人 ID').props.placeholder, /aibotid|企微/)
    assert.equal(fields.has('应用 ID'), false, '企微表单里不该有飞书的栏位')
    assert.equal(fields.has('应用密钥'), false)
    const texts = textsOf(form.render())
    // 两个平台都在选项里（能选），但当前选中的是企微。
    assert.ok(texts.includes('企业微信'))
    assert.ok(texts.includes('飞书'))
  } finally {
    form.restore()
  }
})

test('picking 飞书 swaps the credential fields and really drops the WeCom values', () => {
  const form = makeBindForm()
  try {
    form.render()
    form.set('机器人 ID', 'aibFAKEBOTAAAAAAAAe3f9')
    form.set('密钥', 'wecom-secret')

    form.set('平台', 'feishu')
    const feishuFields = fieldsOf(form.render())
    assert.ok(feishuFields.has('应用 ID'), `飞书两栏: ${[...feishuFields.keys()].join(" / ")}`)
    assert.ok(feishuFields.has('应用密钥'))
    assert.equal(feishuFields.has('机器人 ID'), false, '选了飞书，企微的栏位必须消失')
    assert.equal(feishuFields.has('密钥'), false)
    assert.match(feishuFields.get('应用 ID').props.placeholder, /cli_|App ID/)
    // 切换后另一家的值真的没了：飞书那两栏是空的，不是把 botId 搬过来。
    assert.equal(feishuFields.get('应用 ID').props.value, '')
    assert.equal(feishuFields.get('应用密钥').props.value, '')

    // 反方向必须**真的先填过**：只断言「飞书那两栏是空的」，把 `switchPlatform`
    // 里清飞书的那一段（`else { setAppId(""); setAppSecret("") }`）整个删掉也全绿
    // ——因为这时飞书那两栏本来就没被填过（评审 2026-12-14 的变异实验）。
    form.set('应用 ID', 'cli_a1b2c3d4e5f6g7h8')
    form.set('应用密钥', 'feishu-app-secret')
    const filled = fieldsOf(form.render())
    assert.equal(filled.get('应用 ID').props.value, 'cli_a1b2c3d4e5f6g7h8')
    assert.equal(filled.get('应用密钥').props.value, 'feishu-app-secret')

    // 再切回企微：刚才填的 botId / 密钥也不在了（换平台 = 两边都不留旧值）。
    form.set('平台', 'wecom')
    const back = fieldsOf(form.render())
    assert.equal(back.get('机器人 ID').props.value, '')
    assert.equal(back.get('密钥').props.value, '')
    assert.equal(back.has('应用 ID'), false)

    // 再切回飞书：刚填的**应用 ID / 应用密钥**也必须没了——两个方向都要清，
    // 否则「换平台」只清一家：带着上一家的应用密钥去建企微行，宿主只会回一句
    // 跟眼前表单对不上的拒绝理由。
    form.set('平台', 'feishu')
    const roundTrip = fieldsOf(form.render())
    assert.equal(roundTrip.get('应用 ID').props.value, '', '切走再切回，应用 ID 不许还留着')
    assert.equal(roundTrip.get('应用密钥').props.value, '', '切走再切回，应用密钥不许还留着')
  } finally {
    form.restore()
  }
})

test('the 绑定 button is gated by the *current* platform\'s pair, not by any pair', () => {
  const form = makeBindForm()
  try {
    form.render()
    form.set('会话', SESSION)
    assert.equal(form.button().props.disabled, true, '企微：两把凭据都空')
    form.set('机器人 ID', 'aibFAKEBOTAAAAAAAAe3f9')
    assert.equal(form.button().props.disabled, true, '企微：只填了 ID')
    form.set('密钥', 'wecom-secret')
    assert.equal(form.button().props.disabled, false, '企微：两把齐了就能提交')

    form.set('平台', 'feishu')
    assert.equal(form.button().props.disabled, true, '飞书：企微那两把不算数')
    form.set('应用 ID', 'cli_a1b2c3d4e5f6g7h8')
    assert.equal(form.button().props.disabled, true, '飞书：只填了应用 ID')
    form.set('应用密钥', 'feishu-app-secret')
    assert.equal(form.button().props.disabled, false, '飞书：两把齐了就能提交')
  } finally {
    form.restore()
  }
})

test('the form posts only the chosen platform\'s credentials (the fetch body is the contract)', async () => {
  // 企微：请求体只有 botId / secret。
  const wecom = makeBindForm()
  try {
    wecom.render()
    wecom.set('会话', SESSION)
    wecom.set('机器人 ID', 'aibFAKEBOTAAAAAAAAe3f9')
    wecom.set('密钥', 'wecom-secret')
    const request = await wecom.submit()
    assert.equal(request.path, '/api-wecom-bridge/bind')
    assert.deepEqual(request.body, {
      sessionId: SESSION,
      platform: 'wecom',
      prompt: '',
      botId: 'aibFAKEBOTAAAAAAAAe3f9',
      secret: 'wecom-secret',
    })
    assert.equal(Object.hasOwn(request.body, 'appId'), false)
    assert.equal(Object.hasOwn(request.body, 'appSecret'), false)
    assert.equal(wecom.finished.length, 1, '成功后要通知面板刷新')
  } finally {
    wecom.restore()
  }

  // 飞书：先按企微填一遍再切过去——请求体里**不能**留下 botId / secret。
  const feishu = makeBindForm()
  try {
    feishu.render()
    feishu.set('会话', SESSION)
    feishu.set('机器人 ID', 'aibFAKEBOTAAAAAAAAe3f9')
    feishu.set('密钥', 'wecom-secret')
    feishu.set('平台', 'feishu')
    feishu.set('应用 ID', 'cli_a1b2c3d4e5f6g7h8')
    feishu.set('应用密钥', 'feishu-app-secret')
    const request = await feishu.submit()
    assert.deepEqual(request.body, {
      sessionId: SESSION,
      platform: 'feishu',
      prompt: '',
      appId: 'cli_a1b2c3d4e5f6g7h8',
      appSecret: 'feishu-app-secret',
    })
    // 这一条是这次改动的要害：带着企微的 botId 去建飞书行，宿主只会回一句
    // 「飞书的绑定缺少 应用密钥」，而人刚填的分明是机器人 ID。
    assert.equal(Object.hasOwn(request.body, 'botId'), false)
    assert.equal(Object.hasOwn(request.body, 'secret'), false)
    assert.equal(feishu.finished.length, 1)
  } finally {
    feishu.restore()
  }
})

test('the row editor talks about an app id and an app secret on a Feishu row, and stays as it was on WeCom', () => {
  const { BindingEditor } = loadClient()

  const feishuFields = fieldsOf(BindingEditor({ row: feishuRow(), onMutate() {}, onDelete() {} }))
  const appIdField = feishuFields.get('应用 ID')
  assert.ok(appIdField, `飞书行的凭据栏: ${[...feishuFields.keys()].join(" / ")}`)
  // 整串 appId 不出网，所以只能只读显示尾号（换应用 = 解绑重建这一行）。
  assert.equal(appIdField.props.readOnly, true)
  assert.equal(appIdField.props.value, '…a1b2c3')
  const appSecretField = feishuFields.get('应用密钥')
  assert.ok(appSecretField, '换密钥的入口就是这一栏')
  assert.equal(appSecretField.props.type, 'password')
  assert.match(appSecretField.props.placeholder, /换密钥|留空/)
  assert.equal(feishuFields.has('密钥'), false, '飞书行不该有企微那把「密钥」')

  // 企微行保持现状：一栏「密钥」，没有飞书那两栏，占位符也没变。
  const wecomFields = fieldsOf(BindingEditor({ row: wecomRow(), onMutate() {}, onDelete() {} }))
  assert.ok(wecomFields.has('密钥'))
  assert.equal(wecomFields.get('密钥').props.placeholder, '不改就留空')
  assert.equal(wecomFields.has('应用 ID'), false)
  assert.equal(wecomFields.has('应用密钥'), false)
})

test('typing one field renders the bind form once (the assertion message is not a second render)', () => {
  const form = makeBindForm()
  try {
    form.render()
    const before = form.renders
    form.set('会话', SESSION)
    assert.equal(form.renders - before, 1, 'set() 只该渲染一次；兜底文案不许急切地再渲染一遍')
  } finally {
    form.restore()
  }
})

test('the row editor submits appSecret on a Feishu row and secret on a WeCom row', async () => {
  const feishu = makeEditor(feishuRow())
  try {
    feishu.render()
    feishu.set('应用密钥', 'new-app-secret')
    const save = feishu.button('保存')
    assert.equal(save.props.disabled, false)
    const before = feishu.requests.length
    await save.props.onClick()
    assert.equal(feishu.requests.length, before + 1, '保存必须真的发出请求')
    const request = feishu.requests.at(-1)
    assert.equal(request.path, '/api-wecom-bridge/update')
    assert.deepEqual(request.body, { id: 'b1', prompt: 'p', appSecret: 'new-app-secret' })
    assert.equal(Object.hasOwn(request.body, 'secret'), false, '飞书行不许把应用密钥塞进 secret 字段')
  } finally {
    feishu.restore()
  }

  const wecom = makeEditor(wecomRow())
  try {
    wecom.render()
    wecom.set('密钥', 'new-wecom-secret')
    const save = wecom.button('保存')
    const before = wecom.requests.length
    await save.props.onClick()
    assert.equal(wecom.requests.length, before + 1, '保存必须真的发出请求')
    const request = wecom.requests.at(-1)
    assert.deepEqual(request.body, { id: 'b1', prompt: 'p', secret: 'new-wecom-secret' })
    assert.equal(Object.hasOwn(request.body, 'appSecret'), false, '企微行不许把密钥塞进 appSecret 字段')
  } finally {
    wecom.restore()
  }
})

test('guide card closes the guide tab after opening the bridge tab (DSH 0.3)', () => {
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useMemo: fn => fn(),
  }
  const client = evaluateClientBundle(react)
  const calls = []
  const tab = {
    actions: {
      openTab: (kind, options) => calls.push(['openTab', kind, options]),
      close: () => calls.push(['close']),
    },
  }
  const tree = client.WecomBridgeGuideCard({
      title: '机器人桥',
      description: '描述',
      kind: 'sun-botbridge',
    useTabInfo: () => ({ tab }),
  })
  assert.equal(tree.type, 'button')
  tree.props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
      ['openTab', 'sun-botbridge', { replaceTab: true }],
    ['close'],
  ])
})
