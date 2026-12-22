import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_PROMPT,
  MAX_QUEUE,
  MEMBERS_LIMIT,
  SEEN_LIMIT,
  TURN_TIMEOUT_MS,
  buildInjectedText,
  createBridgeState,
  fixedPreamble,
  incomingLabel,
  normalizeMemberList,
  renderEditable,
  HEARTBEAT_MS,
} from '../lib/host/state.js'

test('constants match the PRD defaults', () => {
  assert.equal(MAX_QUEUE, 10)
  assert.equal(TURN_TIMEOUT_MS, 10 * 60 * 1000)
  assert.equal(HEARTBEAT_MS, 1000)
  assert.equal(DEFAULT_PROMPT, 'Markdown 直答，≤500 字，结论先说。')
})

test('empty state has an empty table and a live bridge', () => {
  const state = createBridgeState({})
  const snapshot = state.snapshot()
  assert.equal(snapshot.rows.length, 0)
  assert.equal(snapshot.summary.bindings, 0)
  assert.equal(snapshot.summary.errors, 0)
  assert.equal(snapshot.bridge.online, true)
  assert.equal(snapshot.demo, false)
})

test('demo state exercises all three session colours independently', () => {
  const snapshot = createBridgeState({ demo: true }).snapshot()
  assert.equal(snapshot.rows.length, 3)
  assert.deepEqual(snapshot.rows.map(row => row.sessionState), ['running', 'waiting', 'error'])
  assert.deepEqual(snapshot.rows.map(row => row.botState), ['online', 'online', 'offline'])
  // The error row's bot is offline, but that is coincidence: the mid column is
  // computed from the heartbeat alone, never from a row.
  assert.equal(snapshot.summary.errors, 1)
  // A running row carries a queue depth, the idle ones do not.
  assert.equal(snapshot.rows[0].queueDepth, 3)
  assert.equal(snapshot.rows[1].queueDepth, 0)
})

test('the snapshot never carries credentials', () => {
  const state = createBridgeState({ demo: true })
  state.setBindings([{
    id: 'x',
    sessionId: 'aaaaaaaa-0000-4000-8000-000000000000',
    botId: 'bot-x',
    secret: 'SUPER-SECRET-VALUE',
    chatId: 'chat-x',
    chatName: '群',
    prompt: DEFAULT_PROMPT,
    state: 'active',
    turn: 'waiting',
    queueDepth: 0,
    createdAt: Date.now(),
  }])
  const wire = JSON.stringify(state.snapshot())
  assert.equal(wire.includes('SUPER-SECRET-VALUE'), false)
  assert.equal(wire.includes('secret'), false)
})

test('heartbeat advances on tick and start() is idempotent', () => {
  const state = createBridgeState({})
  const first = state.snapshot().bridge.beatAt
  const dispose = state.start()
  // start() twice must not stack timers.
  const disposeAgain = state.start()
  state.tick()
  assert.ok(state.snapshot().bridge.beatAt >= first)
  dispose()
  disposeAgain()
})

test('a lost session reads as an error, not as idle', () => {
  const state = createBridgeState({})
  state.setBindings([{
    id: 'y',
    sessionId: 'bbbbbbbb-0000-4000-8000-000000000000',
    botId: 'bot-y',
    state: 'session_lost',
    turn: 'waiting',
    queueDepth: 0,
    createdAt: Date.now(),
  }])
  assert.equal(state.snapshot().rows[0].sessionState, 'error')
})

test('an awaiting_chat binding is offline until the group is captured', () => {
  const state = createBridgeState({})
  state.setBindings([{
    id: 'z',
    sessionId: 'cccccccc-0000-4000-8000-000000000000',
    botId: 'bot-z',
    state: 'awaiting_chat',
    chatId: null,
    turn: 'waiting',
    queueDepth: 0,
    createdAt: Date.now(),
  }])
  const row = state.snapshot().rows[0]
  assert.equal(row.bindingState, 'awaiting_chat')
  assert.equal(row.chatName, null)
  assert.equal(row.botState, 'offline')
})

test('the fixed preamble cannot be suppressed by the editable segment', () => {
  const text = buildInjectedText(
    { prompt: '' },
    { chatName: '巡检群', sender: '张三', text: '磁盘满了' },
    { defaultPrompt: DEFAULT_PROMPT },
  )
  assert.ok(text.startsWith(fixedPreamble('巡检群', '张三')))
  assert.ok(text.includes('磁盘满了'))
  assert.ok(text.includes('—— 群消息 ——'))
  // Empty override falls back to the global default rather than dropping it.
  assert.ok(text.includes(DEFAULT_PROMPT))
})

test('per-binding prompt wins over the default and placeholders render', () => {
  const text = buildInjectedText(
    { prompt: '你是{群名}的值班员，对 {发送人} 说话要简短。' },
    { chatName: '华南值班群', sender: '李四', text: 'cpu 高了' },
    { defaultPrompt: DEFAULT_PROMPT },
  )
  assert.ok(text.includes('你是华南值班群的值班员，对 李四 说话要简短。'))
  assert.equal(text.includes(DEFAULT_PROMPT), false)
})

test('an unknown placeholder survives instead of blanking the prompt', () => {
  assert.equal(renderEditable('保留 {未知} 原样', { chatName: 'g', sender: 's' }), '保留 {未知} 原样')
})

test('the attachment hint is appended after the group text, not instead of it', () => {
  const text = buildInjectedText(
    { prompt: 'p' },
    { chatName: '巡检群', sender: '张三', text: '看这张图', attachmentHint: '\n[附件已保存：attachments/1.png]' },
    { defaultPrompt: DEFAULT_PROMPT },
  )
  assert.ok(text.endsWith('看这张图\n[附件已保存：attachments/1.png]'))
})

test('a quoted message sits above the body and is marked as a quote', () => {
  const text = buildInjectedText(
    { prompt: 'p' },
    { chatName: '巡检群', sender: '张三', text: '这个怎么处理', quoteText: '磁盘 /var 满了\n第二行' },
    { defaultPrompt: DEFAULT_PROMPT },
  )
  // 位置和标记都有意义：不标成引用，模型会把旧消息当成这次刚发生的事。
  assert.ok(
    text.includes('—— 群消息 ——\n[引用了一条消息]\n> 磁盘 /var 满了\n> 第二行\n\n这个怎么处理'),
    text,
  )
  // 没有引用时一个字都不多出来。
  const bare = buildInjectedText({ prompt: 'p' }, { chatName: 'g', sender: 's', text: '你好' }, {})
  assert.equal(bare.includes('[引用了一条消息]'), false)
})

// ── msgid 环形表（P6-A） ─────────────────────────────────────────

test('rememberMsgId keeps a bounded ring per row and ignores repeats', () => {
  const store = createBridgeState({})
  store.loadPersisted({ bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1' }] })

  assert.equal(store.rememberMsgId('nope', 'm1'), false, '未知行不创建记录')
  assert.equal(store.rememberMsgId('b1', ''), false)
  assert.equal(store.rememberMsgId('b1', 'm1'), true)
  assert.equal(store.rememberMsgId('b1', 'm1'), false, '重复不入环')

  for (let i = 0; i < SEEN_LIMIT + 5; i += 1) store.rememberMsgId('b1', `x${i}`)
  const ring = store.getBinding('b1').recentMsgIds
  assert.equal(ring.length, SEEN_LIMIT)
  assert.equal(ring.at(-1), `x${SEEN_LIMIT + 4}`)
  // 最老的被挤出去了，留下的正好是最近 N 条。
  assert.equal(ring.includes('m1'), false)
})

test('the msgid ring round-trips but never reaches the panel', () => {
  const store = createBridgeState({})
  store.loadPersisted({ bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1', recentMsgIds: ['m1', 'm2'] }] })
  assert.deepEqual(store.toPersisted()[0].recentMsgIds, ['m1', 'm2'])
  assert.equal(JSON.stringify(store.snapshot()).includes('recentMsgIds'), false)

  const restored = createBridgeState({})
  restored.loadPersisted({ bindings: store.toPersisted() })
  assert.deepEqual(restored.getBinding('b1').recentMsgIds, ['m1', 'm2'])
})

test('a state file without the msgid field still loads (old files keep working)', () => {
  const store = createBridgeState({})
  // 模拟 P5 写出来的老文件：没有 recentMsgIds 这个字段。
  const count = store.loadPersisted({ bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1', chatId: 'c1' }] })
  assert.equal(count, 1)
  assert.deepEqual(store.getBinding('b1').recentMsgIds, [])
  // 垃圾字段也只当空，不判文件坏。
  const garbage = createBridgeState({})
  garbage.loadPersisted({ bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1', recentMsgIds: ['ok', 42, '', 'ok'] }] })
  assert.deepEqual(garbage.getBinding('b1').recentMsgIds, ['ok'])
})

// ── 单聊（12-04 回流） ───────────────────────────────────────────

test('a single chat is named by its peer, and the preamble stops calling it a group', () => {
  const label = incomingLabel({ chatName: null, chatId: 'demo-user', chatType: 'single' }, 'demo-user', 'single')
  assert.equal(label, '单聊 demo-user')

  const text = buildInjectedText(
    { prompt: 'p' },
    { chatName: label, chatType: 'single', sender: 'demo-user', text: '在吗' },
    {},
  )
  assert.ok(text.includes('来自企业微信这个单聊'), text)
  assert.equal(text.includes('未知群'), false, text)
  assert.ok(text.includes('—— 单聊消息 ——'), 'the body heading must match the chat kind')
  assert.equal(text.includes('群消息'), false, text)
})

test('a group message is still called a group', () => {
  const label = incomingLabel({ chatName: '巡检群', chatType: 'group' }, 'CHAT-1', 'group')
  assert.equal(label, '巡检群')
  const text = buildInjectedText(
    { prompt: 'p' },
    { chatName: label, chatType: 'group', sender: '张三', text: '磁盘满了' },
    {},
  )
  assert.ok(text.includes('来自企业微信群「巡检群」'), text)
  assert.ok(text.includes('—— 群消息 ——'))
})

test('the chat kind comes from the frame, not from guessing on chatId', () => {
  // 两种会话的 chatId 都是非空字符串：没有 chatType 时不能自称单聊。
  assert.equal(incomingLabel({ chatName: null, chatId: 'CHAT-1' }, 'CHAT-1'), '')
  // 帧给了 chatType 就用它，哪怕绑定行上还是旧值。
  assert.equal(incomingLabel({ chatName: '巡检群' }, 'u1', 'single'), '单聊 u1')
  // 长 userid 截断，避免把一整串 id 塞进提示词。
  assert.equal(incomingLabel({}, 'a-very-long-userid-123', 'single'), '单聊 a-very-l…')
})

test('the single-chat claim survives a restart', () => {
  const store = createBridgeState({})
  store.loadPersisted({ bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1' }] })
  store.patchBinding('b1', { senderId: 'lisi', state: 'active' })

  const persisted = store.toPersisted()[0]
  assert.equal(persisted.senderId, 'lisi')
  // `chatType` 不落盘：会话类型是逐帧事实，写进行里就成了第二份真相。
  assert.equal('chatType' in persisted, false)

  const restored = createBridgeState({})
  restored.loadPersisted({ bindings: store.toPersisted() })
  const binding = restored.getBinding('b1')
  assert.equal(binding.senderId, 'lisi')
  // 私聊那一格是唯一地址：群格空着，重启后行仍然是 active。
  assert.equal(binding.chatId, null)
  assert.equal(binding.state, 'active')
  // 重启后提示词仍认得出这是单聊——靠的是入站帧的 chatType，不是行上的旧值。
  assert.equal(incomingLabel(binding, 'lisi', 'single'), '单聊 lisi')
})

test('a state file without senderId/chatType still loads (old single-chat rows)', () => {
  const store = createBridgeState({})
  const count = store.loadPersisted({ bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1', chatId: 'lisi' }] })
  assert.equal(count, 1)
  assert.equal(store.getBinding('b1').senderId, null)
  assert.equal(store.getBinding('b1').chatType, null)
  // 老行没有 chatType：入站帧带着 chatType 时照样能认出来。
  assert.equal(incomingLabel(store.getBinding('b1'), 'lisi', 'single'), '单聊 lisi')
})

test('a bogus chatType is dropped instead of being persisted', () => {
  const store = createBridgeState({})
  store.loadPersisted({ bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1', chatType: 'group-chat', senderId: '  ' }] })
  assert.equal(store.getBinding('b1').chatType, null)
  assert.equal(store.getBinding('b1').senderId, null)
})

// ── 两格地址 + 成员名单（12-05 双通道） ───────────────────────────

test('both address cells round-trip through the state file', () => {
  const store = createBridgeState({})
  store.loadPersisted({ bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1' }] })
  store.patchBinding('b1', {
    chatId: 'wrCnGroupId',
    senderId: 'zhangsan',
    members: ['zhangsan', 'lisi'],
    state: 'active',
  })

  const durable = store.toPersisted()[0]
  assert.equal(durable.chatId, 'wrCnGroupId')
  assert.equal(durable.senderId, 'zhangsan')
  assert.deepEqual(durable.members, ['zhangsan', 'lisi'])

  // 走一遍真的 JSON：state.json 是文本，不是内存对象。
  const restored = createBridgeState({})
  restored.loadPersisted(JSON.parse(JSON.stringify({ bindings: [durable] })))
  const binding = restored.getBinding('b1')
  assert.equal(binding.chatId, 'wrCnGroupId')
  assert.equal(binding.senderId, 'zhangsan')
  assert.deepEqual(binding.members, ['zhangsan', 'lisi'])
  assert.equal(binding.state, 'active')
})

test('the panel sees the two cells but never the member ids', () => {
  const store = createBridgeState({})
  store.loadPersisted({ bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1', chatId: 'wrCnGroupId', senderId: 'zhangsan', members: ['zhangsan', 'lisi'] }] })
  const row = store.snapshot().rows[0]
  assert.equal(row.chatId, 'wrCnGroupId')
  assert.equal(row.senderId, 'zhangsan')
  assert.equal(row.membersCount, 2)
  // 名单只回答「谁能私聊」，不是给人看的通信录：别人的 userid 不出网。
  assert.equal(JSON.stringify(store.snapshot()).includes('lisi'), false)
})

test('either cell alone is enough for active; two empty cells are awaiting_chat', () => {
  const store = createBridgeState({})
  store.loadPersisted({
    bindings: [
      { id: 'private', sessionId: 's1', botId: 'bot1', chatId: null, senderId: 'demo-user' },
      { id: 'group', sessionId: 's2', botId: 'bot2', chatId: 'wrCnGroupId', senderId: null },
      { id: 'empty', sessionId: 's3', botId: 'bot3' },
    ],
  })
  assert.deepEqual(
    store.snapshot().rows.map(row => row.bindingState),
    ['active', 'active', 'awaiting_chat'],
  )
  assert.equal(store.snapshot().rows[0].chatId, null)
  assert.equal(store.snapshot().rows[2].senderId, null)
})

test('a row whose two cells hold the same id keeps only the private one', () => {
  const store = createBridgeState({})
  store.loadPersisted({ bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1', chatId: 'lisi', senderId: 'lisi' }] })
  // 老的单聊认领把 userid 同时写进了两格：群格那一份必须让位，否则那一行会被
  // 当成「已经认了群」，第一条真正的群消息反而被丢掉。
  assert.equal(store.getBinding('b1').chatId, null)
  assert.equal(store.getBinding('b1').senderId, 'lisi')
})

test("chatType 'single' migrates the old row immediately on load", () => {
  const store = createBridgeState({})
  store.loadPersisted({
    bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1', chatId: 'demo-user', chatType: 'single' }],
  })
  const binding = store.getBinding('b1')
  assert.equal(binding.senderId, 'demo-user')
  assert.equal(binding.chatId, null)
  assert.equal(binding.state, 'active')
  // 迁移判定用完就丢：新的文件里不再有 chatType。
  assert.equal('chatType' in store.toPersisted()[0], false)
})

test('the member list is trimmed, de-duplicated (last position wins) and capped', () => {
  assert.equal(MEMBERS_LIMIT, 50)
  assert.deepEqual(normalizeMemberList(['a', 'b', 'a']), ['b', 'a'])
  assert.deepEqual(normalizeMemberList([' a ', '', 'b', null, 7]), ['a', 'b', '7'])
  assert.deepEqual(normalizeMemberList('not-a-list'), [])

  const many = Array.from({ length: 60 }, (_, index) => `u${index}`)
  const capped = normalizeMemberList(many)
  assert.equal(capped.length, MEMBERS_LIMIT)
  // 挤掉的是最久没 @ 的那些，最近 50 个原序留下。
  assert.deepEqual(capped, many.slice(10))

  // 手改过的文件也走同一条清洗：上界不会被顶开。
  const store = createBridgeState({})
  store.loadPersisted({ bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1', members: [...many, 'u59'] }] })
  const members = store.getBinding('b1').members
  assert.equal(members.length, MEMBERS_LIMIT)
  assert.equal(members.at(-1), 'u59')
})

test('a state file without members still loads (old files keep working)', () => {
  const store = createBridgeState({})
  const count = store.loadPersisted({ bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1', chatId: 'c1' }] })
  assert.equal(count, 1)
  assert.deepEqual(store.getBinding('b1').members, [])
  // 类型不对也只当空，不判文件坏（否则用户删掉的行会从 YAML 种子里复活）。
  const garbage = createBridgeState({})
  garbage.loadPersisted({ bindings: [{ id: 'b1', sessionId: 's1', botId: 'bot1', members: 'nope' }] })
  assert.deepEqual(garbage.getBinding('b1').members, [])
})

// ── 平台（12-14 飞书）：老文件兼容、校验、不泄漏 ────────────────────

/**
 * 一份**改造前**的 `state.json`：只有企微那两把凭据，没有 `platform`。
 * 这是 AC-1 的样本——线上每一台已经跑起来的机器上都是这个形状。
 */
const OLD_STATE_FILE = {
  version: 1,
  savedAt: 1733000000000,
  bindings: [
    {
      id: 'bind-old',
      sessionId: 's-old',
      sessionTitle: '华东-现场',
      botId: 'aib-old-bot',
      secret: 'wecom-secret-value',
      chatId: 'wrCnOldGroup',
      chatName: '华东巡检群',
      senderId: 'zhangsan',
      members: ['zhangsan'],
      prompt: '你是值班员。',
      displayName: '华东巡检助手',
      displayNameSource: 'learned',
      displayNameSeen: { 华东巡检助手: 2 },
      createdAt: 1732000000000,
      recentMsgIds: ['OLD-1'],
    },
  ],
  settings: { defaultPrompt: '默认提示词', promptByBotId: { 'aib-old-bot': '你是值班员。' } },
}

test('an old state file with no platform field loads every row as wecom (AC-1)', () => {
  const store = createBridgeState({})
  // 走一遍真的 JSON：state.json 是文本，不是内存对象。
  const count = store.loadPersisted(JSON.parse(JSON.stringify(OLD_STATE_FILE)))
  assert.equal(count, 1)

  const binding = store.getBinding('bind-old')
  assert.equal(binding.platform, 'wecom')
  // 老字段一个都没丢：两格地址、成员名单、名字、去重环、提示词全在。
  assert.equal(binding.botId, 'aib-old-bot')
  assert.equal(binding.secret, 'wecom-secret-value')
  assert.equal(binding.chatId, 'wrCnOldGroup')
  assert.equal(binding.senderId, 'zhangsan')
  assert.deepEqual(binding.members, ['zhangsan'])
  assert.equal(binding.displayName, '华东巡检助手')
  assert.deepEqual(binding.recentMsgIds, ['OLD-1'])
  assert.equal(binding.prompt, '你是值班员。')

  // 面板第一次轮询就要显示「企业微信」，不是空列（design §8）。
  const row = store.snapshot().rows[0]
  assert.equal(row.platform, 'wecom')
  assert.equal(row.platformLabel, '企业微信')
  assert.equal(row.appIdTail, null)
  assert.equal(row.lastError, null, '老文件不该因为少一个 platform 字段就被判成红行')
})

test('platform is written back explicitly, so the file explains itself', () => {
  const store = createBridgeState({})
  store.loadPersisted(JSON.parse(JSON.stringify(OLD_STATE_FILE)))
  // 老行写回时补上 `platform`（缺省也显式落），人打开文件就知道这一行是哪一家。
  assert.equal(store.toPersisted()[0].platform, 'wecom')
  assert.equal(store.toPersisted()[0].appId, '')

  const mixed = createBridgeState({})
  mixed.loadPersisted({
    bindings: [
      { id: 'w', sessionId: 's1', botId: 'bot1', secret: 'k' },
      { id: 'f', sessionId: 's2', platform: 'feishu', appId: 'cli_abc123456789', appSecret: 'fs' },
    ],
  })
  assert.deepEqual(mixed.toPersisted().map(row => row.platform), ['wecom', 'feishu'])
  assert.deepEqual(mixed.toPersisted().map(row => row.appId), ['', 'cli_abc123456789'])
  // 飞书的第二把凭据与企微的 secret 一样必须写回：只写平台和 appId，重启后
  // 每一行飞书都会以「缺少 应用密钥」变红，而旧断言全绿。
  assert.deepEqual(mixed.toPersisted().map(row => row.appSecret), ['', 'fs'])
  // 两对凭据各自留在自己那一行：飞书行不该凭空多出一个 botId 的值。
  assert.deepEqual(mixed.toPersisted().map(row => row.botId), ['bot1', ''])
  // 真的走一遍 JSON（state.json 是文本）：appSecret 写回后必须还能读回来。
  const reloaded = createBridgeState({})
  reloaded.loadPersisted(JSON.parse(JSON.stringify({ bindings: mixed.toPersisted() })))
  assert.equal(reloaded.getBinding('f').appSecret, 'fs')
  assert.equal(reloaded.snapshot().rows.find(row => row.id === 'f').lastError, null)
})

test('a feishu row is not dropped for having no botId, and shows its app id tail', () => {
  const store = createBridgeState({})
  const count = store.loadPersisted({
    bindings: [
      { id: 'f', sessionId: 's2', platform: 'feishu', appId: 'cli_abc123456789', appSecret: 'fs' },
      // 企微行没有 botId 仍然是「配置里手滑多写的一行」，照旧丢掉。
      { id: 'w', sessionId: 's3', secret: 'k' },
    ],
  })
  assert.equal(count, 1)
  const row = store.snapshot().rows[0]
  assert.equal(row.platform, 'feishu')
  assert.equal(row.platformLabel, '飞书')
  // 面板副行显示尾 6 位（与企微显示 botId 尾 4 位同一个思路）。
  assert.equal(row.appIdTail, '456789')
  assert.equal(row.botId, '')
  assert.equal(row.lastError, null)
})

test('an unknown platform or missing credentials is a red row that is not silently gone', () => {
  const store = createBridgeState({})
  store.loadPersisted({
    bindings: [
      { id: 'weird', sessionId: 's1', platform: 'telegram', botId: 'bot1', secret: 'k' },
      { id: 'no-secret', sessionId: 's2', platform: 'feishu', appId: 'cli_abc123456789' },
      { id: 'no-app', sessionId: 's3', platform: 'feishu' },
      { id: 'typed-label', sessionId: 's4', platform: '飞书', botId: 'bot1', secret: 'k' },
      // 未知平台 + 两把账号 id 都是空的（人只写了中文平台名和一把密钥）：
      // 这一行既不可连也不该被静默抹掉——它就是需要人看一眼的那种坏行。
      { id: 'bare-label', sessionId: 's5', platform: '飞书', appSecret: 'k' },
    ],
  })
  const rows = store.snapshot().rows
  assert.equal(rows.length, 5, '坏行要留在表里，人才看得见要去改什么')

  assert.equal(rows[0].platform, 'telegram')
  assert.match(rows[0].lastError, /不认识的平台「telegram」：只支持 企业微信\(wecom\) \/ 飞书\(feishu\)/)
  // 「飞书」是中文名，不是白名单里的值：照实标红，并且把原文保留下来。
  assert.equal(rows[3].platform, '飞书')
  assert.match(rows[3].lastError, /不认识的平台「飞书」/)
  assert.equal(rows[1].platform, 'feishu')
  assert.match(rows[1].lastError, /飞书的绑定缺少 应用密钥/)
  assert.match(rows[2].lastError, /飞书的绑定缺少 应用 ID 或 应用密钥/)
  assert.equal(rows[4].id, 'bare-label')
  assert.equal(rows[4].platform, '飞书')
  assert.match(rows[4].lastError, /不认识的平台「飞书」/)
  // 落盘投影里也不能丢：下一次 persist() 写回时它会永远消失。
  assert.ok(store.toPersisted().some(row => row.id === 'bare-label'))
  // 平台未知的行走不到建连，所以它永远是离线（红），而不是假装连上了。
  for (const row of rows) assert.equal(row.botState, 'offline')
})

test('the red line is recomputed, so fixing the credentials clears it', () => {
  const store = createBridgeState({})
  store.loadPersisted({ bindings: [{ id: 'f', sessionId: 's1', platform: 'feishu', appId: 'cli_1' }] })
  assert.match(store.snapshot().rows[0].lastError, /缺少 应用密钥/)
  // 凭据补上（面板的 update 走的就是 patchBinding）：红字立刻消失，不用重启。
  store.patchBinding('f', { appSecret: 'now-i-have-it' })
  assert.equal(store.snapshot().rows[0].lastError, null)
})

test('the snapshot never carries secret or appSecret (AC-7)', () => {
  const store = createBridgeState({})
  store.loadPersisted({
    bindings: [
      { id: 'w', sessionId: 's1', botId: 'bot1', secret: 'WECOM-SECRET-VALUE' },
      { id: 'f', sessionId: 's2', platform: 'feishu', appId: 'cli_abc123456789', appSecret: 'FEISHU-SECRET-VALUE' },
      // 缺凭据的行会把「缺少 应用密钥」写进 lastError：那句话里也不许出现字段名。
      { id: 'broken', sessionId: 's3', platform: 'feishu', appId: 'cli_x' },
    ],
  })
  const wire = JSON.stringify(store.snapshot())
  assert.equal(wire.includes('WECOM-SECRET-VALUE'), false)
  assert.equal(wire.includes('FEISHU-SECRET-VALUE'), false)
  assert.equal(wire.includes('secret'), false, wire)
  assert.equal(wire.includes('appSecret'), false, wire)
  // 尾号是**结论**，不是凭据：飞书行只给 appId 的最后 6 位。
  assert.equal(wire.includes('cli_abc123456789'), false)
})

test('the injected preamble names the platform the message came from', () => {
  const base = { prompt: 'p' }
  const incoming = { chatName: '巡检群', chatType: 'group', sender: '张三', text: '磁盘满了' }
  const wecom = buildInjectedText({ ...base }, incoming, {})
  const feishu = buildInjectedText({ ...base, platform: 'feishu' }, incoming, {})
  assert.ok(wecom.includes('下面这条来自企业微信群「巡检群」'), wecom)
  assert.ok(feishu.includes('下面这条来自飞书群「巡检群」'), feishu)
  // 缺省（没有 platform 字段的老行）仍然念企业微信。
  assert.equal(buildInjectedText({ ...base, platform: undefined }, incoming, {}), wecom)
})
