/**
 * 飞书事件体 → 与企微**同构**的 `inbound`。
 *
 * 两份归一化分开写（`ingest.js` 管企微帧、这里管飞书事件）是 design §3 的决定：
 * 两家的帧形状毫无关系，硬塞进一个函数只会得到一堆 `if (platform)`。但它们**出口
 * 的形状必须一样**，否则 router 会在某一家上踩到另一家没有的前提：
 *
 * ```
 * { msgid, chatId, senderId, chatType: 'group' | 'single',
 *   text, mentionsBot, nameCandidate, botIdentityKnown, unsupported }
 * ```
 *
 * 字段来源（全部只用设计里核实过的路径，不猜）：
 *
 * - `msgid`       ← `message.message_id`（**去重键**，飞书会重复投递）
 * - `chatId`      ← `message.chat_id`（**群与 p2p 都有**，与企微单聊帧不同）
 * - `senderId`    ← `sender.sender_id.open_id`（只用于准入与展示）
 * - `chatType`    ← `chat_type === 'p2p' ? 'single' : 'group'`
 * - `text`        ← `JSON.parse(message.content).text`，去掉 `@_user_1` 占位
 * - `mentionsBot` ← 群消息里**有一条 mention 的 `id.open_id` 等于本机器人的 open_id**
 * - `nameCandidate` ← 那一条（**只那一条**）的 `name`
 * - `botIdentityKnown` ← 我们是否知道自己的 open_id（见下）
 *
 * `content` 是**JSON 字符串**，不是对象 —— 这是飞书事件体最容易踩的一脚：
 * `String(content)` 会得到 `'{"text":"…"}'` 这串字面量并原样注入提示词。
 */

/**
 * 「谁被 @ 了」这条判据，只有 open_id 说得清。
 *
 * 飞书**不给**「这条消息有没有 @ 机器人」这个布尔字段：事件里只有一个
 * `mentions[]`，每一项是「这条消息 @ 了谁」（`key` 是正文里的占位符、`id.open_id`
 * 是被 @ 的那个人）。所以「@ 了机器人没有」= 拿自己的 open_id 去里面找一条。
 *
 * 曾经这里写的是「`mentions` 非空就算 @ 了我」（`mentions.length > 0`），那是一个
 * **会替同事作答**的偏差：群里 @ 了张三，机器人照样进会话、照样回群，还把张三的
 * 名字学成了自己的名字（复审 2026-12-14 复现）。判据不能靠「有人被 @」。
 *
 * 自己的 open_id 从 `GET /open-apis/bot/v3/info` 拿（一连接一个应用，取一次就够），
 * 由 `feishu.js` 注入进来；拿不到时 `botOpenId === ''`，此时**不许猜**：
 * 群消息一律判成「没 @ 我」（`botIdentityKnown: false`），宁可漏答一次。
 */

/** 正文里的 @ 占位符：`@_user_1`、`@_user_12`（每条事件里按 mentions 顺序编号）。 */
const MENTION_PLACEHOLDER = /@_user_\d+/g

/** @ 所有人。飞书文本里是 `@_all`，不是某个人的 `@_user_N`。 */
const MENTION_ALL = /@_all(?![A-Za-z0-9_])/g

/**
 * @param {unknown} value
 * @returns {string} 去掉首尾空白的字符串；非字符串一律空串
 */
function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 读出文本消息的正文。
 *
 * 解析失败返回空串（而不是抛）：一条天气事件的 content 坏掉不该打挂监听器，而
 * 空正文会走 router 那句「在的，直接说你的问题就行」，用户知道发丢了。
 *
 * @param {unknown} content - `message.content`：**JSON 字符串**
 * @returns {string}
 */
export function parseTextContent(content) {
  if (typeof content !== 'string' || content === '') return ''
  let parsed
  try {
    parsed = JSON.parse(content)
  } catch {
    return ''
  }
  return typeof parsed?.text === 'string' ? parsed.text : ''
}

/**
 * 去掉 @ 占位符。
 *
 * 群里一条「@机器人 磁盘满了」的正文是 `'@_user_1 磁盘满了'`：占位符是传输层加的，
 * 模型看到它只会问「`@_user_1` 是谁」。换成空格而不是直接删，是因为
 * `'在吗@_user_1 帮我看下'` 里删掉会粘成一个词。
 *
 * 只折平连续的空格/制表符，**不碰换行**：多行正文是用户打的字，不能吃掉。
 *
 * @param {string} raw
 * @returns {string}
 */
export function stripMentions(raw) {
  const value = typeof raw === 'string' ? raw : ''
  return value
    .replace(MENTION_PLACEHOLDER, ' ')
    .replace(MENTION_ALL, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

/**
 * 把一条飞书消息资源（图片/文件）编码成 router + attachmentStore 能携带的
 * 下载引用。attachmentStore 只要求 `url` 是非空字符串；真正的下载由飞书适配器
 * `downloadFile()` 解码后走 `im.v1.messageResource.get`（拿二进制流）完成。
 *
 * @param {string} messageId 消息 id（下载接口路径参数）
 * @param {string} fileKey   `image_key` 或 `file_key`
 * @param {'image' | 'file'} kind
 * @returns {string}
 */
export function makeFeishuResourceRef(messageId, fileKey, kind) {
  return `feishu-resource:${encodeURIComponent(messageId)}:${encodeURIComponent(fileKey)}:`
    + (kind === 'image' ? 'image' : 'file')
}

/**
 * 解回 {@link makeFeishuResourceRef} 的引用。不是这种引用（比如企微的加密 URL）时
 * 返回 null——飞书适配器的 `downloadFile` 只认自己这一种。
 *
 * @param {unknown} ref
 * @returns {{ messageId: string, fileKey: string, kind: 'image' | 'file' } | null}
 */
export function parseFeishuResourceRef(ref) {
  if (typeof ref !== 'string' || !ref.startsWith('feishu-resource:')) return null
  const parts = ref.slice('feishu-resource:'.length).split(':')
  if (parts.length !== 3) return null
  try {
    const messageId = decodeURIComponent(parts[0])
    const fileKey = decodeURIComponent(parts[1])
    if (messageId === '' || fileKey === '') return null
    if (parts[2] !== 'image' && parts[2] !== 'file') return null
    return { messageId, fileKey, kind: parts[2] }
  } catch {
    return null
  }
}

/**
 * `message.content` 是一个 JSON 字符串；解析失败/不是对象时给 null，由调用方
 * 决定是空正文还是缺附件。
 *
 * @param {unknown} content
 * @returns {Record<string, any> | null}
 */
function parseContentObject(content) {
  if (typeof content !== 'string' || content === '') return null
  try {
    const parsed = JSON.parse(content)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * 一条 `im.message.receive_v1` 事件 → `inbound`。
 *
 * 入参是事件体里**带 `sender` / `message` 的那一层**（`payload.event`）。真实
 * SDK 的 `EventDispatcher` 会事先把 `{ schema, header, event }` 摊平，所以线上
 * handler 拿到的正是这一层；完整信封由 `feishu.js` 那边兜（见那里的注释）。
 *
 * `options.botOpenId` 是**本机器人自己的 open_id**（`bot/v3/info` 拿到的）。它决定
 * 群消息算不算对我们说话，见文件头。拿不到就传空串——那会让所有群消息判成
 * 「没 @ 我」，而不是退回「有人被 @ 就算」。
 *
 * @param {any} event - 事件体里的 `event` 对象（不是外层带 `schema`/`header` 的那个）
 * @param {{ botOpenId?: string }} [options]
 * @returns {{
 *   msgid: string, chatId: string, senderId: string,
 *   chatType: 'group' | 'single', text: string, mentionsBot: boolean,
 *   nameCandidate: string, botIdentityKnown: boolean, unsupported: boolean,
 *   msgtype: string, quoteText: string, attachments: any[],
 * } | null} `null` = 连路由都进不去（没有 message_id 或 chat_id）
 */
export function normalizeFeishuInbound(event, options = {}) {
  const message = event?.message
  if (message === null || typeof message !== 'object') return null

  const msgid = text(message.message_id)
  // chat_id 是飞书**唯一**的投递地址：群和 p2p 都有。缺了它这条消息没有回处，
  // 硬路由等于让 router 拿一个空地址去建会话。
  const chatId = text(message.chat_id)
  if (msgid === '' || chatId === '') return null

  const chatType = message.chat_type === 'p2p' ? 'single' : 'group'
  const isGroup = chatType === 'group'
  const msgtype = text(message.message_type)
  const mentions = Array.isArray(message.mentions) ? message.mentions : []
  const botOpenId = text(options?.botOpenId)

  // 「被 @ 的是我」只能靠 open_id 比：`mentions` 里每一项是「@ 了谁」。
  const selfMention = botOpenId === ''
    ? undefined
    : mentions.find((item) => {
        const openId = item?.id?.open_id
        return typeof openId === 'string' && openId !== '' && openId === botOpenId
      })

  const isText = msgtype === 'text'
  const body = isText ? stripMentions(parseTextContent(message.content)) : ''
  // 图片 / 文件 / 视频：从 content 里取出 image_key / file_key，编码成 messageResource
  // 下载引用；正文仍为空。缺 key 或 JSON 坏掉时 attachments 为空 → 退回 unsupported
  // （router 会回一句「现在只支持文本/图片/文件/视频」之类的明确提示，不静默丢）。
  // 文件消息带 file_name，落盘时优先用它；图片没有文件名，由附件存储按内容嗅探扩展名。
  // 视频消息的 message_type 是 `media`（不是 video）：file_key 是视频本体，
  // image_key 是封面不下载（也不该把封面当附件）。messageResource.get 的 type
  // 只接受 image | file，所以下载引用仍然编码成 file。
  const attachments = []
  if (msgtype === 'image' || msgtype === 'file') {
    const content = parseContentObject(message.content)
    if (msgtype === 'image') {
      const imageKey = text(content?.image_key)
      if (imageKey !== '') {
        attachments.push({ kind: 'image', url: makeFeishuResourceRef(msgid, imageKey, 'image') })
      }
    } else {
      const fileKey = text(content?.file_key)
      if (fileKey !== '') {
        const ref = { kind: 'file', url: makeFeishuResourceRef(msgid, fileKey, 'file') }
        const fileName = text(content?.file_name)
        if (fileName !== '') ref.name = fileName
        attachments.push(ref)
      }
    }
  }
  if (msgtype === 'media') {
    const content = parseContentObject(message.content)
    const fileKey = text(content?.file_key)
    if (fileKey !== '') {
      const ref = { kind: 'video', url: makeFeishuResourceRef(msgid, fileKey, 'file') }
      const fileName = text(content?.file_name)
      if (fileName !== '') ref.name = fileName
      attachments.push(ref)
    }
  }

  return {
    msgid,
    chatId,
    senderId: text(event?.sender?.sender_id?.open_id),
    chatType,
    text: body,
    // 群里：只有 mentions 里那一条是**我自己**才算对我们说话（飞书按权限会把群里的
    // 每条消息都推过来）。p2p：对方就是直接对机器人说话，恒为 true，与 @ 无关。
    mentionsBot: isGroup ? selfMention !== undefined : true,
    // 名字只取**我自己那一条**的：`mentions[0]` 常常是某个同事，拿它当名字就是把
    // 机器人的显示名写成别人的名字（复审 2026-12-14 的 B 复现）。
    nameCandidate: isGroup && selfMention !== undefined ? text(selfMention.name) : '',
    // 自己的 open_id 拿不到 ⇒ 上面那个判据无法评估。真值单独给出，好让调用方
    // 记一条能看懂原因、而不是「这条消息没 @ 我」的日志。
    botIdentityKnown: botOpenId !== '',
    // 其它非文本（post / audio / sticker / interactive …）仍是明确不支持。
    unsupported: !isText && attachments.length === 0,
    // 与企微的 inbound 保持同构：router 对这几个字段不做平台判断，形状一致就
    // 不会在某个分支上踩到 undefined。
    msgtype,
    quoteText: '',
    attachments,
  }
}
