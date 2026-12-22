/**
 * Inbound frame → the handful of fields the router actually gates on.
 *
 * The shapes here come from `@wecom/aibot-node-sdk@1.0.7`
 * (`dist/types/message.d.ts`): a group message carries `chatid`, `chattype:
 * "group"`, `msgid`, `from.userid` and one type-specific payload. Everything is
 * read defensively — the SDK's `BaseMessage` is `[key: string]: any`, so a field
 * we assume exists is a field that can be `undefined` at 3am.
 *
 * 一条消息现在有两个可投递的部分：文字（`extractText`）和附件
 * （`extractAttachments`）。以前只有前者，图片/文件消息等于「没收到」；
 * 现在两者的任一非空都算「用户说了话」。附件不止来自顶层：`quote`（引用块）
 * 里的图片/文件同样是用户特意指过来的东西，`extractAttachments` 一并收。
 *
 * 还有第三个、只读的部分：群消息正文开头那个 `@显示名`。企微的帧里没有 mention
 * 字段（M0 实测只有纯文本），所以正文开头是机器人名字**唯一**出现过的地方——
 * `readMention` 把名字读出来交给绑定表，`stripMention` 只负责把前缀剥掉。
 */

/** WeCom's own cap on one streamed reply body, in UTF-8 bytes. */
export const REPLY_MAX_BYTES = 20_480

/**
 * Pull the group-visible text out of whichever message type arrived.
 *
 * @param {any} body
 * @returns {string | null} `null` when the message carries no text at all
 *   (image/file/video) — the caller decides whether that is worth a reply.
 */
export function extractText(body) {
  if (body === null || typeof body !== 'object') return null
  switch (body.msgtype) {
    case 'text':
      return typeof body.text?.content === 'string' ? body.text.content : null
    case 'voice':
      // WeCom already ran ASR; `content` is the transcript.
      return typeof body.voice?.content === 'string' ? body.voice.content : null
    case 'mixed': {
      const items = Array.isArray(body.mixed?.msg_item) ? body.mixed.msg_item : []
      const parts = items
        .filter(item => item?.msgtype === 'text' && typeof item.text?.content === 'string')
        .map(item => item.text.content)
      return parts.length === 0 ? null : parts.join('\n')
    }
    default:
      return null
  }
}

/**
 * @typedef {object} AttachmentRef
 * @property {'image' | 'file' | 'video'} kind
 * @property {string} url - 已加密的下载地址（五分钟有效）。
 * @property {string} [aesKey] - 长连接模式下每条唯一的解密密钥。
 * @property {boolean} [quoted] - 这份来自消息的引用块（`quote`），不是正文。
 */

/**
 * 把一条消息里的附件挑出来。
 *
 * 以前 image/file/video 在 `extractText` 里直接返回 `null`，整条消息就被当成
 * 「没问问题」丢掉——只发一张图等于没发。现在图片 / 文件 / 视频都带上
 * `url` + `aeskey`，由 SDK 下载解密（不自己实现加解密），这里只负责把它们
 * 从各种消息形态里捞出来，形状照 SDK 的 `ImageContent` / `FileContent` /
 * `VideoContent` / `MixedMsgItem`。
 *
 * **引用块也算正文的附件。** 在群里「引用」一条图片消息再 @ 机器人是最自然的
 * 用法（「介绍一下这张梗图」），而企微这时给的是一句 `msgtype:"text"` 的正文
 * 加一个 `quote:{msgtype:"image",...}` ——图片**只在 quote 里**，顶层没有任何
 * media 字段。只看顶层就等于把用户特意指过来的那张图扔了：agent 收到一句
 * 「介绍一下这张梗图」，手里没有图。
 *
 * 正文与 `quote` 的字段形状完全一致（`msgtype` + 同名载荷），所以两者走同一
 * 个读取函数，只有 `quoted` 一位不同——下游据此把提示写成「引用的附件」。
 *
 * @param {any} body
 * @returns {AttachmentRef[]} 没有附件就是空数组；正文的在前，引用的在后
 */
export function extractAttachments(body) {
  if (body === null || typeof body !== 'object') return []

  /**
   * @param {'image' | 'file' | 'video'} kind
   * @param {any} content
   * @param {boolean} quoted
   * @returns {AttachmentRef | null}
   */
  const one = (kind, content, quoted) => {
    const url = typeof content?.url === 'string' ? content.url : ''
    if (url === '') return null
    const ref = { kind, url }
    const aesKey = typeof content?.aeskey === 'string' && content.aeskey !== '' ? content.aeskey : undefined
    if (aesKey !== undefined) ref.aesKey = aesKey
    if (quoted) ref.quoted = true
    return ref
  }

  /**
   * 一个「消息形状」里的附件：顶层消息与 `quote` 共用这一套字段。
   *
   * @param {any} container
   * @param {boolean} quoted
   * @returns {AttachmentRef[]}
   */
  const fromContainer = (container, quoted) => {
    if (container === null || typeof container !== 'object') return []
    switch (container.msgtype) {
      case 'image':
      case 'file':
      case 'video': {
        const item = one(container.msgtype, container[container.msgtype], quoted)
        return item === null ? [] : [item]
      }
      case 'mixed': {
        const items = Array.isArray(container.mixed?.msg_item) ? container.mixed.msg_item : []
        const out = []
        for (const item of items) {
          // 混排里的文字由 `extractText` 负责，这里只收图片。
          if (item?.msgtype !== 'image') continue
          const ref = one('image', item.image, quoted)
          if (ref !== null) out.push(ref)
        }
        return out
      }
      default:
        return []
    }
  }

  // 同一条 url 既出现在正文又出现在引用里时只收一次（转发自己的消息会这样）：
  // 落两份同样的图片没有任何意义，而位置变化会让幂等键跟着变。
  const out = []
  const seen = new Set()
  for (const ref of [...fromContainer(body, false), ...fromContainer(body.quote, true)]) {
    if (seen.has(ref.url)) continue
    seen.add(ref.url)
    out.push(ref)
  }
  return out
}

/**
 * @typedef {object} Inbound
 * @property {string} msgid
 * @property {string} chatId
 * @property {'single' | 'group'} chatType
 * @property {string} senderId
 * @property {string} msgtype
 * @property {string} text
 * @property {string} quoteText - 引用块里的文字（没有就是空串）
 * @property {AttachmentRef[]} attachments
 */

/** 引用正文最多带过去多少字节。引用是上下文，不该把整段群聊搬进提示词。 */
const QUOTE_MAX_BYTES = 2_000

/**
 * 把引用块里的**文字**读出来。
 *
 * 引用一条消息再 @ 机器人（「这个怎么处理」）是群里最省事的问法：被引用的内容
 * 不在正文里，只在 `quote` 里。以前只读顶层文字，这段上下文整个丢掉，模型只能
 * 看见一句「这个怎么处理」——「这个」指什么，它永远不知道。
 *
 * 引用的语音也走这里：企微已经跑过 ASR，`voice.content` 就是转录文本。
 * 图片 / 文件 / 视频的引用不带文字，由 `extractAttachments` 收。
 *
 * @param {any} body
 * @returns {string} 已 trim、已按字节截断；没有引用文字就是空串
 */
export function extractQuoteText(body) {
  if (body === null || typeof body !== 'object') return ''
  const quote = body.quote
  if (quote === null || typeof quote !== 'object') return ''
  const content = quote[quote.msgtype]?.content
  if (typeof content !== 'string') return ''
  const text = content.trim()
  if (text === '') return ''
  return truncateUtf8(text, QUOTE_MAX_BYTES, '…（引用过长已截断）')
}

/**
 * Normalize one WS `message` payload.
 *
 * @param {any} body - `frame.body`
 * @returns {Inbound | null} `null` when the frame cannot be routed at all.
 */
export function normalizeInbound(body) {
  if (body === null || typeof body !== 'object') return null
  if (typeof body.msgid !== 'string' || body.msgid === '') return null

  const chatType = body.chattype === 'single' ? 'single' : 'group'
  // A single chat has no `chatid`; the peer is the userid.
  const chatId = typeof body.chatid === 'string' && body.chatid !== ''
    ? body.chatid
    : (chatType === 'single' ? String(body.from?.userid || '') : '')
  if (chatId === '') return null

  const text = extractText(body)
  return {
    msgid: body.msgid,
    chatId,
    chatType,
    senderId: String(body.from?.userid || ''),
    msgtype: String(body.msgtype || ''),
    text: text === null ? '' : text,
    quoteText: extractQuoteText(body),
    attachments: extractAttachments(body),
  }
}

/**
 * Split the leading @mention off a group text.
 *
 * WeCom delivers `"@机器人 帮我看看"` verbatim — it does not strip the mention for
 * the bot, and the frame carries no mention field at all (only `aibotid`, which
 * is a key, not a name). So the head of the group text is the *only* place the
 * bot's own display name is ever spelled out, and this is where it is read off.
 *
 * The name is the first token after `@` (`[^\s@＠]+`). Consequence, documented
 * rather than hidden: a display name containing a space yields only its first
 * word, and `@张三 正文` — a message where the human @'d somebody else — is
 * indistinguishable from a mention of the bot. Neither is a bug we can fix
 * here; the binding table's manual override (PRD R4) and its vote counting
 * (PRD Q1) are the ways out.
 *
 * `text` is exactly what {@link stripMention} used to return, including the
 * trim, so routing behaviour does not move by one byte.
 *
 * Full-width `＠` is included because a Chinese IME produces it.
 *
 * @param {string} text
 * @returns {{ text: string, name: string }} `name` is `''` when the text does
 *   not start with a mention, or starts with a bare `@` and nothing follows.
 */
export function readMention(text) {
  const raw = typeof text === 'string' ? text : ''
  const match = /^\s*[@＠]([^\s@＠]*)[\s　]?/.exec(raw)
  if (match === null) return { text: raw.trim(), name: '' }
  return {
    text: raw.slice(match[0].length).trim(),
    name: typeof match[1] === 'string' ? match[1].trim() : '',
  }
}

/**
 * Remove the leading @mention WeCom keeps in the group text.
 *
 * Kept as a one-line wrapper over {@link readMention} so every existing caller
 * and test keeps its contract: a message that is only a mention collapses to
 * `''`, which the router treats as "no question asked".
 *
 * @param {string} text
 * @returns {string}
 */
export function stripMention(text) {
  return readMention(text).text
}

/**
 * Clamp a reply to WeCom's byte budget without splitting a character.
 *
 * @param {string} text
 * @param {number} [maxBytes]
 * @param {string} [suffix]
 * @returns {string}
 */
export function truncateUtf8(text, maxBytes = REPLY_MAX_BYTES, suffix = '\n\n…（内容过长已截断）') {
  const value = typeof text === 'string' ? text : ''
  const size = Buffer.byteLength(value, 'utf8')
  if (size <= maxBytes) return value

  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  const budget = Math.max(0, maxBytes - suffixBytes)
  let used = 0
  let out = ''
  for (const char of value) {
    const bytes = Buffer.byteLength(char, 'utf8')
    if (used + bytes > budget) break
    used += bytes
    out += char
  }
  return out + suffix
}
