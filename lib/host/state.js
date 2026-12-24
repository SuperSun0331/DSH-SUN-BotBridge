/**
 * The bridge's single source of truth for "what does the table look like".
 *
 * Everything the panel renders is derived here from `bindings` plus the live
 * per-row facts. The panel never infers one column's colour from another
 * column's state — `sessionState`, `bridge.online` and `botState` are computed
 * independently, which is the whole point of the three-column table (PRD R4/R5).
 *
 * This module holds no I/O. The heartbeat timer and the bot sockets are started
 * by `runtime.js`; the HTTP layer only reads `snapshot()`.
 *
 * 平台（`platform`）也是在这一层定性的：一行到底是企微还是飞书、它缺不缺凭据，
 * 都是**行的静态事实**（`platformErrorOf`），不是某个进程此刻的判断。所以它不
 * 落盘成 `lastError`，而是每次出快照现算——补上凭据、改对平台名之后红字立刻
 * 消失，不需要重启。
 */
import {
  DEFAULT_PLATFORM,
  credentialsFor,
  isKnownPlatform,
  missingCredentialsText,
  normalizePlatform,
  platformLabel,
  unknownPlatformText,
} from './platform/index.js'


/** How often the host-side heartbeat is refreshed. The panel judges staleness. */
export const HEARTBEAT_MS = 1000

/** Queue cap per binding (PRD 待定-1). */
export const MAX_QUEUE = 10

/**
 * 每行记住多少条已处理过的 `msgid`（PRD R6 幂等）。
 *
 * 200 是「够用且不至于把 state.json 撑大」的折中：企微重投的窗口远短于 200 条
 * 消息，而 200 条 × 约 40 字符 ≈ 8KB/行，20 行也还在几十 KB。
 */
export const SEEN_LIMIT = 200

/**
 * 一行绑定最多记几个「在群里 @ 过机器人」的成员。
 *
 * 这份名单只回答一个问题：**这个人能不能私聊机器人**（准入）。它跟着群消息
 * 白送、不需要人去企微抄 userid，所以它是一份流水，不是群通信录——50 个足够
 * 覆盖一个值班群的全部成员，再多就是 `state.json` 里一段没人读的 id 长龙。
 * 超出时挤掉最久没 @ 的那一个（名单顺序就是最近顺序）。
 */
export const MEMBERS_LIMIT = 50

/**
 * 名字候选表最多记几个不同的名字（PRD Q1 投票）。
 *
 * 8 够装下「误学的一个 @别人 + 机器人改名 + 群里被 @ 的几个人名」，再多就不是
 * 名字候选而是一段正文了。超出时丢票数最少的（并列丢最早见到的）。
 */
export const NAME_CANDIDATE_LIMIT = 8

/**
 * 学到的名字最长多少个字符。
 *
 * 企微显示名远短于此；超过就不是名字，而是正文被误当成了名字（比如 `@` 后面
 * 跟了一整句话）。截断而不是丢弃，是因为名字本身仍然可用。
 */
export const DISPLAY_NAME_MAX = 40

/**
 * Per-turn timeout (PRD 待定-2): 10 minutes.
 * 企微 caps how long a single streamed reply may stay open.
 */
export const TURN_TIMEOUT_MS = 10 * 60 * 1000

/**
 * The default *editable* segment (D22). The user can change this per bot.
 */
export const DEFAULT_PROMPT = 'Markdown 直答，≤500 字，结论先说。'

/**
 * 一条入站消息在注入提示词里怎么称呼它来的会话。
 *
 * 单聊没有 `chatName`，也不能借用绑定行的群名（那会让模型把私聊当成群聊）；
 * 但只写「未知群」同样是在说谎。这里按 `chatId`（单聊时就是对方 userid）造一个
 * 可辨认的标签——够模型知道「这是私聊」，也够人回看时分辨是谁。
 *
 * 群聊/单聊必须由调用方从**入站帧**给（`chatType`），不能拿 `chatId` 反推：
 * 两者都是非空字符串，反推只能靠猜。行上的 `chatType` 只是**老文件**的兜底
 * （那时帧里没有这个字段），帧说得出话时一律以帧为准：一行现在同时有群与私聊，
 * 行级类型已经不成立了，让它压过帧就会把群消息念成单聊。
 *
 * @param {any} binding
 * @param {string} chatId - 入站帧的 chatId；单聊时是 `from.userid`
 * @param {'single' | 'group'} [chatType] - 入站帧的会话类型
 * @returns {string}
 */
export function incomingLabel(binding, chatId, chatType) {
  const single = chatType === undefined
    ? binding?.chatType === 'single'
    : chatType === 'single'
  if (single) {
    const id = typeof chatId === 'string' ? chatId : ''
    return `单聊 ${id === '' ? '未知' : (id.length > 12 ? `${id.slice(0, 8)}…` : id)}`
  }
  return binding?.chatName || ''
}

/**
 * The *fixed* segment (D23/D25). It describes what the bridge itself does, so it
 * is a constant rather than configuration: letting a user edit "your answer will
 * be posted back to this group" would make the prompt lie about the bridge's
 * behaviour, which does not change when the text does.
 *
 * 平台名字也在这句里（`企业微信` / `飞书`）：模型必须知道它现在是在哪儿说话，
 * 否则「帮我在群里回一句」会被它按另一家的习惯理解（PRD AC-2 的「平台标识」）。
 * 缺省仍是企业微信，所以老调用方与老断言一个字都不用改。
 *
 * @param {string} chatName - the group the message came from (or a `单聊 …` label).
 * @param {string} sender - the sender's display name.
 * @param {'single' | 'group'} [chatType] - when known, it wins over the label text.
 * @param {string} [platform] - `wecom` | `feishu`
 * @returns {string} the leading line of every injected message.
 */
export function fixedPreamble(chatName, sender, chatType, platform = DEFAULT_PLATFORM) {
  if (normalizePlatform(platform) === 'mail') {
    return `下面这条来自邮件（主题「${chatName || '无主题'}」），发件人 ${sender || '未知'}。你的回答会原样发回给发件人。`
  }
  const isSingle = chatType === 'single' || (typeof chatName === 'string' && chatName.startsWith('单聊'))
  const target = isSingle ? '这个单聊' : `群「${chatName || '未知群'}」`
  return `下面这条来自${platformLabel(platform)}${target}，发送人 ${sender || '未知'}。你的回答会被原样发回去。`
}

/**
 * Substitute the two supported placeholders. Unknown placeholders are left
 * untouched on purpose (PRD 待确认-2): a typo must not blank the prompt out.
 *
 * @param {string} template
 * @param {{ chatName?: string, sender?: string }} vars
 * @returns {string}
 */
export function renderEditable(template, vars) {
  const text = typeof template === 'string' ? template : ''
  return text
    .replace(/\{群名\}/g, vars.chatName || '')
    .replace(/\{发送人\}/g, vars.sender || '')
}

/**
 * Compose the one user message that is injected into the bound session.
 *
 * @param {{ prompt?: string }} binding
 * @param {{ chatName?: string, sender?: string, text: string, quoteText?: string,
 *   attachmentHint?: string }} incoming
 * @param {{ defaultPrompt?: string }} settings
 */
export function buildInjectedText(binding, incoming, settings) {
  const editable = renderEditable(binding?.prompt || settings?.defaultPrompt || DEFAULT_PROMPT, incoming)
  const lines = [fixedPreamble(incoming.chatName, incoming.sender, incoming.chatType, binding?.platform)]
  if (editable.trim() !== '') lines.push(editable)
  const body = `${incoming.text || ''}${incoming.attachmentHint || ''}`
  const heading = normalizePlatform(binding?.platform) === 'mail'
    ? '—— 邮件消息 ——'
    : (incoming.chatType === 'single' ? '—— 单聊消息 ——' : '—— 群消息 ——')
  lines.push('', heading, `${quoteBlock(incoming.quoteText)}${body}`)
  return lines.join('\n')
}

/**
 * 主动推送该发到哪一格：**私聊优先，群兜底**。
 *
 * 顺序是安全决定的，不是偏好决定的。群是公开场合，推错一格就不可撤回：n8n 的
 * 邮件分诊结果、agent 生成的文件，一旦落进群里，收不回来。所以「有人」的时候
 * 一定发给人；只有这一行没有私聊格（纯群绑定，也是改造前唯一的形态）才发群。
 *
 * 有本回合来源（`pending.chatId`）时它最高优先：那是"这次该回哪"的确切答案，
 * 群里问的问题不该因为这一行也有私聊格就跑到私聊去。
 *
 * 两处（`router` 的主动发文件、`n8n` 的 `/push`）共用这一个函数：同一条优先级
 * 写两遍，迟早会漂成两种行为（2026-12-05 复核 F9）。
 *
 * @param {any} binding
 * @param {any} [pending] - 本回合的运行时记录，可能没有
 * @returns {string} 空串 = 两格都没有地址
 */
export function resolvePushTarget(binding, pending) {
  const fromTurn = typeof pending?.chatId === 'string' ? pending.chatId.trim() : ''
  if (fromTurn !== '') return fromTurn
  const peer = typeof binding?.senderId === 'string' ? binding.senderId.trim() : ''
  if (peer !== '') return peer
  return typeof binding?.chatId === 'string' ? binding.chatId.trim() : ''
}

/**
 * 引用块：被引用那条消息的文字，放在正文**之前**、用 `>` 标出来。
 *
 * 标出来是必须的：不标，模型会把那段旧消息当成用户这次说的话（「磁盘满了」
 * 会被当成刚发生的事实，而不是「他在问我他贴的那句话」）。放在前面是因为
 * 人看聊天记录也是先看到被引用的那条。
 *
 * @param {unknown} quoteText
 * @returns {string} 没有引用就是空串
 */
function quoteBlock(quoteText) {
  const text = typeof quoteText === 'string' ? quoteText.trim() : ''
  if (text === '') return ''
  const quoted = text
    .split('\n')
    .map(line => `> ${line}`.trimEnd())
    .join('\n')
  return `[引用了一条消息]\n${quoted}\n\n`
}

/**
 * @typedef {'running' | 'waiting' | 'error' | 'unknown'} SessionState
 * @typedef {'online' | 'offline'} BotState
 */

/**
 * Rows used only when the plugin runs with `config.demo`.
 *
 * `platform` + 两把凭据都要写：平台缺省值虽然会自动落到 `wecom`，但**凭据不是**
 * ——`platformErrorOf` 是纯函数，「没有 secret」在任何模式下都等于「这一行连不上」。
 * demo 表演的是「一切正常」的样子，所以这里给它一个不会被使用的占位值；demo 模式
 * 从不写盘，也就没有「假密钥被存下来」这回事。
 */
function demoBindings() {
  return [
    {
      id: 'demo-a3f2',
      sessionId: 'a3f2c1d4-0000-4000-8000-000000000001',
      sessionTitle: '华东-现场',
      platform: 'wecom',
      botId: 'demo-bot-1',
      secret: 'demo-secret-not-used',
      chatId: 'demo-chat-1',
      chatName: '华东巡检群',
      // demo 也把两格演出来：这一行群与私聊都认了（面板副行会写「私聊 zhangsan」），
      // 下面两行对照着演「群 + 有成员但还没人私聊」和「群 + 成员名单还空着」。
      senderId: 'zhangsan',
      members: ['zhangsan', 'lisi'],
      prompt: DEFAULT_PROMPT,
      state: 'active',
      turn: 'running',
      queueDepth: 3,
      botState: 'online',
      // demo 也把三种名字形态演出来：学到的（带票数）、手填的、还没有的。
      displayName: '华东巡检助手',
      displayNameSource: 'learned',
      displayNameSeen: { 华东巡检助手: 3 },
      displayNameUpdatedAt: Date.now() - 3_600_000,
      createdAt: Date.now() - 86_400_000,
    },
    {
      id: 'demo-b71c',
      sessionId: 'b71ce2f5-0000-4000-8000-000000000002',
      sessionTitle: '华南-现场',
      platform: 'wecom',
      botId: 'demo-bot-2',
      secret: 'demo-secret-not-used',
      chatId: 'demo-chat-2',
      chatName: '华南值班群',
      senderId: null,
      members: ['wangwu'],
      prompt: DEFAULT_PROMPT,
      state: 'active',
      turn: 'waiting',
      queueDepth: 0,
      botState: 'online',
      displayName: '华南值班小助',
      displayNameSource: 'manual',
      displayNameSeen: {},
      displayNameUpdatedAt: Date.now() - 7_200_000,
      createdAt: Date.now() - 43_200_000,
    },
    {
      id: 'demo-c9d0',
      sessionId: 'c9d0a3b6-0000-4000-8000-000000000003',
      sessionTitle: '测试日志',
      platform: 'wecom',
      botId: 'demo-bot-3',
      secret: 'demo-secret-not-used',
      chatId: 'demo-chat-3',
      chatName: '测试群',
      senderId: null,
      members: [],
      prompt: '你是日志分析助手。先给结论，再给证据。',
      state: 'active',
      turn: 'error',
      queueDepth: 0,
      lastError: '上一轮运行失败：模型调用超时',
      botState: 'offline',
      displayName: null,
      displayNameSource: null,
      displayNameSeen: {},
      displayNameUpdatedAt: null,
      createdAt: Date.now() - 3_600_000,
    },
  ]
}

/**
 * 读出落盘的 msgid 环形表。
 *
 * 老文件没有这个字段 ⇒ 空数组；字段类型不对也当空数组。**不能**因为一个新字段
 * 就判定文件坏了——那会把 P5「文件存在就以文件为准」变成「文件稍有陌生就回退
 * 到 YAML 种子」，用户删掉的行会复活。
 *
 * @param {unknown} value
 * @returns {string[]} 旧 → 新
 */
function normalizeMsgIds(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const msgid = item.trim()
    if (msgid === '' || out.includes(msgid)) continue
    out.push(msgid)
  }
  return out.length > SEEN_LIMIT ? out.slice(out.length - SEEN_LIMIT) : out
}

/**
 * 清洗一行落盘的「群成员」名单（私聊准入用）。
 *
 * 三件事：每项转成去掉首尾空白的字符串、去重、只留最近 {@link MEMBERS_LIMIT}
 * 项。去重保留**最后**出现的位置（`['a','b','a']` ⇒ `['b','a']`）——顺序就是
 * 「最近 @ 过」的顺序，将来挤掉最旧的那一项要挤对。
 *
 * `null` / `undefined` 当空洞跳过，而不是交给 `String()` 变成 `"null"` 这种谁也
 * 对不上的假成员：假成员不但永远匹配不到人，还会让「名单为空」的兜底以为
 * 「已经有人了」（见 router 的防死锁规则）。
 *
 * 老文件没有这个字段 ⇒ 空数组。和 `recentMsgIds` 同一条规矩：**不能**因为一个
 * 新字段就判定文件坏了，否则用户删掉的行会从 YAML 种子里复活。
 *
 * @param {unknown} value
 * @returns {string[]} 旧 → 新
 */
export function normalizeMemberList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (item === null || item === undefined) continue
    const member = String(item).trim()
    if (member === '') continue
    const seen = out.indexOf(member)
    if (seen >= 0) out.splice(seen, 1)
    out.push(member)
  }
  return out.length > MEMBERS_LIMIT ? out.slice(out.length - MEMBERS_LIMIT) : out
}

/**
 * 一条候选名字的清洗。
 *
 * 去掉首尾空白与控制字符，截到 {@link DISPLAY_NAME_MAX} 个字符（按码点截，不会
 * 把一个 emoji 劈成两半）。空串表示「没有名字」，不是「名字是空串」。
 *
 * @param {unknown} value
 * @returns {string}
 */
function cleanName(value) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (text === '') return ''
  const chars = Array.from(text)
  return chars.length > DISPLAY_NAME_MAX ? chars.slice(0, DISPLAY_NAME_MAX).join('') : text
}

/**
 * 读出一行落盘的票数表。
 *
 * 键是名字、值是票数。**键的顺序就是最近见到的顺序**（投票时先删旧键再插到末尾），
 * 「并列取最近」只需取最后一个最大值，不必再存一份时间戳。
 *
 * 老文件没有这个字段 ⇒ 空表；类型不对也当空表。和 `recentMsgIds` 同一条规矩：
 * **不能**因为一个新字段就判定文件坏了，否则用户删掉的行会从 YAML 种子里复活。
 *
 * 对象用 `Object.create(null)`：世界里真的存在叫 `__proto__` 的名字，普通对象
 * 会让 `seen[name] = n` 去改原型而不是记票。
 *
 * @param {unknown} value
 * @returns {Record<string, number>}
 */
function normalizeNameSeen(value) {
  const out = Object.create(null)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [key, count] of Object.entries(value)) {
    const name = cleanName(key)
    if (name === '') continue
    const votes = Number.isInteger(count) && count > 0 ? count : 0
    if (votes === 0) continue
    // 清洗后可能两个键重名（比如只有空白差异），取较大的票数，不叠加。
    out[name] = Math.max(out[name] || 0, votes)
  }
  return capNameSeen(out)
}

/**
 * 候选表超过 {@link NAME_CANDIDATE_LIMIT} 时丢掉票数最少的；并列丢最早见到的
 * （键顺序最靠前 = 最早）。原地修改并返回同一个对象。
 *
 * @param {Record<string, number>} seen
 * @returns {Record<string, number>}
 */
function capNameSeen(seen, lastSeen = null) {
  const names = Object.keys(seen)
  while (names.length > NAME_CANDIDATE_LIMIT) {
    let victim = names[0]
    for (const name of names) {
      const count = Number(seen[name])
      const victimCount = Number(seen[victim])
      if (count < victimCount) victim = name
      else if (count === victimCount && victim === lastSeen && name !== lastSeen) victim = name
    }
    if (victim === undefined) break
    delete seen[victim]
    names.splice(names.indexOf(victim), 1)
  }
  return seen
}

/**
 * 记一票，并把这个名字记为「最近见到」。
 *
 * 最近顺序**不能**只靠键顺序：`[[OwnPropertyKeys]]` 会把 `"123"` 这类真整数键排到
 * 最前面，`JSON.stringify` 还会再排一次，于是 `delete` + 重插挪不动它——纯数字的
 * 显示名会让「并列取最近」和「并列淘汰最早」同时失效。所以最近值单独存一个字段
 * （`displayNameLastSeen`），键顺序只当老文件没有那个字段时的兜底。
 *
 * @param {Record<string, number>} seen
 * @param {string} name
 * @returns {Record<string, number>} 新表，调用方的旧对象不被改
 */
function voteName(seen, name) {
  const next = Object.assign(Object.create(null), seen)
  const count = Number(next[name]) > 0 ? Number(next[name]) + 1 : 1
  delete next[name]
  next[name] = count
  return capNameSeen(next, name)
}

/**
 * 生效值 = 票数最高的名字；并列取最近见到的。
 *
 * @param {Record<string, number>} seen
 * @param {string | null} [lastSeen] - 老文件没有这个字段时，退回键顺序取最后一个
 * @returns {string} `''` 表示还没有任何候选
 */
function pickName(seen, lastSeen = null) {
  const entries = Object.entries(seen).filter(([, count]) => Number(count) > 0)
  if (entries.length === 0) return ''
  const best = Math.max(...entries.map(([, count]) => Number(count)))
  const leaders = entries.filter(([, count]) => Number(count) === best).map(([name]) => name)
  if (typeof lastSeen === 'string' && leaders.includes(lastSeen)) return lastSeen
  return leaders[leaders.length - 1]
}

/**
 * 这一行到底能不能建连：`null` = 可以，字符串 = 红字的原因。
 *
 * 为什么是**函数**而不是加载时写进 `lastError` 的一次性判定：
 *
 * - 这是行的**静态事实**（platform 是什么、两把凭据在不在），不是「本进程此刻
 *   怎么想」，所以它不该落盘，也不该被重启/心跳覆盖（`lastError` 是进程判断，
 *   每次出快照都可能被别的回调改掉）；
 * - 面板上「补上 secret 之后红字要消失」必须是立刻的：现算就不存在陈旧的错误。
 *
 * 未知平台与缺凭据分开说：前者是人填错了名字（`feishu` 写成 `飞书`），后者是
 * 还没填完——两种情况下一步动作完全不同，日志里也要能分清。
 *
 * @param {any} binding
 * @returns {string | null}
 */
export function platformErrorOf(binding) {
  const raw = typeof binding?.platform === 'string' ? binding.platform.trim() : ''
  if (raw !== '' && !isKnownPlatform(raw)) return unknownPlatformText(raw)
  const platform = normalizePlatform(raw)
  const missing = missingCredentialsText(platform, credentialsFor(platform, binding))
  return missing === '' ? null : `${platformLabel(platform)}的绑定${missing}`
}

/**
 * Turn one stored entry into a row.
 *
 * The same normalizer reads `config.bindings` and the persisted state file, so
 * a row means the same thing whichever way it arrived. A row with **neither**
 * address starts in `awaiting_chat`: the group id is learned from the first
 * group message rather than typed in by hand (PRD D18), and the single-chat
 * address from the first private message of an admitted member.
 *
 * 平台在这里落地：没有 `platform` 字段的老文件一律按 `wecom`（AC-1），值不在
 * 白名单里则**保留原样**（面板要能显示人到底填了什么），能不能连由
 * {@link platformErrorOf} 判。
 *
 * @param {any} entry
 * @param {number} index
 * @param {string} defaultPrompt
 */
function normalizeBinding(entry, index, defaultPrompt) {
  if (entry === null || typeof entry !== 'object') return null
  const sessionId = typeof entry.sessionId === 'string' ? entry.sessionId.trim() : ''
  const botId = typeof entry.botId === 'string' ? entry.botId.trim() : ''
  const appId = typeof entry.appId === 'string' ? entry.appId.trim() : ''
  // 老 `state.json` 没有 `platform`（甚至连这个键都没听过）：一律 wecom（AC-1）。
  // 大小写与空白在这里折平，` Feishu ` 是同一个人手打的，不该变成一行红字。
  const platform = typeof entry.platform === 'string' && entry.platform.trim() !== ''
    ? normalizePlatform(entry.platform)
    : DEFAULT_PLATFORM
  if (sessionId === '') return null
  // 老规矩：企微行没有机器人 id 就不是一条绑定（配置里手滑多写的一行）。
  // 飞书行**不这么判**：缺 appId 是一行要标红的绑定，不是一次手滑——「不静默
  // 掉线」在这里的意思就是让它出现在表里，由 {@link platformErrorOf} 说缺什么。
  if (platform === 'wecom' && botId === '') return null
  // 未知平台的行**即使两把账号 id 都是空的也要保留**：`platformErrorOf` 会说清它
  // 哪里不对（AC-5「坏行要留在表里」），删掉它是数据丢失而不是清洗。

  // 两格地址：群 id 与私聊对方 userid，各自独立、互不覆盖（design「两格语义」）。
  // 以前只有 `chatId` 一格，单聊认领还得把它一起写掉，于是谁先说话谁赢。
  let chatId = typeof entry.chatId === 'string' && entry.chatId.trim() !== '' ? entry.chatId.trim() : null
  let senderId = typeof entry.senderId === 'string' && entry.senderId.trim() !== '' ? entry.senderId.trim() : null

  // 老文件的两条迁移（design「老文件迁移表」），顺序固定。它们只认无歧义的
  // 形状：企微的群 id 与 userid 都是普通字符串，猜 id 格式一定会猜错。
  //
  // a) 老的「单聊行」把对方的 userid 存在 `chatId` 里，`chatType` 是那时的类型
  //    标记。这是唯一能证明「这一行的 chatId 其实是人」的证据。
  if (entry.chatType === 'single' && senderId === null && chatId !== null) {
    senderId = chatId
    chatId = null
  }
  // b) 两格同值 ⇒ 群格那一份是多余的：老的单聊认领把 userid 同时写进了两格。
  if (chatId !== null && senderId !== null && chatId === senderId) chatId = null

  // 名字（R1/R4）：手填值原样保留；否则用落盘的生效值，再不行就从票表里选一个。
  // 老文件三个字段都没有 ⇒ `null` / `{}`，按「还没学到」处理——不是坏文件。
  const displayNameSeen = normalizeNameSeen(entry.displayNameSeen)
  const manualName = entry.displayNameSource === 'manual' ? cleanName(entry.displayName) : ''
  const lastSeen = cleanName(entry.displayNameLastSeen) || null
  const learnedName = manualName !== ''
    ? manualName
    : cleanName(entry.displayName) || pickName(displayNameSeen, lastSeen)

  return {
    id: typeof entry.id === 'string' && entry.id.trim() !== '' ? entry.id.trim() : `bind-${index + 1}`,
    assetId: typeof entry.assetId === 'string' ? entry.assetId.trim() : '',
    sessionId,
    sessionTitle: typeof entry.sessionTitle === 'string' ? entry.sessionTitle : '',
    // 平台是这一行最外层的身份：同一张表里两家并存（AC-5），所以它必须挨着 id
    // 放，读代码的人第一眼就知道这一行的 botId 是不是有意义。
    platform,
    botId,
    secret: typeof entry.secret === 'string' ? entry.secret.trim() : '',
    // 飞书的凭据与企微二选一（一个自建应用 = 一个机器人）。
    appId,
    appSecret: typeof entry.appSecret === 'string' ? entry.appSecret.trim() : '',
    // Mail rows carry mailbox credentials and transport settings, flat like the
    // bot credentials above so credentialsFor('mail') can slice them directly.
    email: typeof entry.email === 'string' ? entry.email.trim() : '',
    password: typeof entry.password === 'string' ? entry.password.trim() : '',
    imapHost: typeof entry.imapHost === 'string' ? entry.imapHost.trim() : '',
    imapPort: Number.isFinite(Number(entry.imapPort)) ? Number(entry.imapPort) : 0,
    imapSecurity: typeof entry.imapSecurity === 'string' ? entry.imapSecurity.trim() : '',
    smtpHost: typeof entry.smtpHost === 'string' ? entry.smtpHost.trim() : '',
    smtpPortSsl: Number.isFinite(Number(entry.smtpPortSsl)) ? Number(entry.smtpPortSsl) : 0,
    smtpPortStarttls: Number.isFinite(Number(entry.smtpPortStarttls)) ? Number(entry.smtpPortStarttls) : 0,
    dailySendLimit: Number.isFinite(Number(entry.dailySendLimit)) ? Number(entry.dailySendLimit) : 100,
    chatId,
    chatName: typeof entry.chatName === 'string' && entry.chatName.trim() !== '' ? entry.chatName.trim() : null,
    // 私聊那一格的地址（对方的 userid）。它只由单聊帧写，群帧永远不碰它。
    senderId,
    // 会话类型只在**老文件**里出现：迁移判定（上面 a）与提示词兜底还要用它，
    // 但它已经不是行的事实——一行现在可以同时是群与私聊，类型是逐帧的。
    chatType: entry.chatType === 'single' || entry.chatType === 'group' ? entry.chatType : null,
    // 在群里 @ 过机器人的成员：私聊准入就看这份名单（上界 {@link MEMBERS_LIMIT}）。
    members: normalizeMemberList(entry.members),
    prompt: typeof entry.prompt === 'string' && entry.prompt.trim() !== '' ? entry.prompt : defaultPrompt,
    // 名字是标签（不是身份）：`displayName` 是面板读的生效值，`displayNameSource`
    // 说明它是 `learned`（从 @ 消息投票得到）还是 `manual`（人手填的），
    // `displayNameSeen` 是票数表（自愈与改名都靠它），`displayNameLastSeen` 记最近
    // 投过的名字（并列与淘汰要看它，纯数字名不能靠键顺序），`displayNameUpdatedAt`
    // 是生效值上一次变化的时间。五个字段都必须在白名单里，否则落盘再读就没了。
    displayName: learnedName === '' ? null : learnedName,
    displayNameSource: learnedName === '' ? null : (manualName !== '' ? 'manual' : 'learned'),
    displayNameSeen,
    displayNameLastSeen: lastSeen !== null && Number(displayNameSeen[lastSeen]) > 0 ? lastSeen : null,
    displayNameUpdatedAt: Number.isFinite(entry.displayNameUpdatedAt) && entry.displayNameUpdatedAt > 0
      ? Number(entry.displayNameUpdatedAt)
      : null,
    // 任一格有地址就算认过了；两格都空才是 `awaiting_chat`（design 契约 3）。
    state: chatId !== null || senderId !== null ? 'active' : 'awaiting_chat',
    turn: 'idle',
    queueDepth: 0,
    botState: 'offline',
    lastError: null,
    createdAt: Date.now(),
    // 已处理过的 msgid（旧 → 新）。跨重启去重就靠这一列，见 design §4.1/D26。
    recentMsgIds: normalizeMsgIds(entry.recentMsgIds),
  }
}

/**
 * Create the bridge state container.
 *
 * @param {object} config - the plugin's `config` section from the profile patch.
 */
export function createBridgeState(config = {}) {
  const startedAt = Date.now()
  const demo = config.demo === true

  /** @type {{ defaultPrompt: string, promptByBotId: Record<string, string> }} */
  const settings = {
    defaultPrompt: typeof config.defaultPrompt === 'string' && config.defaultPrompt.trim() !== ''
      ? config.defaultPrompt
      : DEFAULT_PROMPT,
    promptByBotId: {},
  }

  /** @type {any[]} */
  let bindings
  if (demo) {
    bindings = demoBindings()
  } else {
    bindings = (Array.isArray(config.bindings) ? config.bindings : [])
      .map((entry, index) => normalizeBinding(entry, index, settings.defaultPrompt))
      .filter(entry => entry !== null)
  }

  let beatAt = Date.now()
  /** @type {ReturnType<typeof setInterval> | null} */
  let timer = null
  /**
   * Where the durable copy lives and how the last write went. Filled in by
   * `runtime.js`; kept here only so the panel can show it (a silently failing
   * save is the one failure the user could otherwise never see).
   *
   * @type {{ path: string, savedAt: number, error: string | null } | null}
   */
  let persistence = null

  /**
   * Narrow one binding into the wire shape the panel consumes. Written out
   * explicitly instead of spreading so a stray internal field (credentials,
   * socket objects) can never reach the browser.
   */
  function toRow(binding) {
    const sessionState = binding.state === 'session_lost'
      ? 'error'
      : (binding.turn === 'running' || binding.turn === 'error' ? binding.turn : 'waiting')
    const platform = normalizePlatform(binding.platform)
    return {
      id: binding.id,
      assetId: typeof binding.assetId === 'string' && binding.assetId !== '' ? binding.assetId : null,
      // 面板的「平台」角标与副行（飞书显示 appId 尾号，企微显示 botId 尾号）。
      // 只给结论与尾号：`appId` 本身在飞书里不算秘密，但一行只显示尾号更省地方，
      // 也顺手挡住「把整个 id 抄进截图」这件事。**凭据（secret/appSecret）永不
      // 出网**（AC-7）。
      platform,
      platformLabel: platformLabel(platform),
      appIdTail: platform === 'feishu' && typeof binding.appId === 'string' && binding.appId !== ''
        ? binding.appId.slice(-6)
        : null,
      sessionId: binding.sessionId,
      sessionTitle: binding.sessionTitle || binding.sessionId.replace(/^session-/, '').slice(0, 8),
      sessionState,
      queueDepth: Number.isInteger(binding.queueDepth) ? binding.queueDepth : 0,
      botId: binding.botId,
      email: typeof binding.email === 'string' && binding.email !== '' ? binding.email : null,
      chatId: binding.chatId || null,
      chatName: binding.chatName || null,
      // 私聊那一格的地址（对方的 userid）与成员名单的**长度**。名单本身不出网：
      // 它只回答「谁可以私聊」，面板要的是「这一行有没有人、几个人」，不是一串
      // 别人的 userid 被搬进浏览器（design 契约 4）。
      senderId: binding.senderId || null,
      membersCount: Array.isArray(binding.members) ? binding.members.length : 0,
      bindingState: binding.state,
      botState: binding.botState === 'online' ? 'online' : 'offline',
      // 进程的判决（`lastError`）优先，其次是这一行的静态毛病（未知平台 / 缺凭据）。
      // 两条都是红字，但来源不同：前者会随重连消失，后者要人去改配置。
      lastError: binding.lastError || platformErrorOf(binding) || null,
      prompt: typeof binding.prompt === 'string' ? binding.prompt : '',
      // 名字只用于**标签**（Q2/Q3）：主标签 + 来源角标。它不进提示词模板，也不参与
      // 任何路由判定；`null` 表示还没学到，面板自己兜底文案（R3）。
      displayName: typeof binding.displayName === 'string' && binding.displayName !== ''
        ? binding.displayName
        : null,
      displayNameSource: binding.displayNameSource === 'manual' || binding.displayNameSource === 'learned'
        ? binding.displayNameSource
        : null,
      displayNameSeen: binding.displayNameSeen !== null && typeof binding.displayNameSeen === 'object'
        ? { ...binding.displayNameSeen }
        : {},
      displayNameUpdatedAt: Number.isFinite(binding.displayNameUpdatedAt) ? binding.displayNameUpdatedAt : null,
      lastActiveAt: binding.lastActiveAt || binding.createdAt || 0,
    }
  }

  const api = {
    /** @returns {any[]} a copy; callers must not mutate the store. */
    listBindings() {
      return bindings.map(binding => ({ ...binding }))
    },

    /** @param {string} id */
    getBinding(id) {
      return bindings.find(binding => binding.id === id)
    },

    /** @param {any[]} next */
    setBindings(next) {
      bindings = Array.isArray(next) ? next : []
    },

    /**
     * Merge fields into one binding. Unknown ids are ignored rather than
     * created: rows are only born from config or `/bind`.
     *
     * @param {string} id
     * @param {Record<string, unknown>} patch
     * @returns {boolean} whether the row existed
     */
    patchBinding(id, patch) {
      const binding = bindings.find(item => item.id === id)
      if (binding === undefined) return false
      if (patch !== null && typeof patch === 'object') Object.assign(binding, patch)
      return true
    },

    /** @param {any} binding */
    addBinding(binding) {
      bindings.push(binding)
      return binding
    },

    /**
     * @param {string} id
     * @returns {any | null} the removed row, or `null` when there was none
     */
    removeBinding(id) {
      const index = bindings.findIndex(item => item.id === id)
      if (index < 0) return null
      return bindings.splice(index, 1)[0]
    },

    /**
     * The durable projection of the table.
     *
     * Written out field by field on purpose: `turn`, `queueDepth`, `botState`
     * and `lastError` are verdicts about *this process*, and persisting them
     * would resurrect yesterday's red row as if it were today's fact.
     *
     * `recentMsgIds` 是例外——它记的是「这条消息已经跑完」（外部事实），
     * 跨重启仍然成立，所以必须落盘；它不会出现在面板快照里。
     *
     * 两格地址与成员名单是同一类例外：它们是**别人做过什么**（谁 @ 过、谁私聊过），
     * 不是这个进程怎么想，所以一并落盘。
     *
     * @returns {any[]}
     */
    toPersisted() {
      return bindings.map(binding => ({
        id: binding.id,
        assetId: binding.assetId || '',
        sessionId: binding.sessionId,
        sessionTitle: binding.sessionTitle || '',
        // 平台显式落盘（哪怕缺省值也要写）：文件是给人看的，一行 `"platform":
        // "wecom"` 比「这一行为什么没有 platform」省一次解释。未知值原样写回，
        // 人改错的名字不该被我们悄悄抹掉。
        platform: typeof binding.platform === 'string' && binding.platform !== ''
          ? binding.platform
          : DEFAULT_PLATFORM,
        botId: binding.botId || '',
        secret: binding.secret || '',
        appId: binding.appId || '',
        appSecret: binding.appSecret || '',
        email: binding.email || '',
        password: binding.password || '',
        imapHost: binding.imapHost || '',
        imapPort: binding.imapPort || 0,
        imapSecurity: binding.imapSecurity || '',
        smtpHost: binding.smtpHost || '',
        smtpPortSsl: binding.smtpPortSsl || 0,
        smtpPortStarttls: binding.smtpPortStarttls || 0,
        dailySendLimit: binding.dailySendLimit || 100,
        chatId: binding.chatId || null,
        chatName: binding.chatName || null,
        // 两格地址都是外部事实（哪个群 @ 过、哪个人私聊过），跨重启仍然成立：
        // 不落盘的话每次重启都要重新认领一次，私聊那一格尤其——它背后是准入。
        senderId: binding.senderId || null,
        // 成员名单同样只能靠群消息积累：不落盘等于重启后把所有已准入的人重新
        // 关在门外，而「谁在群里 @ 过」这件事已经过去了，补不回来。
        members: normalizeMemberList(binding.members),
        // `chatType` 不落盘：会话类型是**逐帧**的事实（每条入站帧自己带着），
        // 写进行里就成了第二份真相，而一行现在可以同时是群与私聊。
        prompt: binding.prompt || '',
        // 名字是外部事实（群里真的这么 @ 过 / 人手真的这么填过），跨重启仍然成立，
        // 所以必须落盘：`systemctl restart` 之后名字还在（R1）。四个字段一起写，
        // 读回来才既知道生效值，又知道它是怎么来的、还投过谁。
        displayName: binding.displayName || null,
        displayNameSource: binding.displayNameSource === 'manual' || binding.displayNameSource === 'learned'
          ? binding.displayNameSource
          : null,
        displayNameSeen: binding.displayNameSeen !== null && typeof binding.displayNameSeen === 'object'
          ? { ...binding.displayNameSeen }
          : {},
        displayNameLastSeen: typeof binding.displayNameLastSeen === 'string' && binding.displayNameLastSeen !== ''
          ? binding.displayNameLastSeen
          : null,
        displayNameUpdatedAt: Number.isFinite(binding.displayNameUpdatedAt) ? binding.displayNameUpdatedAt : null,
        createdAt: binding.createdAt || Date.now(),
        recentMsgIds: Array.isArray(binding.recentMsgIds)
          ? binding.recentMsgIds.slice(-SEEN_LIMIT)
          : [],
      }))
    },

    /**
     * Replace the table from the state file.
     *
     * @param {any} data - the parsed file.
     * @returns {number} how many rows were loaded.
     */
    loadPersisted(data) {
      const stored = Array.isArray(data?.bindings) ? data.bindings : []
      bindings = stored
        .map((entry, index) => normalizeBinding(entry, index, settings.defaultPrompt))
        .filter(entry => entry !== null)

      const saved = data?.settings
      if (saved !== null && typeof saved === 'object') {
        if (typeof saved.defaultPrompt === 'string' && saved.defaultPrompt.trim() !== '') {
          settings.defaultPrompt = saved.defaultPrompt
        }
        const byBot = saved.promptByBotId
        if (byBot !== null && typeof byBot === 'object' && !Array.isArray(byBot)) {
          for (const [botId, prompt] of Object.entries(byBot)) {
            if (typeof prompt === 'string' && prompt.trim() !== '') settings.promptByBotId[botId] = prompt
          }
        }
      }
      return bindings.length
    },

    /** @param {string} botId @param {string} prompt */
    rememberPrompt(botId, prompt) {
      if (typeof botId !== 'string' || botId === '') return
      if (typeof prompt !== 'string' || prompt.trim() === '') return
      settings.promptByBotId[botId] = prompt
    },

    /**
     * 记一次「@ 显示名」的票（PRD Q1 = 投票）。
     *
     * 一票就生效：第一次被 @ 之后面板立刻有名字可看（R1），而不是等票数攒够。
     * 之后票数更高的名字自动取代它——企微是否会把「@ 别人」的群消息也投给 bot
     * 尚未实测，这条自愈路径就是为那个未知准备的；并列时取最近一次见到的，
     * 所以连续两次「@不同的人」不会卡在第一个上。
     *
     * 手填值（`displayNameSource: 'manual'`）原地不动，票也不记：人工优先（R4）。
     *
     * @param {string} id
     * @param {string} rawName - `@` 后面那一串（ingest 只给了第一个词）
     * @returns {{ ok: boolean, changed: boolean, from: string | null, to: string | null, reason?: string }}
     *   `changed` 为 `true` 时调用方应写一条日志并落盘。
     */
    learnDisplayName(id, rawName) {
      const binding = bindings.find(item => item.id === id)
      if (binding === undefined) return { ok: false, changed: false, from: null, to: null, reason: 'unknown' }

      const from = typeof binding.displayName === 'string' && binding.displayName !== ''
        ? binding.displayName
        : null
      const name = cleanName(rawName)
      if (name === '') return { ok: false, changed: false, from, to: from, reason: 'empty' }
      if (binding.displayNameSource === 'manual') {
        return { ok: false, changed: false, from, to: from, reason: 'manual' }
      }

      binding.displayNameSeen = voteName(normalizeNameSeen(binding.displayNameSeen), name)
      binding.displayNameLastSeen = name
      const effective = pickName(binding.displayNameSeen, binding.displayNameLastSeen)
      const to = effective === '' ? null : effective
      const changed = to !== from
      if (changed) {
        binding.displayName = to
        binding.displayNameSource = to === null ? null : 'learned'
        binding.displayNameUpdatedAt = Date.now()
      }
      return { ok: true, changed, from, to }
    },

    /**
     * 手填 / 清空名字（PRD R4）。
     *
     * 非空 ⇒ `manual`：从此 @ 消息投票一律不再改写它。
     * 空串 ⇒ 恢复自动学习，**票表一起清空**。留着旧票会让刚清掉的名字在下一条
     * 无关消息上立刻复活，人就分不清自己到底清成功没有；清空之后「下一个 @ 才
     * 学到」这句话在面板上是看得见的（A4）。
     *
     * @param {string} id
     * @param {unknown} value
     * @returns {{ ok: boolean, displayName: string | null, source: 'manual' | null }}
     */
    setDisplayName(id, value) {
      const binding = bindings.find(item => item.id === id)
      if (binding === undefined) return { ok: false, displayName: null, source: null }

      const name = cleanName(value)
      if (name !== '') {
        binding.displayName = name
        binding.displayNameSource = 'manual'
      } else {
        binding.displayName = null
        binding.displayNameSource = null
        binding.displayNameSeen = Object.create(null)
        binding.displayNameLastSeen = null
      }
      binding.displayNameUpdatedAt = Date.now()
      return { ok: true, displayName: binding.displayName, source: binding.displayNameSource }
    },

    /**
     * 把一条「已经跑完」的 msgid 记进该行的环形表。
     *
     * 时机是**跑完再记**，不是一到就记（D26）：崩溃时留下未完成的消息，让企微
     * 重投再跑一次，比「消息永远丢掉」好。这里只负责记账，落盘由调用方触发。
     *
     * @param {string} id
     * @param {string} msgid
     * @returns {boolean} 是否新增了一条（重复/未知行返回 false）
     */
    rememberMsgId(id, msgid) {
      const binding = bindings.find(item => item.id === id)
      if (binding === undefined) return false
      if (typeof msgid !== 'string' || msgid === '') return false
      if (!Array.isArray(binding.recentMsgIds)) binding.recentMsgIds = []
      const ring = binding.recentMsgIds
      if (ring.includes(msgid)) return false
      ring.push(msgid)
      if (ring.length > SEEN_LIMIT) ring.splice(0, ring.length - SEEN_LIMIT)
      return true
    },

    /**
     * @param {string} text
     * @returns {boolean} whether it was accepted
     */
    setDefaultPrompt(text) {
      if (typeof text !== 'string' || text.trim() === '') return false
      settings.defaultPrompt = text
      return true
    },

    /** @param {{ path: string, savedAt: number, error: string | null }} info */
    setPersistence(info) {
      persistence = info
    },

    /** Refresh the heartbeat. Called every {@link HEARTBEAT_MS}. */
    tick() {
      beatAt = Date.now()
    },

    get settings() {
      return settings
    },

    /**
     * The wire snapshot. `bridge.online` is always `true` here — the host is
     * demonstrably alive because it just produced this object. Staleness is the
     * panel's call (it compares `beatAt` with its own clock), which is what
     * makes "桥掉线" observable from outside a stuck event loop (PRD D14).
     */
    snapshot() {
      const rows = bindings.map(toRow)
      const errors = rows.filter(row => row.sessionState === 'error').length
      return {
        bridge: {
          online: true,
          beatAt,
          startedAt,
          uptimeMs: Date.now() - startedAt,
          heartbeatMs: HEARTBEAT_MS,
        },
        rows,
        summary: {
          bindings: rows.length,
          errors,
          bridgeOnline: true,
        },
        settings: { defaultPrompt: settings.defaultPrompt, promptByBotId: { ...settings.promptByBotId } },
        persistence,
        demo,
        generatedAt: Date.now(),
      }
    },

    /** Start the heartbeat timer. @returns {() => void} disposer */
    start() {
      if (timer !== null) return () => {}
      timer = setInterval(() => {
        try {
          api.tick()
        } catch {
          // A heartbeat must never take the host down (PRD R6).
        }
      }, HEARTBEAT_MS)
      if (typeof timer.unref === 'function') timer.unref()
      return () => {
        if (timer !== null) clearInterval(timer)
        timer = null
      }
    },
  }

  return api
}
