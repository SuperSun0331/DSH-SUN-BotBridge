/**
 * The gate between an IM conversation and one DSH session.
 *
 * 平台无关：进来的是**归一化过的** `inbound`（企微走 `ingest.js`、飞书走
 * `feishu-normalize.js`，出口同构），出去的是适配器的 `send(content, ctx)`。
 * 哪一家的事，这一层不问、也不该问（design §3/§4）。
 *
 * Responsibilities, in order:
 *
 * 1. **Gate** — drop anything that is not a usable message for this binding
 *    (a group message that never mentioned the bot, wrong chat, duplicate
 *    `msgid`, a private message from someone who never @'d us in the bound
 *    group, nothing to deliver at all). A row holds **two** independent
 *    addresses — the group and one private peer — and each one has its own gate
 *    below: neither can overwrite the other.
 * 2. **Capture** — a binding starts as `awaiting_chat`; the first group message
 *    teaches it the `chatid`, and the first private message from an admitted
 *    member teaches it that person's userid. Nobody pastes an id into a config
 *    file, and the group keeps working while the private cell is still empty.
 * 3. **Download** — image/file/video payloads are decrypted and written into the
 *    *bound session's workspace* (`<cwd>/attachments/`), and the workspace-relative
 *    path is what the agent is told about. The bridge owns no directory of its own
 *    (2026-11-18: attachments are the session's assets, not the bridge's).
 * 4. **Inject** — compose the prompt text and `followup()` it into the live
 *    agent, tagged with our own message `source`.
 * 5. **Attribute** — `agent/inbox/claimed` hands back the *message* and the turn
 *    it joined. Matching our tag gives exact turn ownership, so a stranger
 *    typing in the panel never leaks into the group (PRD R3).
 * 6. **Reply** — accumulate `text-delta` frames for that turn and hand the final
 *    text to `bot.send(text, ctx)`. 企微把这条答复挂回触发帧的被动回复流上、
 *    **第一帧（ACK）必须立刻发出**，那个语义住在 `platform/wecom.js` 的 `send`
 *    里；飞书只是一条普通消息。router 只保证「先 ACK、后结论、截断只在出口做
 *    一次」（PRD D15）。
 *
 * Nothing in here throws outward: every entry point is called from a socket
 * callback or an event listener, where a throw is a host crash (PRD R6).
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import {
  readMention,
  truncateUtf8,
} from './ingest.js'
import { buildInjectedMessage, readBridgeSource } from './message.js'
import { MAX_OUTBOUND_BYTES } from './outbound.js'
import { MAX_QUEUE, SEEN_LIMIT, TURN_TIMEOUT_MS, buildInjectedText, incomingLabel, normalizeMemberList, resolvePushTarget } from './state.js'
import { MAX_ATTACHMENTS_PER_MESSAGE } from './attachment.js'

/**
 * Whether a mail sender is an address in use: a mailbox that is itself a
 * currently bound mail asset (the warehouse shows it as 已绑定 / bound).
 * "Used" is read from the live binding table, not from a static asset field:
 * binding a mailbox grants its address to the whitelist and unbinding revokes
 * it on the next inbound. Compare normalized whole addresses, never suffixes.
 */
function isUsedMailAssetAddress(state, senderId) {
  const sender = typeof senderId === 'string' ? senderId.trim().toLowerCase() : ''
  if (sender === '') return false
  return state.listBindings().some(binding => {
    if (String(binding?.platform || '').trim().toLowerCase() !== 'mail') return false
    return typeof binding.email === 'string' && binding.email.trim().toLowerCase() === sender
  })
}

/** First thing the group sees, so the passive-reply window never lapses. */
const ACK_TEXT = '已收到，正在处理…'

/**
 * 附件消息的第一帧。下载是网络 IO，可能要几秒；先把被动回复窗口占住，
 * 否则「正在下载」这件事在群里完全看不见。
 */
const ATTACHMENT_ACK_TEXT = '已收到附件，正在下载…'

/** The text used when the turn ends without producing a visible answer. */
const EMPTY_REPLY = '（这一轮没有产生文字答复）'

/**
 * 两格都没有地址时，出站附件说的话。
 *
 * 不能只说「群」：一行现在可能群格空着、私聊格已经有了（或反过来），而这两种
 * 情况下「发不出去」的解法不同——一个是去群里 @，一个是等对方私聊，或者让人
 * 自己去发一条。
 */
const NO_ADDRESS_TEXT = '发送失败：这个绑定还没有群或私聊地址（先在群里 @ 一次，或给机器人发一条私聊）'

/**
 * 平台只说得出「这条不是文本」时回的话（飞书的图片 / 文件 / 富文本）。
 *
 * 不静默丢弃是硬要求：一条图片发进去没反应，用户只会认为机器人死了。回一句
 * 具体的限制，他立刻就换成打字。
 */
const UNSUPPORTED_TEXT = '目前支持文本、图片、文件和视频消息；这条消息类型还收不了。'

/**
 * 平台无关的回复句柄。**只有这一个方法**——router 不知道对面是企微还是飞书。
 *
 * `send(content, ctx)`：`content` 是文本或 `{ kind: 'file', … }`，`ctx` 是平台
 * 私有的回复上下文（由适配器自己解释，router 只负责原样带回来，见 design §4）。
 * 失败必须抛：`send` 抛出来的东西路由会记日志，文件那条路径还会原样交给模型。
 *
 * @typedef {{ send: (content: any, ctx: any) => Promise<any> }} BotHandle
 */

/**
 * @param {object} options
 * @param {ReturnType<import('./state.js').createBridgeState>} options.state
 * @param {(bindingId: string) => BotHandle | undefined} options.getBot
 * @param {{ info: Function, warn: Function }} options.log
 * @param {(bindingId: string, address: string) => void} [options.onCaptured] -
 *   fired after every write of an address (group id or private peer) **and**
 *   after every change of the member list; the host uses it to write the state
 *   file, because those are the facts that survive a restart (P5). It is the
 *   only save channel the router has — do not open a second one.
 * @param {(bindingId: string, msgid: string) => void} [options.onCommitted] -
 *   fired when a finished turn's `msgid` is added to the durable ring (D26).
 * @param {(bindingId: string, name: string) => void} [options.onLearnedName] -
 *   fired when a group message tells us the bot's display name — 企微从正文开头的
 *   `@显示名` 读；飞书用**那一条 `open_id` 等于本机器人的** mention 的 `name`
 *   （不是 `mentions[0]`：多人 @ 时第一个往往是被 @ 的同事），拿不到机器人自身
 *   `open_id` 时宁可不学也不猜 — and the name is worth 一票
 *   (PRD R1/Q1). It runs for a bare `@名字` too — the name was said even
 *   though no question was asked — and never for a single chat, a duplicate
 *   `msgid`, or a message from a chat this binding is not bound to. The name is
 *   a **label**: the host decides what to do with it, and nothing about routing
 *   or identity depends on the answer.
 * @param {{ save: (input: any) => Promise<any> }} [options.attachmentStore] -
 *   下载并落盘一个附件；省略时附件只回提示、不注入。
 * @param {number} [options.turnTimeoutMs] - 单轮超时（测试用短值，生产用 10 分钟）。
 */
export function createRouter({
  state,
  getBot,
  log,
  onCaptured,
  onCommitted,
  onLearnedName,
  attachmentStore,
  turnTimeoutMs = TURN_TIMEOUT_MS,
}) {
  /** @type {Map<string, any>} bindingId → live per-binding runtime state */
  const live = new Map()
  /** @type {Map<string, string>} sessionId → bindingId */
  const bySession = new Map()
  /**
   * 出站发送的串行链：`bindingId → 上一节 promise`。
   *
   * 与入站队列分开：入站要保证「一轮跑完再跑下一轮」，出站只要「同一时刻只发
   * 一个文件」——群里看到的附件顺序才会与工具调用顺序一致，也不会有两个 48MiB
   * 同时在内存里（design §4.5）。
   *
   * @type {Map<string, Promise<unknown>>}
   */
  const sendChains = new Map()

  const warn = (message) => {
    try {
      log.warn(message)
    } catch {
      // Logging must never be the thing that breaks the bridge.
    }
  }
  const info = (message) => {
    try {
      log.info(message)
    } catch {
      // ditto
    }
  }

  /** @param {string} bindingId */
  function runtimeOf(bindingId) {
    let entry = live.get(bindingId)
    if (entry === undefined) {
      entry = {
        id: bindingId,
        agent: null,
        queue: [],
        pending: null,
        seen: new Map(),
        hydrated: false,
        timer: null,
      }
      live.set(bindingId, entry)
    }
    return entry
  }

  /**
   * 把这一行落盘的 msgid 环形表灌进内存，只灌一次。
   *
   * 新进程的内存是空的，不灌就等于「重启后所有旧消息都能再答一遍」——企微
   * 只在短窗口内重投，而宿主重启恰好落在那个窗口里时，用户会收到两条一样的
   * 答复。灌的时候顺手裁到 {@link SEEN_LIMIT}，因为老文件可能被手改过。
   *
   * @param {any} entry
   * @param {any} binding
   */
  function hydrateSeen(entry, binding) {
    if (entry.hydrated === true) return
    entry.hydrated = true
    const stored = Array.isArray(binding?.recentMsgIds) ? binding.recentMsgIds : []
    for (const msgid of stored) {
      if (typeof msgid === 'string' && msgid !== '') entry.seen.set(msgid, 0)
    }
    trimSeen(entry)
  }

  /**
   * @param {any} entry
   * @param {string} msgid
   */
  function rememberSeen(entry, msgid) {
    entry.seen.set(msgid, Date.now())
    trimSeen(entry)
  }

  /** @param {any} entry */
  function trimSeen(entry) {
    while (entry.seen.size > SEEN_LIMIT) {
      const oldest = entry.seen.keys().next().value
      entry.seen.delete(oldest)
    }
  }

  /**
   * 把一条**已跑完**的 msgid 记进落盘环形表。
   *
   * 记账失败只告警：记不住去重键的后果是「可能重复回答一次」，而抛出去的后果
   * 是宿主崩（PRD R6）。
   *
   * @param {string} bindingId
   * @param {string} msgid
   */
  function commitSeen(bindingId, msgid) {
    try {
      if (state.rememberMsgId(bindingId, msgid) === true) onCommitted?.(bindingId, msgid)
    } catch (error) {
      warn(`binding ${bindingId}: remember ${msgid} failed: ${error && error.message || error}`)
    }
  }

  /**
   * Send one reply. Every failure is swallowed and logged: a dead bot socket must
   * not take down the router's turn bookkeeping.
   *
   * 所有回包都从这里出去，所以**截断只在这里做一次**：以前只有 `settle` 截断，
   * 意味着任何新加的兜底文案（队列满 / 单聊 / 空文本 / ACK / 进度帧）都自动
   * 不受企微 20KB 上限保护。把闸门放在唯一出口上，以后加文案不用再想起它。
   *
   * `ctx` 是平台私有的回复上下文（企微：帧 + streamId；飞书：chatId），从这里
   * **原样**传给适配器，只多带一位 `finish`（这一帧是不是这一轮的最后一句）。
   * router 唯独不自己解释 ctx 的内容——那正是把两个平台粘在一起的东西。
   *
   * @param {string} bindingId
   * @param {any} ctx
   * @param {string} content
   * @param {boolean} finish
   */
  async function reply(bindingId, ctx, content, finish) {
    const bot = getBot(bindingId)
    if (bot === undefined) {
      warn(`binding ${bindingId}: no bot connection, reply dropped`)
      // 回不出去也是这一行的事实：面板要能看见「为什么群里没动静」（AC-3）。
      markReplyFailed(bindingId, '这个绑定当前没有连接')
      return false
    }
    try {
      const body = truncateUtf8(typeof content === 'string' ? content : String(content))
      await bot.send(body, { ...(ctx ?? {}), finish })
      clearReplyFailure(bindingId)
      return true
    } catch (error) {
      const reason = String(error && error.message || error)
      warn(`binding ${bindingId}: reply failed: ${reason}`)
      markReplyFailed(bindingId, reason)
      return false
    }
  }

  /**
   * 一次回包失败 → 面板那一行的红字。
   *
   * 只写 `lastError`，**不动 `botState`**：一次发送失败不等于连接断了（那是适配器
   * 的 `getStatus()` 说的），把两个结论混在一起会让面板开始说谎。写盘不需要：
   * 这是本进程的判断，重启就该重新判（`toPersisted` 有意不含 `lastError`）。
   *
   * @param {string} bindingId
   * @param {string} reason
   */
  function markReplyFailed(bindingId, reason) {
    try {
      state.patchBinding(bindingId, { lastError: `回复失败：${reason}` })
    } catch {
      // 记账失败不许把这一轮也带下去（PRD R6）。
    }
  }

  /**
   * 一次成功的回包，把上一次「回复失败：…」那条标记清掉。
   *
   * 只清**这一种**标记：一轮运行失败写的是「这一轮运行失败了：…」，那是这一轮的
   * 判决，不能被随后一句发成功的话抹掉。`settle()` 先起 `reply()` 再同步写
   * `lastError`，所以 `reply` 成功时读到的已经是那一轮的错误——按前缀判断就不会
   * 误伤。
   *
   * @param {string} bindingId
   */
  function clearReplyFailure(bindingId) {
    try {
      const lastError = state.getBinding(bindingId)?.lastError
      if (typeof lastError !== 'string' || !lastError.startsWith('回复失败：')) return
      state.patchBinding(bindingId, { lastError: null })
    } catch {
      // 记账失败不许把这一回也带下去（PRD R6）。
    }
  }

  /**
   * Finish the in-flight turn: push the accumulated text back to the group and
   * release the queue.
   *
   * @param {string} bindingId
   * @param {{ error?: unknown }} [outcome]
   */
  function settle(bindingId, outcome = {}) {
    const entry = runtimeOf(bindingId)
    const pending = entry.pending
    if (pending === null) return
    entry.pending = null

    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }

    // 到这一行就说明这一轮真的跑过了（成功 / 失败 / 超时），所以把 msgid 记成
    // 「已完成」。崩溃才会留下未完成的 msgid，让企微重投再跑一次（D26）。
    commitSeen(bindingId, pending.msgid)

    const failed = outcome.error !== undefined
    let text = ''
    if (failed) {
      const reason = outcome.error instanceof Error ? outcome.error.message : String(outcome.error)
      text = `这一轮运行失败了：${reason}`
    } else {
      // A turn can contain several model attempts (tool loops). The visible
      // answer is the last attempt that produced text.
      for (let index = pending.attempts.length - 1; index >= 0; index -= 1) {
        if (pending.attempts[index].text.trim() !== '') {
          text = pending.attempts[index].text
          break
        }
      }
      if (text.trim() === '') text = EMPTY_REPLY
    }

    void reply(bindingId, pending.ctx, text, true)
      .then(() => info(`binding ${bindingId}: replied ${text.length} char(s) for ${pending.msgid}`))

    state.patchBinding(bindingId, {
      turn: failed ? 'error' : 'idle',
      // 面板每 3 秒轮询一次 `/state`，一行错误文案能搬很久：截到 2000 字节够看清，
      // 又不会把整段（可能的 30KB）塞进每一帧响应。
      lastError: failed ? truncateUtf8(String(text), 2000) : null,
      lastActiveAt: Date.now(),
    })

    pump(bindingId)
  }

  /**
   * 队列满时回给群里的话。
   *
   * @param {any} entry
   * @returns {string}
   */
  function queueFullText(entry) {
    return `前面还有 ${entry.queue.length + (entry.pending === null ? 0 : 1)} 条在排队，这条先不收了。`
  }

  /**
   * Start a turn for the head of the queue.
   *
   * @param {string} bindingId
   */
  function pump(bindingId) {
    const entry = runtimeOf(bindingId)
    if (entry.pending !== null) return

    const next = entry.queue.shift()
    state.patchBinding(bindingId, { queueDepth: entry.queue.length })
    if (next === undefined) {
      // Nothing left to run. `settle` already decided whether the row is idle or
      // in error, so pumping must not overwrite it — an error that clears itself
      // on the next pump would be invisible in the table.
      return
    }

    if (entry.agent === null) {
      // The session went away between queueing and running.
      void reply(bindingId, next.ctx, '这个会话当前不可用，消息没有送达。', true)
      pump(bindingId)
      return
    }

    const pending = {
      msgid: next.msgid,
      // 平台私有的回复上下文随这条消息一起排队：一轮开始时它必须还是**触发那一条**
      // 帧，重放/延迟都不该影响它（企微按帧的 req_id 把答复挂回那次 @）。
      ctx: next.ctx,
      chatId: next.chatId,
      chatType: next.chatType,
      sender: next.sender,
      turn: null,
      attempts: [],
      startedAt: Date.now(),
    }
    entry.pending = pending
    state.patchBinding(bindingId, { turn: 'running', lastActiveAt: Date.now() })

    // 立刻回执。企微把答复绑在触发帧的 `req_id` 上，被动窗口很短；这一帧既占住
    // 窗口，也在适配器里把 `streamId` 定下来（后面每一句替换同一个气泡）。
    void reply(bindingId, next.ctx, ACK_TEXT, false)

    const binding = state.getBinding(bindingId)
    /** 单聊没有群名：用对方的 userid 造一个标签，别让提示词说成群聊。 */
    const label = binding?.platform === 'mail'
      ? (next.chatName || '邮件')
      : incomingLabel(binding, next.chatId, next.chatType)
    const text = buildInjectedText(binding, {
      chatName: label,
      // 单聊/群聊是入站帧的事实，不能从名字反推：`chatName` 为空时猜错方向
      // 会让提示词把私聊说成群、把群说成私聊。
      chatType: next.chatType,
      sender: next.sender,
      text: next.text,
      // 引用块里的文字：用户「引用某条消息」再 @ 我们时，被引用的内容只在这里。
      quoteText: next.quoteText,
      // 附件路径的提示由 handleInbound 拼好，这里只负责放进去——`buildInjectedText`
      // 早就留了这个参数，一直到 P6 才有人传。
      attachmentHint: next.attachmentHint,
    }, state.settings)

    try {
      entry.agent.followup(buildInjectedMessage({
        text,
        bindingId,
        msgid: next.msgid,
        chatId: next.chatId,
      }))
      info(`binding ${bindingId}: injected ${next.msgid} (${text.length} chars)`)
    } catch (error) {
      warn(`binding ${bindingId}: followup failed: ${error && error.message || error}`)
      settle(bindingId, { error })
      return
    }

    entry.timer = setTimeout(() => {
      entry.timer = null
      if (entry.pending === null) return
      warn(`binding ${bindingId}: turn timed out after ${turnTimeoutMs}ms`)
      const label = turnTimeoutMs >= 60_000
        ? `${Math.round(turnTimeoutMs / 60_000)} 分钟`
        : `${Math.round(turnTimeoutMs / 1000)} 秒`
      settle(bindingId, { error: new Error(`单轮超时（超过 ${label}）`) })
    }, turnTimeoutMs)
    if (typeof entry.timer.unref === 'function') entry.timer.unref()
  }

  /**
   * 这一行绑定的会话工作区。
   *
   * `session.header.cwd` 是会话的创建元数据（`dsh-session` 收录头部时就校验它是
   * 绝对路径），也就是面板与 agent 文件工具眼里的「工作区根」。它可能缺失 ——
   * 老会话或没记 cwd 的会话 —— 此时返回空串，让 store 拒收附件：**宁可不收，
   * 也不把文件另存到某个与这个会话无关的目录里**（那正是这次要修的病）。
   *
   * @param {any} agent
   * @returns {string} 绝对路径，或空串
   */
  function workspaceOf(agent) {
    try {
      const cwd = agent?.session?.header?.cwd
      return typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : ''
    } catch {
      return ''
    }
  }

  /**
   * 把一批附件下载到本地，再把路径塞进注入文本。
   *
   * 只在「至少有一个附件」时走这里。规则：
   * - 全部失败且既没有正文也没有引用文字 ⇒ 回一句提示，不产生轮次（agent 没东西可读）；
   * - 有正文 / 有引用文字 / 有任何一个附件落了盘 ⇒ 照常入队；
   * - 下载期间该行被解绑 ⇒ 直接放弃，什么都别注入。
   *
   * @param {{ bindingId: string, entry: any, ctx: any, inbound: any, text: string,
   *   quoteText?: string, attachments: any[] }} input
   */
  async function ingestAttachments({ bindingId, entry, ctx, inbound, text, quoteText = '', attachments }) {
    const saved = []
    /** @type {Array<{ text: string, quoted: boolean }>} */
    const failures = []
    // 同一轮的所有附件落进同一个工作区：它是「这一行绑定的会话」的属性，
    // 不随附件变化，所以只算一次。
    const workspace = workspaceOf(entry.agent)

    if (attachments.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      failures.push({ text: `一条消息最多收下 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`, quoted: false })
    }
    const accepted = attachments.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)

    for (let index = 0; index < accepted.length; index += 1) {
      const quoted = accepted[index]?.quoted === true
      let result
      try {
        if (attachmentStore === undefined) throw new Error('附件下载未启用')
        result = await attachmentStore.save({
          bindingId,
          msgid: inbound.msgid,
          workspace,
          attachment: accepted[index],
          index,
        })
      } catch (error) {
        result = { ok: false, reason: String(error && error.message || error) }
      }
      if (result?.ok === true && typeof result.path === 'string' && result.path !== '') {
        // 同一条消息里两个附件重名时，第二条会覆盖第一条的文件，但提示里会出现
        // 两遍同一个路径 —— agent 会以为有两份。重复路径按失败记，宁可少一份。
        if (saved.some(item => item.path === result.path)) {
          const name = result.path.split(/[\\/]/).pop() || result.path
          failures.push({ text: `同名附件「${name}」被覆盖`, quoted })
        } else {
          saved.push({
            path: result.path,
            rel: typeof result.rel === 'string' && result.rel !== '' ? result.rel : '',
            quoted,
          })
        }
      } else {
        failures.push({ text: String(result?.reason || '附件下载失败'), quoted })
      }
    }

    // 下载是异步的，这中间可能整行被删了。行没了就什么都不做——把它重新
    // 注入到一条已经不存在的绑定上，正是「幽灵消息」的来源。
    if (state.getBinding(bindingId) === undefined) return
    if (live.get(bindingId) !== entry) return

    if (text === '' && quoteText === '' && saved.length === 0) {
      const reason = failures.map(item => item.text).join('；') || '下载失败'
      await reply(bindingId, ctx, `附件没能收下：${reason}`, true)
      return
    }

    enqueue(bindingId, entry, {
      ctx,
      inbound,
      text,
      quoteText,
      attachmentHint: buildAttachmentHint(saved, failures),
    })
  }

  /**
   * 附件提示的拼法。
   *
   * 成功优先给**工作区相对路径**（`attachments/a.png`）：agent 的文件工具就以
   * 工作区为根，相对路径和它看到的世界一致；“文件在哪”和“它能怎么读”终于是
   * 同一句话。算不出相对路径时（假 store、跨盘的怪工作区）退回绝对路径。
   * 失败也留一行，否则文字消息带图时 agent 会以为「用户只发了文字」，答非所问。
   *
   * 来自引用块的那份写「引用的附件」：正文里没有图，不标一句「引用」，agent
   * 会以为用户刚发了一张图，而用户其实是在问被引用的那张（两者的时态不同）。
   *
   * @param {Array<{ path: string, rel?: string, quoted?: boolean }>} saved
   * @param {Array<{ text: string, quoted?: boolean }>} failures
   * @returns {string} 空串或带前导换行的一行行提示
   */
  function buildAttachmentHint(saved, failures) {
    const label = quoted => (quoted === true ? '引用的附件' : '附件')
    const lines = [
      ...saved.map(item => `[${label(item.quoted)}已保存：${item.rel || item.path}]`),
      ...failures.map(item => `[${label(item.quoted)}没能收下：${item.text}]`),
    ]
    return lines.length === 0 ? '' : `\n${lines.join('\n')}`
  }

  /**
   * 入队并泵一次。
   *
   * @param {string} bindingId
   * @param {any} entry
   * @param {{ ctx: any, inbound: any, text: string, quoteText?: string,
   *   attachmentHint: string }} input
   * @returns {boolean} 是否真的进了队列
   */
  function enqueue(bindingId, entry, { ctx, inbound, text, quoteText = '', attachmentHint }) {
    // 队列上限在下载前后各查一次：下载可能花上几秒，这期间队列会被别的消息填满。
    if (entry.queue.length >= MAX_QUEUE) {
      void reply(bindingId, ctx, queueFullText(entry), true)
      return false
    }

    entry.queue.push({
      msgid: inbound.msgid,
      // 平台私有上下文跟着消息走（企微的帧 / 飞书的 chatId）：入队到开跑之间可能
      // 过了几分钟，而被动回复必须挂回**触发那一条**，不能挂到最新的那一条上。
      ctx,
      chatId: inbound.chatId,
      chatType: inbound.chatType,
      sender: inbound.senderId,
      chatName: typeof inbound.chatName === 'string' ? inbound.chatName : '',
      text,
      quoteText,
      attachmentHint,
    })
    state.patchBinding(bindingId, { queueDepth: entry.queue.length })
    pump(bindingId)
    return true
  }

  /**
   * 把一次「这一行学到/改了东西」交给宿主落盘。
   *
   * `onCaptured` 是宿主**唯一**的保存入口（runtime 里它就是 `persist()`），所以
   * 群格、私聊格、成员名单的每一次写入都走它：另开一条保存通道，两条通道迟早会
   * 在不同时机写出两张不同的表。保存失败只吞不抛——写坏文件的后果是重启后要
   * 重新认领一次，而抛出去的后果是吞掉当前这条真消息。
   *
   * @param {string} bindingId
   * @param {string} address - 这次学到/确认的地址（群 id 或对方 userid）
   */
  function persistCapture(bindingId, address) {
    try {
      onCaptured?.(bindingId, address)
    } catch {
      // A failed save must not swallow the message that taught us the id.
    }
  }

  /**
   * 群格的门禁：认领或校验群 id，顺手把发送人记进成员名单。`false` = 这条帧
   * 不属于这一行。
   *
   * 群格**只写 `chatId`**（与 `acceptSingleFrame` 对称）：两格并存之后，群帧再
   * 去改写私聊那一格，等于把那个人的准入悄悄丢掉。
   *
   * @param {string} bindingId
   * @param {any} binding - 状态表里的那一行（`patchBinding` 原地改它）
   * @param {{ chatId: string, senderId: string }} inbound
   * @returns {boolean} 是否接受这条帧
   */
  function acceptGroupFrame(bindingId, binding, inbound) {
    const bound = typeof binding.chatId === 'string' ? binding.chatId : ''

    if (bound === '') {
      // awaiting_chat → capture. 群格还空着，第一条群消息教会我们 chatid。
      state.patchBinding(bindingId, {
        chatId: inbound.chatId,
        state: 'active',
        lastActiveAt: Date.now(),
      })
      info(`binding ${bindingId}: captured chatid ${inbound.chatId} (group)`)
      // Durable the moment it is learned: without this the binding drops back
      // to `awaiting_chat` on every host restart and the user has to @ the bot
      // again for no reason.
      persistCapture(bindingId, inbound.chatId)
    } else if (bound !== inbound.chatId) {
      info(`binding ${bindingId}: chat ${inbound.chatId} != bound ${bound}, dropped`)
      return false
    }

    // 成员名单：这一行**以后**允许谁私聊机器人。企微不给 `from.userid` 时整段
    // 跳过——空串写进名单会变成一条谁也匹配不上的假成员，而「名单为空」是
    // acceptSingleFrame 的防死锁兜底条件，假成员会让那条兜底以为「已经有人了」。
    const peer = typeof inbound.senderId === 'string' ? inbound.senderId.trim() : ''
    if (peer === '') return true

    const members = Array.isArray(binding.members) ? binding.members : []
    // 复用 state 的清洗：去重（移到队尾）+ 上界。同一个人连发十条消息不该换来
    // 十次落盘，所以只有名单真的变了才写。
    const next = normalizeMemberList([...members, peer])
    if (next.length === members.length && next.every((name, index) => name === members[index])) return true
    state.patchBinding(bindingId, { members: next })
    persistCapture(bindingId, inbound.chatId)
    return true
  }

  /**
   * 私聊格的门禁与准入：认领或校验对方 userid。`false` = 这条帧不属于这一行，
   * 或者这个人没资格占这一格。
   *
   * 私聊格**只写 `senderId`**。以前这里连 `chatId` 一起写，于是私聊先到的行把
   * 群 id 顶掉，机器人在群里直接失联（PRD §1 第二行事实）。
   *
   * 准入 = 在绑定群里 @ 过机器人的人（`members`，由群帧白送，不需要人去企微抄
   * userid）。名单是历史事实：退出群不会自动失效，换人 = 解绑重建（PRD §6）。
   *
   * @param {string} bindingId
   * @param {any} binding
   * @param {{ chatId: string, senderId: string }} inbound
   * @returns {boolean}
   */
  function acceptSingleFrame(bindingId, binding, inbound) {
    const peer = typeof inbound.senderId === 'string' ? inbound.senderId.trim() : ''
    if (peer === '') {
      // 没有发送人就没有可认领/校验的对象。宁可丢这一条，也不把「未知的人」写进
      // 私聊格：那一格一旦写错，之后这个人的每条私聊都会被判成「换人」。
      warn(`binding ${bindingId}: single frame without from.userid, dropped`)
      return false
    }

    const bound = typeof binding.senderId === 'string' ? binding.senderId : ''
    if (bound !== '') {
      // 已认过人：只认这个人。换人 = 解绑重建，不在这里换。
      if (bound !== peer) {
        info(`binding ${bindingId}: single sender ${peer} != bound ${bound}, dropped`)
        return false
      }
      return true
    }

    const chatId = typeof binding.chatId === 'string' ? binding.chatId : ''
    if (chatId === peer) {
      // 懒迁移：老的单聊行把 userid 存在 `chatId` 里，两格都是同一个 id。
      // 只认「帧里的发送人 == 行里的 chatId」这一种无歧义情形——企微的群 id 与
      // userid 都是普通字符串，猜 id 格式一定会猜错（design「迁移规则不猜格式」）。
      state.patchBinding(bindingId, {
        senderId: peer,
        chatId: null,
        state: 'active',
        lastActiveAt: Date.now(),
      })
      info(`binding ${bindingId}: migrated single-chat row ${peer} out of chatId`)
      persistCapture(bindingId, peer)
      return true
    }

    if (chatId === '') {
      // 向后兼容：行内还没有群时，第一条私聊即认领。老的「单聊绑定」就是这种行，
      // 没有这条，升级之后它们会突然一条都不认。
      claimSingle(bindingId, peer, 'no group bound yet')
      return true
    }

    const members = Array.isArray(binding.members) ? binding.members : []
    if (members.length === 0) {
      // 名单还空着：**不认领**。
      //
      // 这里曾经是"防死锁放行第一条"，复核（2026-12-05）证明那是错的：升级瞬间
      // 云上三行群绑定的名单全是空的，任何人只要在这个窗口里私聊一句，就永久占住
      // 这一格，而真正的主人在群里 @ 过之后仍然进不来（`senderId` 只认一个值，
      // 面板也没有清空入口）。一个"陌生人抢走 agent（带宿主工具权限）"的窗口，
      // 不能用"怕死锁"来换。
      //
      // 代价写在明处：这一行必须先在群里 @ 一次，私聊才开门。企微真要是**一条**
      // `from.userid` 都不给（PRD H2），这里的私聊就是关着的——日志会说清是哪个
      // 原因，不会静默。
      info(
        `binding ${bindingId}: single sender ${peer} arrived before any group member was recorded `
        + `(chat ${chatId}), dropped — @ the bot in the group once first`,
      )
      return false
    }

    if (members.includes(peer)) {
      claimSingle(bindingId, peer, 'group member')
      return true
    }

    info(`binding ${bindingId}: single sender ${peer} is not a member of chat ${chatId}, dropped`)
    return false
  }

  /**
   * 认领私聊格。写入点只有这一个，所以「认领要落盘」不会漏在某个分支上。
   *
   * @param {string} bindingId
   * @param {string} peer
   * @param {string} why - 认领的依据，只进日志（排查「他凭什么能私聊」）
   */
  function claimSingle(bindingId, peer, why) {
    state.patchBinding(bindingId, {
      senderId: peer,
      state: 'active',
      lastActiveAt: Date.now(),
    })
    info(`binding ${bindingId}: claimed single-chat sender ${peer} (${why})`)
    persistCapture(bindingId, peer)
  }

  /**
   * 一条**已经归一化**的入站消息落到一行绑定上。
   *
   * 形状由平台适配器负责（企微走 `ingest.js`、飞书走 `feishu-normalize.js`，
   * 出口同构），这里只做平台无关的判断：@ 门禁、去重、两格门禁、空消息、队列。
   *
   * @param {string} bindingId
   * @param {any} inbound - `{ msgid, chatId, senderId, chatType, text, … }`
   * @param {any} ctx - 平台私有的回复上下文，**原样**带回给适配器的 `send()`
   */
  function handleInbound(bindingId, inbound, ctx) {
    const binding = state.getBinding(bindingId)
    if (binding === undefined) {
      warn(`inbound for unknown binding ${bindingId}`)
      return
    }
    if (inbound === null || typeof inbound !== 'object') {
      warn(`binding ${bindingId}: inbound is not an object`)
      return
    }

    // 群消息必须真的 @ 了机器人。企微那边这道门禁是空操作（它只投被 @ 的消息，
    // 适配器填 `mentionsBot: true`）；飞书按权限会把群里的每条消息都推过来，
    // 这里才是真正的过滤（AC-4）。
    //
    // **被它丢掉的消息不进去重环**：那一环是 200 格的有限资源，塞满群里的闲聊
    // 之后，真正需要去重的 msgid 会被挤出去（同一条问题被答两遍）。所以这道门禁
    // 站在 `rememberSeen` **之前**——企微原有的门禁仍在它之后，那条顺序一个字没动
    // （老语义：被门禁丢掉的帧留在内存环里，但永不落盘）。
    //
    // p2p 一律放行：`mentionsBot` 对单聊恒为 true（对面就是直接对机器人说话）。
    // 群消息按 fail-closed 判：适配器漏填 `mentionsBot`（undefined）也当「没 @ 我」，
    // 否则一个接错线的适配器就能让整个群都进会话（AC-4 的过滤形同虚设）。
    if (inbound.chatType !== 'single' && inbound.mentionsBot !== true) {
      info(`binding ${bindingId}: group message ${inbound.msgid} did not mention the bot, dropped`)
      return
    }

    const isMail = String(binding.platform || '').trim().toLowerCase() === 'mail'
    if (isMail && !isUsedMailAssetAddress(state, inbound.senderId)) {
      const sender = typeof inbound.senderId === 'string' ? inbound.senderId.trim() : ''
      warn(`binding ${bindingId}: mail sender ${sender || '(empty)'} is not a used mail asset, dropped`)
      return
    }

    const entry = runtimeOf(bindingId)
    hydrateSeen(entry, binding)
    if (entry.seen.has(inbound.msgid)) {
      info(`binding ${bindingId}: duplicate ${inbound.msgid} dropped`)
      return
    }
    rememberSeen(entry, inbound.msgid)

    // 两个格子各走各的门禁：群帧只写群格，私聊帧只写私聊格。以前这里是一段
    // 「单聊 or 群聊」二选一的门禁 + 一个混用的 chatId，于是谁先说话谁赢（PRD §1）。
    // Mail has no group members to gate a private message against: the sender
    // whitelist above is its gate. Chat platforms keep the two-cell gate untouched.
    const accepted = isMail
      ? true
      : (inbound.chatType === 'single'
          ? acceptSingleFrame(bindingId, binding, inbound)
          : acceptGroupFrame(bindingId, binding, inbound))
    if (!accepted) return
    if (isMail) state.patchBinding(bindingId, { state: 'active', lastActiveAt: Date.now() })

    // 学名字：读名字和剥前缀是同一次读取，但顺序很关键——它在「空文本 + 无附件
    // ⇒ 丢」之前，因为一条纯 `@机器人` 虽然不产生轮次，「它叫什么」这个事实仍然
    // 成立；放到丢弃之后，从未被真正提问过的机器人就永远学不到名字（PRD R1）。
    // 它也在门禁与去重之后：重投的同一条消息只能投一票。
    //
    // 只看群：群消息里那个 @ 是传输层加的（不是人打的正文）。私聊里能打出来的
    // `@值班机器人` 是人自己打的，拿它投票就是在猜。以前这条约束靠「私聊帧被门禁
    // 丢掉」间接成立，两格并存之后私聊帧会被接受，所以约束要写在这里。
    //
    // 名字从哪儿读，看平台：
    // - 企微的帧里**没有** mention 字段，正文开头的 `@显示名` 是唯一出现过的地方
    //   （`readMention` 顺手把那段前缀剥掉）；
    // - 飞书直接给了「被 @ 的是谁」（`nameCandidate`），而且正文里的占位符已经剥
    //   完了，那就别再回正文里猜——那里剩下的 `@` 全是人自己打的。
    const fromField = typeof inbound.nameCandidate === 'string' ? inbound.nameCandidate.trim() : ''
    const mention = fromField !== ''
      ? { text: String(inbound.text ?? '').trim(), name: fromField }
      : readMention(inbound.text)
    if (mention.name !== '' && inbound.chatType !== 'single') {
      try {
        onLearnedName?.(bindingId, mention.name)
      } catch (error) {
        // 名字只是标签：学不到最多是标签不好看，不能让这条消息跟着掉（R7）。
        warn(`binding ${bindingId}: learn display name failed: ${error && error.message || error}`)
      }
    }

    const text = mention.text
    const quoteText = typeof inbound.quoteText === 'string' ? inbound.quoteText : ''
    const attachments = Array.isArray(inbound.attachments) ? inbound.attachments : []

    // 平台说得出「这条能路由，但目前不支持」（如飞书富文本 / 音频 / 表情 / 卡片）：回一句
    // 具体的限制，而不是静默丢弃。位置在门禁之后：陌生人的图片不该换来一句回复。
    if (inbound.unsupported === true) {
      void reply(bindingId, ctx, UNSUPPORTED_TEXT, true)
      return
    }

    // 以前这里只判 text：纯图片 / 纯文件消息等于「没收到」。现在两者任一非空
    // 都算用户说了话（PRD R2 附件）。引用的文字也算一句话：引用一条消息再 @
    // 机器人、正文一字不打，是「看看这条」的正常说法。
    if (text === '' && quoteText === '' && attachments.length === 0) {
      void reply(bindingId, ctx, '在的，直接说你的问题就行。', true)
      return
    }

    if (entry.queue.length >= MAX_QUEUE) {
      void reply(bindingId, ctx, queueFullText(entry), true)
      return
    }

    if (attachments.length === 0) {
      enqueue(bindingId, entry, { ctx, inbound, text, quoteText, attachmentHint: '' })
      return
    }

    // 附件必须先落盘才能把路径交给 agent，但下载不能挡住回包：先占住被动回复
    // 窗口，再异步下载，下载完才入队。
    void reply(bindingId, ctx, ATTACHMENT_ACK_TEXT, false)
    void ingestAttachments({ bindingId, entry, ctx, inbound, text, quoteText, attachments })
      .catch(error => warn(`binding ${bindingId}: attachment handling failed: ${error && error.message || error}`))
  }

  /**
   * Route one host agent event.
   *
   * @param {string} name
   * @param {any} payload
   */
  function handleAgentEvent(name, payload) {
    const agent = payload?.agent
    if (agent === undefined || agent === null) return
    // 2026-12-21 本地改动（个人 agent 双入口）：一个会话可能挂多行，事件必须
    // **逐行**派发。`bySession` 是单值表，后 attach 的行会把先来的那行挤掉——
    // 被挤掉那行的 `pending` 永远等不到 `turn-stopping`，于是永远显示「运行中」
    // 且永不回复（16:37 企微私聊正是这样卡住的）。
    //
    // 逐行派发是安全的：每行自己的 `pending` 会按 msgid / turn 过滤（见下），
    // 不属于它的帧到不了 settle。
    const ids = []
    for (const [id, entry] of live) {
      if (entry.agent !== null && entry.agent !== undefined && entry.agent.id === agent.id) ids.push(id)
    }
    for (const bindingId of ids) handleAgentEventFor(name, payload, bindingId)
  }

  function handleAgentEventFor(name, payload, bindingId) {
    const entry = runtimeOf(bindingId)

    if (name === 'agent/inbox/claimed') {
      const source = readBridgeSource(payload.message)
      if (source === null || source.bindingId !== bindingId) return
      if (entry.pending === null || entry.pending.msgid !== source.msgid) return
      entry.pending.turn = payload.turn
      return
    }

    const pending = entry.pending
    if (pending === null) return

    if (name === 'agent/assistant-stream') {
      // 排队中的另一行还没被 claimed，不知道自己的 turn；不能收流帧，
      // 否则会把正在运行那一行的文字记进自己的 attempts（空回复时会串台）。
      if (pending.turn === null) return
      const frame = payload.frame
      if (frame === null || typeof frame !== 'object') return
      if (frame.type === 'start') {
        if (frame.turn !== pending.turn) return
        pending.attempts.push({ attemptId: frame.attemptId, text: '' })
        return
      }
      if (frame.type === 'chunk') {
        const chunk = frame.chunk
        if (chunk?.type !== 'text-delta' || typeof chunk.text !== 'string') return
        const attempt = pending.attempts.find(item => item.attemptId === frame.attemptId)
        if (attempt === undefined) return
        attempt.text += chunk.text
        return
      }
      return
    }

    if (name === 'agent/turn-stopping') {
      if (pending.turn === null || payload.turn !== pending.turn) return
      settle(bindingId)
      return
    }

    if (name === 'agent/error') {
      if (pending.turn === null || payload.turn !== pending.turn) return
      settle(bindingId, { error: payload.error })
      return
    }

    if (name === 'agent/status') {
      // Safety net: a turn that closed without `turn-stopping` would otherwise
      // leave the binding pinned at `running` forever.
      if (payload.status !== 'idle') return
      if (pending.turn === null) return
      settle(bindingId)
    }
  }

  /**
   * 一个文件的「读 → 交给平台 → 发送」，`sendAttachment` 串行链里的那一节。
   *
   * 只有 `outbound.resolveWorkspaceFile` 通过之后才会走到这里：路径在工作区内、
   * 是普通文件、也没超过 48 MiB，所以**这一行才允许读文件**（PRD R4）。
   *
   * 路由只做两件平台无关的事：**读字节**（顺便复核大小）与**算缓存键**。上传和
   * 选通道是平台的唱法（企微要 `media_id` + 被动回复帧，飞书要上传拿
   * `image_key` / `file_key` 再发消息），所以它们住在适配器的 `send` 里。
   * 缓存本身仍挂在 `pending` 上（见下面注释），因为它
   * 的生死是「这一轮」决定的，而「一轮」只有 router 知道。
   *
   * 失败一律抛 `Error`，消息前缀按 design §3；成功时文件已经在群里（或私聊里）。
   *
   * @param {string} bindingId
   * @param {{ realPath: string, name: string, bytes: number,
   *   kind: 'image' | 'file' }} file
   * @returns {Promise<{ name: string, kind: string, bytes: number, mediaId: string,
   *   via: 'reply' | 'push' }>}
   */
  async function deliverAttachment(bindingId, file) {
    const binding = state.getBinding(bindingId)
    // 排队期间整行被删了：不是「发失败」，而是这个会话已经不该往任何 IM 发东西。
    if (binding === undefined) throw new Error('这个会话没有绑定 IM 会话（企业微信或飞书）')

    const realPath = typeof file?.realPath === 'string' ? file.realPath : ''
    if (realPath === '') throw new Error('文件不存在')
    const name = typeof file?.name === 'string' && file.name !== '' ? file.name : path.basename(realPath)
    const kind = file?.kind === 'image' ? 'image' : 'file'

    const bot = getBot(bindingId)
    // 没连上就没有 access token，上传必然失败：先说清楚，不要拿一个空连接去试。
    if (bot === undefined) throw new Error('上传失败：这个机器人当前没有连接')

    // 这一回合的平台上下文（有帧就挂在帧上回复，飞书只需要 chatId）与这条绑定的
    // 出站地址（没有帧时用它主动推送）。两者都可能在一次排队之后变化，所以现读。
    const pending = live.get(bindingId)?.pending ?? null
    const ctx = pending?.ctx ?? {}
    const hasFrame = ctx.frame !== undefined && ctx.frame !== null
    const target = resolvePushTarget(binding, pending)

    // 没有帧、也没有任何地址：现在就说发不出去，别先把 48MiB 读进内存再失败。
    if (!hasFrame && target === '') {
      throw new Error(NO_ADDRESS_TEXT)
    }

    let buffer
    try {
      buffer = await readFile(realPath)
    } catch (error) {
      throw new Error(`读取失败：${error && error.message || error}`)
    }

    // `stat` 与 `readFile` 之间文件可能被换掉：`resolveWorkspaceFile` 量的是 stat
    // 那一刻的大小，读进来的是 read 那一刻的内容。再量一次，别让一次「刚好长过
    // 48MiB」的替换把分片预算和内存假设一起打破（design §6）。
    if (buffer.length > MAX_OUTBOUND_BYTES) {
      throw new Error(`文件超过 48 MiB（实际 ${buffer.length} 字节）`)
    }

    // 本回合的上传缓存挂在 `pending` 上：`settle()` 把 `pending` 置空，缓存就跟着
    // 失效——不需要清理，也不落盘（PRD R8 / design §4.4）。没有回合在跑（拿不到
    // `pending`）时不缓存，重复调用会重复上传，但消息照发。
    //
    // 键是「路径 + 内容指纹」，不是路径本身：模型完全可能在同一个回合里把
    // `chart.png` 重新生成一遍再发一次，那时按路径命中缓存就会把**旧内容**再发
    // 一条——一条不可撤回的消息发错版本，比多传一次贵得多。
    //
    // 键由这里算、装这个缓存的 Map 也由这里给（`ctx.cache`），因为「一轮」的边界
    // 是路由的知识；缓存里装什么（企微是 `media_id`）是适配器的知识。
    const cacheKey = `${realPath}\u0000${buffer.length}\u0000${
      createHash('sha256').update(buffer).digest('hex')}`
    const cache = pending === null ? null : (pending.mediaCache ??= new Map())

    const result = await bot.send(
      { kind: 'file', buffer, name, mediaType: kind },
      { ...ctx, target, hasFrame, cache, cacheKey },
    )
    return {
      name,
      kind,
      bytes: buffer.length,
      mediaId: typeof result?.mediaId === 'string' ? result.mediaId : '',
      via: result?.via === 'push' ? 'push' : 'reply',
    }
  }

  return {
    /**
     * Attach a live agent to a binding.
     *
     * @param {string} bindingId
     * @param {any} agent
     */
    attach(bindingId, agent) {
      const entry = runtimeOf(bindingId)
      entry.agent = agent
      // 早灌早生效：attach 一定发生在 boot 读盘之后，等第一条消息再灌也行，
      // 但那样第一条消息要多等一次判断。
      hydrateSeen(entry, state.getBinding(bindingId))
      bySession.set(agent.id, bindingId)
      info(`binding ${bindingId}: attached session ${agent.id}`)
    },

    /**
     * The row whose turn the agent has actually claimed for this session.
     *
     * A row waiting in its own queue already has `state.turn === 'running'`, so
     * that flag alone cannot tell two rows of one session apart. `pending.turn`
     * is set only by `agent/inbox/claimed`, so at most one row owns the live turn.
     *
     * @param {unknown} sessionId
     * @returns {string | undefined}
     */
    claimedBindingIdForSession(sessionId) {
      const wanted = typeof sessionId === 'string' ? sessionId : ''
      if (wanted === '') return undefined
      for (const [id, entry] of live) {
        if (entry.agent !== null && entry.agent !== undefined && entry.agent.id === wanted
          && entry.pending !== null && entry.pending !== undefined && entry.pending.turn !== null) return id
      }
      return undefined
    },

    /** @param {string} bindingId */
    detach(bindingId) {
      const entry = live.get(bindingId)
      if (entry === undefined) return
      if (entry.agent !== null) bySession.delete(entry.agent.id)
      if (entry.timer !== null) {
        clearTimeout(entry.timer)
        entry.timer = null
      }
      live.delete(bindingId)
    },

    /** Mark every binding's agent unreachable (session went away). */
    markSessionLost(bindingId, reason) {
      const entry = runtimeOf(bindingId)
      entry.agent = null
      if (entry.timer !== null) {
        clearTimeout(entry.timer)
        entry.timer = null
      }
      entry.pending = null
      state.patchBinding(bindingId, { state: 'session_lost', turn: 'error', lastError: String(reason) })
    },

    handleInbound,
    handleAgentEvent,

    /** @returns {number} queued messages across every binding (diagnostics). */
    queueDepth() {
      let total = 0
      for (const entry of live.values()) total += entry.queue.length
      return total
    },

    /**
     * 运行时计数，给测试与排障用：`timers` 必须始终等于「正在跑的轮次」。
     *
     * 超时计时器最容易漏——`settle` / `detach` / 卸载各清一次，漏一处就是一个
     * 十分钟后才响的幽灵回调。
     *
     * @returns {{ bindings: number, pending: number, queued: number, timers: number }}
     */
    stats() {
      let pending = 0
      let queued = 0
      let timers = 0
      for (const entry of live.values()) {
        if (entry.pending !== null) pending += 1
        queued += entry.queue.length
        if (entry.timer !== null) timers += 1
      }
      return { bindings: live.size, pending, queued, timers }
    },

    dispose() {
      for (const entry of live.values()) {
        if (entry.timer !== null) {
          clearTimeout(entry.timer)
          entry.timer = null
        }
      }
      live.clear()
      bySession.clear()
      // 链本身只是 promise 引用，不会自己变少：不在这里清，卸载后每绑过一次的
      // binding 就留一节在 map 里（受 binding 数约束，但没理由留着）。
      sendChains.clear()
    },

    /**
   * 把一个**已经校验过**的文件发到这个绑定对应的会话（企业微信或飞书，出站方向）。
     *
     * 与入站相反的方向，每一条规则都得自己兜住：
     *
     * - **串行**：同一个 binding 的发送串成一条 promise 链，群里看到的顺序与工具
     *   调用顺序一致，也不会有两个 48MiB 同时在内存里（design §4.5）。链上存的是
     *   「永不 reject」的那一节，所以一次失败不打断后面的发送。
     * - **不审计**：结果只回给模型，不落盘（PRD R8）。
     * - **不可撤回**：这个 promise 成功返回时，文件已经在群里了（design §4.1）。
     *
     * 路径与大小**不在这里**判：那是 `outbound.resolveWorkspaceFile` 的事，而且
     * 必须在 `readFile` 之前就判掉（PRD R4）。
     *
     * @param {string} bindingId
     * @param {{ realPath: string, name: string, bytes: number,
     *   kind: 'image' | 'file' }} file - `resolveWorkspaceFile` 的返回值
     * @returns {Promise<{ name: string, kind: string, bytes: number, mediaId: string,
     *   via: 'reply' | 'push' }>}
     */
    sendAttachment(bindingId, file) {
      const previous = sendChains.get(bindingId) ?? Promise.resolve()
      const run = previous.then(() => deliverAttachment(bindingId, file))
      sendChains.set(bindingId, run.then(() => undefined, () => undefined))
      return run
    },
  }
}
