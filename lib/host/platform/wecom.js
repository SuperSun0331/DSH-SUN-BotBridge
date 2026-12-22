/**
 * 企业微信平台适配器 —— 一次搬迁，不是一次改写。
 *
 * 上半部分（建连、状态、SDK 兜底）逐行搬自原来的 `bot/client.js`：
 *
 * - SDK 自己负责重连/退避/心跳，这里只镜像它的状态；
 * - 每个回调都过 `safe()`：EventEmitter 的监听器里抛异常会把宿主带走（PRD R6）；
 * - SDK **惰性加载**：少装了依赖应该表现为「这一行机器人离线」，而不是「插件
 *   起不来」。
 *
 * 下半部分（`send`）是这次新增的**平台无关出口**：
 *
 * - `send(文本, ctx)` ⇒ `replyStream(frame, streamId, text, finish)`。企微的答复
 *   是挂在触发消息那一帧的 `req_id` 上的**被动回复**，窗口只有几秒，所以一轮的
 *   **第一次 send 必须立刻发出**（router 发的那句「已收到，正在处理…」就是它）：
 *   那一帧既占住了窗口，也把 `streamId` 定下来，后面每一帧都替换同一个气泡。
 * - `send({ kind: 'file', … }, ctx)` ⇒ 上传素材 + 被动回复（有帧时）+ 主动推送
 *   （兜底）。**这一段是从 router 搬过来的**：媒体是企微的唱法（`media_id`、
 *   `replyMedia`/`sendMediaMessage`），不该让路由知道；搬过来之后飞书只要在
 *   `send` 里拒绝文件请求即可，路由一个字都不用改。文案前缀
 *   （`上传失败：` / `发送失败：`）是**模型可见**的（工具结果原样读它），不要动。
 */
import { normalizeInbound } from '../ingest.js'
import { createAdapterControls, isFileRequest, loadSdk, messageOf } from './shared.js'

/**
 * @typedef {'connecting' | 'online' | 'offline'} WecomStatus
 */

/**
 * 企微帧 → `inbound`，再补两件**平台侧**的事实。
 *
 * `ingest.js` 一个字都没改（它是企微帧形状的唯一知识来源）；这里只补两件它管不到
 * 的事：
 *
 * - `mentionsBot`：企微只在被 @ 的时候才把群消息投给机器人，帧里**没有** mention
 *   字段，所以「到达即是 @」。填 `true` 是为了让 router 那道 @ 门禁对企微是空操作
 *   ——飞书那边它才需要真的判（AC-4）。
 * - `nameCandidate`：帧里没有名字，`''` 表示「平台没给」。显示名仍由 router 从
 *   正文开头那个 `@显示名` 读（`ingest` 的 `readMention`，未改），票表机制照旧。
 *
 * @param {any} body - `frame.body`
 * @returns {any | null} `null` = 这一帧连路由都进不去
 */
export function normalizeWecomInbound(body) {
  const inbound = normalizeInbound(body)
  if (inbound === null) return null
  return { ...inbound, mentionsBot: true, nameCandidate: '' }
}

/**
 * 这一条消息的**平台私有回复上下文**。router 只把它原样带回来。
 *
 * `streamId` 在这里定：它是企微的唱法（同一个 `streamId` = 同一个气泡），不是
 * 路由的规则。格式沿用改造前的 `str_<msgid>`，好让日志与排障对得上老记录。
 *
 * @param {any} frame - 原始 WsFrame，被动回复靠它的 `req_id`
 * @param {{ msgid: string, chatId: string, chatType: string }} inbound
 */
function replyContextOf(frame, inbound) {
  return {
    frame,
    streamId: `str_${inbound.msgid}`,
    msgid: inbound.msgid,
    chatId: inbound.chatId,
    chatType: inbound.chatType,
  }
}

/**
 * @param {object} input
 * @param {any} input.credentials - `{ botId, secret }`
 * @param {{ onStatus?: Function, onMessage?: Function, onError?: Function }} input.hooks
 * @param {{ info: Function, warn: Function }} [input.log]
 * @param {any} [input.sdk] - 测试注入；生产省略
 */
export function createWecomConnection({ credentials, hooks = {}, log, sdk }) {
  const botId = typeof credentials?.botId === 'string' ? credentials.botId.trim() : ''
  const secret = typeof credentials?.secret === 'string' ? credentials.secret.trim() : ''
  const logger = log ?? { info () {}, warn () {} }
  const { safe, getStatus, setStatus, reportError } = createAdapterControls({
    log: logger,
    prefix: `bot ${botId}: `,
    hooks,
  })
  /** @type {any | null} */
  let client = null
  let disposed = false

  function start() {
    if (disposed || client !== null) return
    try {
      // SDK 解析、导出检查与构造放在同一个 try 里：少装依赖、SDK 形状变了、构造
      // 抛异常，三种失败都要在面板上留下一条可排查的红字（AC-3），而不是只有一句
      // 日志和一行「离线」。
      const loaded = loadSdk('@wecom/aibot-node-sdk', sdk)
      const SDK = loaded?.WSClient !== undefined ? loaded : (loaded?.default ?? loaded)
      const WSClient = SDK?.WSClient ?? SDK?.default?.WSClient ?? SDK
      if (typeof WSClient !== 'function') {
        throw new Error('@wecom/aibot-node-sdk has no WSClient export')
      }
      client = new WSClient({
        botId,
        secret,
        heartbeatInterval: 30_000,
        reconnectInterval: 1_000,
        maxReconnectAttempts: -1,   // 桥必须熬过一次抖动
        maxAuthFailureAttempts: 3,  // 但被吊销的 secret 不能无限重试
        requestTimeout: 15_000,
      })
    } catch (error) {
      logger.warn(`bot ${botId}: 建不起来：${messageOf(error)}`)
      client = null
      setStatus('offline')
      reportError(error)
      return
    }

    try {
      client.on('connected', safe(() => setStatus('connecting'), 'connected'))
      client.on('authenticated', safe(() => setStatus('online'), 'authenticated'))
      client.on('disconnected', safe(() => setStatus('offline'), 'disconnected'))
      client.on('reconnecting', safe(attempt => logger.warn(`bot ${botId}: reconnecting #${attempt}`), 'reconnecting'))
      client.on('error', safe((error) => {
        setStatus('offline')
        reportError(error)
      }, 'error'))

      client.on('message', safe((payload) => {
        const body = payload?.body ?? payload?.data ?? null
        if (body === null || typeof body !== 'object') return
        const inbound = normalizeWecomInbound(body)
        if (inbound === null) {
          // 改造前这条日志在 router 里（它当时自己做归一化）。归一化搬到适配器，
          // 这条日志也跟着来——否则「某条帧被丢了」在日志里会彻底消失。
          logger.warn(`bot ${botId}: unroutable frame (msgtype=${body?.msgtype})`)
          return
        }
        // 整个监听器已经过 safe()：宿主级异常到这里就停了。回调本身再包一层没有
        // 意义，但 `hooks.onMessage` 是外部代码（router），所以让它在这一行的栈里
        // 抛出来，由外层那条 safe() 记成一行 warn。
        hooks.onMessage?.(inbound, replyContextOf(payload, inbound))
      }, 'message'))
    } catch (error) {
      // 适配器层契约是「start 绝不抛」：注册监听器失败也要回到 offline 且可重试，
      // 否则 client 非空会拦住下一次 start，状态永远停在 connecting。
      logger.warn(`bot ${botId}: listen failed: ${messageOf(error)}`)
      client = null
      setStatus('offline')
      reportError(error)
      return
    }

    setStatus('connecting')

    try {
      client.connect()
    } catch (error) {
      logger.warn(`bot ${botId}: connect failed: ${messageOf(error)}`)
      // 同步建连失败也要把原因落到面板（AC-3）；清掉 client 才允许下一次 start
      // 重试（client 非空时 start 会直接返回）。
      client = null
      setStatus('offline')
      reportError(error)
    }
  }

  function stop() {
    disposed = true
    const current = client
    client = null
    if (current !== null) {
      try {
        current.disconnect()
      } catch {
        // 卸载期间断连失败没有补救手段，也不该抛。
      }
    }
    setStatus('offline')
  }

  /**
   * 上传 + 发一条媒体消息，`send` 的文件分支。
   *
   * 为什么 `media_id` 的缓存挂在 `ctx.cache`（一个 router 持有的 Map）上：那一轮
   * 跑完 `pending` 就被置空，缓存跟着消失——**缓存不许跨回合，更不许跨重启**
   * （PRD R8 / design §4.4）。谁掌握「一轮」的生命周期，谁决定缓存何时死；键
   * （路径 + 内容指纹）由 router 算，因为它才知道文件是从哪读的。
   *
   * @param {any} request - `{ kind: 'file', buffer, name, mediaType }`
   * @param {any} ctx
   * @returns {Promise<{ via: 'reply' | 'push', mediaId: string }>}
   */
  async function sendFile(request, ctx) {
    if (client === null) throw new Error('上传失败：这个机器人当前没有连接')
    if (typeof client.uploadMedia !== 'function') throw new Error('上传失败：当前 SDK 版本不支持上传素材')
    const buffer = Buffer.isBuffer(request.buffer) ? request.buffer : null
    if (buffer === null) throw new Error('上传失败：没有读到文件内容')
    const name = typeof request.name === 'string' && request.name !== '' ? request.name : 'file'
    const mediaType = request.mediaType === 'image' ? 'image' : 'file'

    const cacheKey = typeof ctx?.cacheKey === 'string' ? ctx.cacheKey : ''
    const cache = ctx?.cache instanceof Map ? ctx.cache : null
    let mediaId = cache !== null && cacheKey !== '' ? cache.get(cacheKey) : undefined

    // 键是「路径 + 内容指纹」：同一个回合里模型把 `chart.png` 重新生成一遍再发，
    // 按路径命中缓存就会发出**旧内容**。一条不可撤回的消息发错版本，比多传一次贵
    // 得多（design §4.4）。
    if (typeof mediaId !== 'string' || mediaId === '') {
      let uploaded
      try {
        uploaded = await client.uploadMedia(buffer, { type: mediaType, filename: name })
      } catch (error) {
        throw new Error(`上传失败：${messageOf(error)}`)
      }
      mediaId = typeof uploaded?.media_id === 'string' ? uploaded.media_id : ''
      if (mediaId === '') throw new Error('上传失败：企微没有返回 media_id')
      if (cache !== null && cacheKey !== '') cache.set(cacheKey, mediaId)
    }

    // 有帧就挂在触发消息上回复（文档写法，群里看得出是回这条 @ 的）；没有帧
    // ——本轮没在跑，例如队列外的重复调用——或被动回复失败，就主动推送。
    const frame = ctx?.frame
    const hasFrame = frame !== undefined && frame !== null
    if (hasFrame && typeof client.replyMedia === 'function') {
      try {
        await client.replyMedia(frame, mediaType, mediaId)
        return { via: 'reply', mediaId }
      } catch (error) {
        logger.warn(`bot ${botId}: replyMedia failed (${messageOf(error)}), falling back to sendMediaMessage`)
      }
    }

    const target = typeof ctx?.target === 'string' ? ctx.target.trim() : ''
    if (target === '') throw new Error('发送失败：这个绑定还没有群或私聊地址')
    if (typeof client.sendMediaMessage !== 'function') {
      throw new Error('发送失败：当前 SDK 版本不支持媒体消息')
    }
    try {
      await client.sendMediaMessage(target, mediaType, mediaId)
    } catch (error) {
      throw new Error(`发送失败：${messageOf(error)}`)
    }
    return { via: 'push', mediaId }
  }

  /**
   * 回一条到来源会话。
   *
   * @param {string | { kind: 'file' }} content - 文本，或一个文件请求（见上方注释）
   * @param {any} ctx - 平台私有上下文：`{ frame, streamId, finish, target, cache, cacheKey }`
   * @returns {Promise<{ via: 'reply' | 'push', mediaId?: string }>}
   */
  async function send(content, ctx) {
    if (isFileRequest(content)) return sendFile(content, ctx)
    if (client === null) throw new Error('这个机器人当前没有连接')
    if (typeof client.replyStream !== 'function') throw new Error('当前 SDK 版本不支持流式回复')
    const text = typeof content === 'string' ? content : String(content ?? '')
    // `finish: true` 关掉当前气泡；`false` 让后面几帧继续替换它。第一次 send
    // （router 的 ACK）就是这个流的开场，被动回复窗口由它占住。
    await client.replyStream(ctx?.frame, ctx?.streamId, text, ctx?.finish === true)
    return { via: 'reply' }
  }

  return {
    platform: 'wecom',
    botId,
    start,
    stop,
    getStatus,
    send,

    /**
     * 主动推送（不绑回调帧）。**目前只有 n8n 网口用**：群里的回包全部走 `send`。
     *
     * 它是企微专属能力，平台层没有对应物，所以 router 不认识它；n8n 那一路行为
     * 因此一个字都没变（见 runtime 里的最小适配）。
     *
     * @param {string} chatId
     * @param {any} body - 企微消息体（`{ msgtype: 'markdown', markdown: { content } }`）
     */
    async sendMessage(chatId, body) {
      if (client === null) throw new Error('这个机器人当前没有连接')
      return client.sendMessage(chatId, body)
    },

    /**
     * 下载并解密一个附件（图片 / 文件 / 视频）。
     *
     * 企微给的是加密 URL + 每条唯一的 `aeskey`，解密是 SDK 的
     * `WSClient.downloadFile(url, aesKey)` 干的事——这里只做两件事：确认连接还
     * 活着（没连上就没有 access token，下载必然失败），以及把返回值收紧成
     * `{ buffer, filename }`，别把 SDK 的整个对象漏出去。
     *
     * 失败照常抛：调用方（`attachment.js`）会把异常翻成一句中文提示，不往上抛。
     *
     * @param {string} url
     * @param {string} [aesKey]
     * @returns {Promise<{ buffer: Buffer, filename?: string }>}
     */
    async downloadFile(url, aesKey) {
      if (client === null) throw new Error('这个机器人当前没有连接')
      if (typeof client.downloadFile !== 'function') throw new Error('当前 SDK 版本不支持下载附件')
      const result = await client.downloadFile(url, typeof aesKey === 'string' && aesKey !== '' ? aesKey : undefined)
      return { buffer: result?.buffer, filename: result?.filename }
    },
  }
}
