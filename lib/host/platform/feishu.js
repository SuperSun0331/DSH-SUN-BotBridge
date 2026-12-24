/**
 * 飞书平台适配器：官方 `@larksuiteoapi/node-sdk` 的**长连接**。
 *
 * 为什么是长连接而不是回调地址：桥跑在一个你不知道公网地址的机器上，而飞书要的
 * 是一个能验签、能被回调的 HTTPS 端点。`WSClient` 让机器人主动连出去，于是
 * 「收消息」和「回消息」都不需要任何入站网络配置（PRD 范围）。
 *
 * 三条硬约束，都来自真实 SDK 1.77.0（不是推测）：
 *
 * 1. `ws.start({ eventDispatcher })` 返回 `Promise<void>`，但**状态以回调为准**：
 *    `onReady` / `onReconnected` 才是真的连上了。所以 `getStatus()` 优先读
 *    `ws.getConnectionStatus().state`，读不到才退回镜像值——SDK 内部一次监听器
 *    抛异常就能吞掉一个回调，而面板不能因此说「在线」或「离线」。
 * 2. `onError` 是「最终失败」（重连也救不回来）。桥**不再自己拉重连循环**：SDK
 *    自带重连，两套循环会互相打架（design §8）。这里只把它转成一行红字。
 * 3. `ws.close({ force: false })` 幂等，但卸载会调它、重启也会调它，所以外面还
 *    有一道 `disposed` 标志。
 *
 * **两条「静默故障」的防线**（复审 2026-12-14 补）：
 *
 * - 凭据形状先自检。真 SDK 的 `WSClient.start()` 开头是
 *   `if (!/^cli_[0-9a-fA-F]{16}$/.test(appId)) { logger.error('invalid appId'); return }`
 *   ——它 **resolve，不 reject**。于是 `start()` 的 `catch` 里那段人话诊断永远跑不到，
 *   状态停在 `idle`→`offline`，`onError` 不触发，面板成了「离线、无原因」。所以
 *   建连之前自己判形状，不合法就把原因说出来、**不去调 `start()`**。
 * - 群里「是不是 @ 了我」要靠机器人自己的 open_id 比（`mentions` 里没有「@ 了机器
 *   人」这个布尔值）。它从 `GET /open-apis/bot/v3/info` 来（`bot.open_id`），拿不到
 *   就**不许猜**：群消息一律不进、并说清原因（判据见 `feishu-normalize.js`）。
 * - **SDK 的 HTTP 链路没有默认超时**：`httpInstance` 是 `axios.create()`，换
 *   tenant_access_token 那一段挂住时 `timeout` 参数还没机会起作用。取身份与发消息
 *   两条链路各套一条硬上限（`withDeadline`），否则是「永久 pending、没有任何回调、
 *   面板还是绿的」——静默故障里最难查的一种。
 * - **凭据不许进日志**：SDK 不传 `logger` 就回落到 `console.log`，而它会把换 token
 *   的原始 AxiosError 打出来（请求体里就是 `app_secret`）。Client / WSClient /
 *   EventDispatcher 三个构造都传同一个脱敏 logger，见 `createSdkLogger`。
 *
 * 凭据只活在闭包里：它们不进日志、不进 `/state`、不进错误文案。
 */
import { truncateUtf8 } from '../ingest.js'
import { normalizeFeishuInbound, parseFeishuResourceRef } from './feishu-normalize.js'
import { createAdapterControls, isFileRequest, loadSdk, messageOf } from './shared.js'

/** 长连接握手预算。SDK 自己还会重试，这个值只管「一次握手最多等多久」。 */
const HANDSHAKE_TIMEOUT_MS = 15_000

/**
 * 飞书自建应用的 appId 形状：`cli_` + 16 位十六进制。
 *
 * 与 SDK 内部那道检查**逐字对齐**（`WSClient.start()` 的第一行）。这里自己先判一次
 * 不是为了跟 SDK 重复，而是因为 SDK 那一下只是 `logger.error` + `return`：没有
 * 异常、没有回调，桥会安静地停在一个「离线且没有原因」的状态上。
 */
const APP_ID_PATTERN = /^cli_[0-9a-fA-F]{16}$/

/**
 * 「机器人自己的信息」接口。飞书 `client.bot` 只封装了 v4，v3 的 info 只能自己发。
 *
 * 返回体（**没有** `data` 那一层，与 `/open-apis/*` 的常规形状不同）：
 * `{ code: 0, msg: 'ok', bot: { activate_status, app_name, avatar_url, ip_white_list,
 *    open_id } }` —— 我们用到的只有 `bot.open_id`。
 */
const BOT_INFO_PATH = '/open-apis/bot/v3/info'

/**
 * 取身份这条 HTTP 的超时。
 *
 * 它只是 axios 那一层的**单次请求**超时：`client.request()` 在发出这条 GET 之前
 * 还要先换 tenant_access_token（见 {@link withDeadline}），而换 token 那一跳不受它
 * 约束。真正的兜底是外面那层 deadline，这里留着是为了让一次正常往返自己先报错。
 * 8 秒足够一次正常往返，又不会让人等太久。
 */
const BOT_INFO_TIMEOUT_MS = 8_000

/**
 * 回一条消息这条链路（`im.message.create`）的超时。
 *
 * 与取身份是**同一个坑**：真 SDK 的 `Client.request` 先跑 `formatPayload()` 换
 * tenant_access_token，而那个 `httpInstance` 是 `axios.create()`，没有默认超时。
 * 挂住时 `send()` 永不结算，`router.reply` 只在 **reject** 时 `markReplyFailed`
 * ⇒ 群里没答复、面板一条红字都没有（与 AC-3「失败要标红带原因」相反）。
 *
 * 这条链路是两次往返（换 token + 建消息），10 秒够用；再长的话群里已经空等一整轮。
 *
 * 已知取舍：到了点我们只是**不再等**，没法取消那个请求——它还在飞，极端情况下这条
 * 答复可能晚一步还是到了群里。所以超时那句话**不许把话说死**（写成「没有发出去」
 * 就是在陈述一件我们并不知道的事）：它说「可能没有发出，也可能稍后才到，请到群里
 * 确认」。宁可让人去群里看一眼，也不要一个永远不结算的 `send()`——后者连一句抱怨
 * 都没有。
 */
const SEND_TIMEOUT_MS = 10_000

/**
 * 附件上传/下载的超时。飞书官方限制：图片上传 ≤ 10 MB、文件上传 ≤ 30 MB；
 * 消息资源下载接口不带 Range 时只支持 <100 MB，超过要走 Range 分片（单片 ≤ 32 MB）。
 * 我们的入站附件上限已是 200 MB。30 MB 上传在慢网上十几秒很正常，所以每片给
 * 120 秒，但不能没有上限——SDK 的请求链同样可能挂死。
 */
const FEISHU_MEDIA_TIMEOUT_MS = 120_000
export const FEISHU_IMAGE_MAX_BYTES = 10 * 1024 * 1024
export const FEISHU_FILE_MAX_BYTES = 30 * 1024 * 1024
/** 没有从 attachmentStore 拿到 `maxBytes`（例如直接调用适配器）时的兜底上限。 */
export const FEISHU_DOWNLOAD_MAX_BYTES = 200 * 1024 * 1024
/** 飞书 Range 分片的单片大小；官方上限是 32 MB，取一半留余量。 */
export const FEISHU_RANGE_CHUNK_BYTES = 16 * 1024 * 1024
/** 不超过这个上限时仍走原来的单请求；超过 100 MB 才需要 Range。 */
const FEISHU_RANGE_THRESHOLD_BYTES = 100 * 1024 * 1024

/**
 * 飞书单条文本的截断预算。
 *
 * 飞书与企微的单条上限不是同一个数，但这里有意沿用 20KB 作为 v1 的统一预算
 * （router 那道闸门与面板都按同一预期说话）。用**飞书自己的常量**显式传给
 * `truncateUtf8`，不再靠省略参数去继承 `ingest.js` 的 `REPLY_MAX_BYTES`：
 * 两家的预算于是各自可改，改企微不会悄悄改飞书。
 */
export const FEISHU_REPLY_MAX_BYTES = 20_480

/**
 * 建连失败时跟在 SDK 原文后面的那句人话。
 *
 * 位置很关键：真 SDK（1.77.0）的 `WSClient.start()` **只 resolve、从不 reject**，
 * 所有失败都走 `onError`。所以这句提示必须挂在 `onError` 上；只写在 `start()` 的
 * `catch` 里等于永远不打印（复审 N3 实测）。
 */
const CONNECT_HINT = '——检查 appId/appSecret，以及开放平台「事件与回调」里的事件投递方式是否选了「长连接」'

/**
 * 「身份读不到」之后等多久才允许再问一次：1s → 2s → 4s → 8s → 16s → 32s → 60s。
 *
 * 为什么不是「一律 60 秒」（复审 2026-12-14 的 P1-4 第一版就是这个，第二版指出它
 * 的代价）：
 *
 * - 只挡日志、不挡请求 ⇒ 权限永久缺失时请求量 ∝ 群消息量；
 * - 一律挡 60 秒 ⇒ 把**瞬时**故障也挡一分钟。一次 8 秒超时（网线抖一下）之后，
 *   接下来一分钟的群消息全部被丢，而修前的行为是「下一条消息就重试」——为了省请求
 *   把「这一分钟里没人应」这个代价换进去，不值。
 *
 * 指数退避两头都占：一次抖动 ⇒ 1 秒之后的下一条群消息就能恢复（`[0]` 是第一次失败
 * 后的等待）；权限永久缺失 ⇒ 第一分钟里最多再补 5 次（1s/3s/7s/15s/31s 那一刻），
 * 之后每分钟 1 次，量级仍是「一分钟一次」。**不需要**分辨「超时 / 网络 / 403」——
 * 退避自己就有这个性质，而去分辨错误形状（AxiosError 的 code？业务 code？）只会多
 * 出一个会判错的地方。
 *
 * 一次成功就清零（见 `identityFailures`）。
 */
const IDENTITY_RETRY_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000]

/**
 * 第 `failures` 次连续失败之后要等多久。
 *
 * @param {number} failures - 连续失败次数（≥1）
 * @returns {number} 毫秒
 */
function identityRetryDelayMs(failures) {
  const ladder = IDENTITY_RETRY_BACKOFF_MS
  const index = Math.min(Math.max(failures, 1), ladder.length) - 1
  return ladder[index]
}

/** 这个错误是「我们自己的表到点了」，不是 SDK 报的失败。 */
const TIMED_OUT = Symbol('wecom-bridge.timed-out')

/**
 * 给一个「可能要很久、也可能永远不结算」的 Promise 套一条硬上限。
 *
 * 为什么必须有（复审 2026-12-14 用真 SDK 复现）：`Client.request({ timeout })` 的
 * `timeout` 管不到取 token 那一段。`Client.request` 的顺序是
 * `formatPayload()` → `tokenManager.getTenantAccessToken()` → `requestToken()` 里的
 * `httpInstance.post(...)`，而 `httpInstance = defaultHttpInstance` 是
 * `axios.create()`，**没有默认超时**。所以 token 端一次挂住（网络半开、代理黑洞、
 * 对端不回）就让整个 `request()` 永不结算。
 *
 * 后果不是「慢」而是「永久」：`identityPending` 永远 true、`botOpenId` 永远空、
 * 这一行的群消息永久全丢，`onError` **一次都不触发**（于是面板是绿的、那句人话
 * 红字永远不出现），`bootstrap()` 里 `await identity` 也不结算 ⇒ `starting` 永久
 * true。`send()` 同一条链路，同一张网。
 *
 * 超时后**不必**去取消底层请求（axios 那边没有可以插手的句柄）：`Promise` 只结算
 * 一次，底下的迟到结果会被这层丢掉；这里给 promise 挂的 `then` 也保证它不会变成
 * 一个未处理的 rejection。
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} reason - 超时抛出的那句话（已经能给人看）
 * @param {() => void} [onTimeout] - 到点时顺手释放底层资源（比如 destroy 资源流）
 * @returns {Promise<T>}
 */
function withDeadline(promise, ms, reason, onTimeout) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        onTimeout?.()
      } catch {
        // 释放资源失败不遮盖原本的超时原因。
      }
      const error = new Error(reason)
      error[TIMED_OUT] = true
      reject(error)
    }, ms)
    // 兜底计时器不该把进程吊着：宿主退出时没理由为了它多等 8 秒。
    if (typeof timer?.unref === 'function') timer.unref()
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isTimedOut(error) {
  return error !== null && typeof error === 'object' && error[TIMED_OUT] === true
}

/**
 * 把 SDK 的二进制流收成一个 Buffer。`messageResource.get` 的返回对象只给
 * `getReadableStream()` / `writeFile()`，没有现成的 Buffer。
 *
 * @param {AsyncIterable<unknown>} stream
 * @param {number} maxBytes - 超过这个字节数立即 destroy 流并抛错，不等读完
 * @returns {Promise<Buffer>}
 */
async function readStreamToBuffer(stream, maxBytes) {
  const chunks = []
  let total = 0
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > maxBytes) {
      try {
        stream.destroy?.()
      } catch {
        // 已经出错的流再 destroy 失败不值得盖住「超过上限」。
      }
      const limit = Math.round(maxBytes / 1024 / 1024)
      throw new Error(`文件超过 ${limit}MB，没有收下`)
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

/**
 * 从 SDK 的 response.headers 取大小写无关的头。Axios 1.x 的 AxiosHeaders 有
 * `.get()`；测试/旧版本给的是普通对象。两条路都收，避免因头名大小写漏判。
 *
 * @param {any} headers
 * @param {string} name
 * @returns {string}
 */
function responseHeader(headers, name) {
  if (headers === null || typeof headers !== 'object') return ''
  if (typeof headers.get === 'function') {
    try {
      const value = headers.get(name)
      if (value !== undefined && value !== null) return String(value).trim()
    } catch {
      // 落到下面的普通对象查找。
    }
  }
  const wanted = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue
    const value = headers[key]
    if (Array.isArray(value)) return String(value[0] ?? '').trim()
    return value === undefined || value === null ? '' : String(value).trim()
  }
  return ''
}

/**
 * 解析 `Content-Range: bytes start-end/total`（闭区间）。没有这个头返回 null：
 * 说明服务器没走分片（旧 fake / 忽略 Range），调用方退回整包读取。
 * 头在但格式不合法就抛，不能把半截响应当完整文件。
 *
 * @param {any} headers
 * @returns {{ start: number, end: number, total: number } | null}
 */
function parseContentRange(headers) {
  const raw = responseHeader(headers, 'content-range')
  if (raw === '') return null
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(raw)
  if (match === null) throw new Error(`飞书返回的 Content-Range 无法解析：${raw}`)
  const start = Number(match[1])
  const end = Number(match[2])
  const total = Number(match[3])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)
    || start > end || end >= total) {
    throw new Error(`飞书返回的 Content-Range 范围不合法：${raw}`)
  }
  return { start, end, total }
}

/**
 * SDK 自己的日志出口：**只输出能被安全打印的那部分**。
 *
 * 为什么必须给（复审 2026-12-14 用真 SDK 复现）：`new SDK.Client({...})` 与
 * `new SDK.WSClient({...})` 不传 `logger` 时，SDK 回落到自己的 `defaultLogger`
 * ——`console.log('[error]:', …)`。而 `TokenManager.requestToken` 的 catch 是
 * `this.logger.error(e)`，传下去的正是**原始 AxiosError**；AxiosError 的
 * `config.data` 就是换 token 的请求体 `{"app_id":…,"app_secret":…}`。也就是
 * 说：token 端点一次传输失败就把 app_secret 原样打进宿主日志。
 *
 * 所以这里只做两件事：Error 只留 `name` + `message`，对象/数组一律不展开；字符串
 * 里出现的 appSecret 字面值换成 `***`。日志因此还有诊断价值，但不可能带出凭据。
 *
 * @param {{ info?: Function, warn?: Function }} logger
 * @param {string} prefix - 日志前缀（带 appId，才认得出是哪一行）
 * @param {string} secret - 本行的应用密钥：出现就抹掉
 */
function createSdkLogger(logger, prefix, secret) {
  const redact = text => (secret === '' ? text : text.split(secret).join('***'))
  const describe = (value) => {
    if (typeof value === 'string') return redact(value)
    // **不能 inspect 整个错误对象**：AxiosError 的 `config.data` 就是那两把凭据。
    if (value instanceof Error) return redact(`${value.name}: ${value.message}`)
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
      return String(value)
    }
    if (value === null || value === undefined) return String(value)
    // 对象 / 数组一律不展开：里面可能是请求配置。
    return '[object]'
  }
  // `LoggerProxy` 把参数**整个数组**往下递（`this.logger.error(msg)`），所以线上
  // 拿到的是 `[[原始错误]]`；摊平两层比赌它的形状稳妥。
  const line = args => args.flat(2).map(describe).filter(part => part !== '').join(' ')
  const write = (args) => {
    const text = line(args)
    if (text === '') return
    try {
      logger?.warn?.(`${prefix}SDK: ${text}`)
    } catch {
      // 日志本身不许成为故障点。
    }
  }
  // 只留 error / warn：这一行的连接失败已经由 `onError` 自己说清楚了，info 级的
  // 连接流水在宿主日志里只是噪音。
  return { error: write, warn: write, info () {}, debug () {}, trace () {} }
}

/**
 * SDK 的连接状态 → 面板认识的那三个词。
 *
 * `idle` 归到 `offline`：刚 `stop()` 完就是 idle，那不是「连着呢」。
 *
 * @param {unknown} state
 * @returns {'connecting' | 'online' | 'offline'}
 */
function mapConnectionState(state) {
  switch (state) {
    case 'connected':
      return 'online'
    case 'connecting':
    case 'reconnecting':
      return 'connecting'
    default:
      return 'offline'
  }
}

/**
 * @param {object} input
 * @param {any} input.credentials - `{ appId, appSecret }`
 * @param {{ onStatus?: Function, onMessage?: Function, onError?: Function }} input.hooks
 * @param {{ info: Function, warn: Function }} [input.log]
 * @param {any} [input.sdk] - 测试注入；生产省略
 */
export function createFeishuConnection({ credentials, hooks = {}, log, sdk }) {
  const appId = typeof credentials?.appId === 'string' ? credentials.appId.trim() : ''
  const appSecret = typeof credentials?.appSecret === 'string' ? credentials.appSecret.trim() : ''

  const logger = log ?? { info () {}, warn () {} }
  const { safe, getStatus: readStatus, setStatus, reportError } = createAdapterControls({
    log: logger,
    prefix: `feishu ${appId}: `,
    hooks,
  })
  /** @type {any | null} */
  let client = null
  /** @type {any | null} */
  let dispatcher = null
  /** @type {any | null} */
  let socket = null
  let disposed = false
  let starting = false
  /**
   * 本机器人自己的 open_id（`bot/v3/info` 的 `bot.open_id`）。
   *
   * 一个连接 = 一个自建应用 = 一个机器人，所以在这个连接的生命期内它不变：取到一次
   * 就一直用。`''` 表示**还不知道**——此时群消息一律不进（不许猜「有人被 @ 就算」）。
   */
  let botOpenId = ''
  /** 正在取身份（防止每条群消息都并发打一次接口）。 */
  let identityPending = false
  /** 最近一次身份读取失败的原因（空串 = 没失败过 / 已经成功）。 */
  let identityError = ''
  /**
   * 握手已经失败过（`onError` 或 `start()` 抛错）。
   *
   * 「读不到机器人身份」与「长连接建不起来」是两件事：前者是权限/接口问题，
   * 后者是凭据/投递方式问题。两条臂都失败时只能留后一条——它才是用户下一步
   * 要照着改的那句话（复审 2026-12-14 的 A）。
   */
  let handshakeFailed = false
  /**
   * 这一次身份失败是否已经报到面板上（一次失败只报一次）。
   *
   * 启动时身份请求与握手是并行的，而面板那行红字会被 `onStatus('online')` 清掉：
   * 谁先确认「握手是好的」，谁再负责说；否则失败原因会在 onReady 那一刻被抹掉
   * （复审 2026-12-14 的 C）。
   */
  let identityReported = false
  /**
   * 连续失败了几次（成功一次清零）。
   *
   * 退避的档位就是它：第 1 次失败等 1 秒、第 2 次等 2 秒……见
   * {@link IDENTITY_RETRY_BACKOFF_MS}。判断「还用不用等」靠它而不是靠时间戳是不是 0
   * ——假时钟就从 0 起步，拿 0 当「还没失败过」的哨兵会被撞穿。
   */
  let identityFailures = 0
  /** 上一次失败结算的时间戳（只在 `identityFailures > 0` 时有意义）。 */
  let identityFailedAt = 0

  /**
   * 「读不到机器人自己的身份」这句话。**必须点名后果**：群消息全都不处理。
   *
   * 为什么这件事值得一路报到面板上：飞书不给「这条消息 @ 了机器人没有」这个字段，
   * 判据只能是 open_id 比对。没有 open_id 时任何「有人被 @ 就当是 @ 我」的退路都会
   * 变成「替同事作答 + 把同事名字学成机器人的名字」。宁可漏答，也不能猜。
   *
   * @param {string} reason
   * @returns {Error}
   */
  function identityFailure(reason) {
    return new Error(
      '读不到机器人自身的信息（bot/v3/info 失败：'
      + `${reason}），无法判断群消息有没有 @ 它——群消息暂时全部不处理，`
      + '私聊不受影响；请确认应用已开启机器人能力、且「获取机器人信息」权限可用',
    )
  }

  /**
   * 取一次本机器人的 open_id 并缓存。
   *
   * 失败**不抛**：它不该让 start() 失败（连接是好的，只是群里认不出我们）。失败会
   * 报一次 `onError`（面板上那行红字）+ 一条 warn，然后由下一条群消息懒重试。
   *
   * @param {{ report?: boolean }} [options] - `report: false` 时只取不报：
   *   启动时先看握手成不成，再由 {@link reportIdentityFailure} 决定要不要说
   *   （握手失败时不能拿它盖掉更准确的建连诊断）。
   * @returns {Promise<string>} 拿到就返回 open_id；没拿到返回 `''`
   */
  async function ensureBotIdentity({ report = true } = {}) {
    if (botOpenId !== '') return botOpenId
    if (client === null || identityPending) return botOpenId
    // 退避：还没到点就直接返回空串（不打接口、也不刷一行日志）。退避的档位见
    // IDENTITY_RETRY_BACKOFF_MS：一次抖动之后 1 秒就能重试，权限永久缺失则收敛到
    // 每分钟一次——既不按群消息量打接口，也不把瞬时故障挡一分钟。
    if (identityFailures > 0) {
      const waitMs = identityRetryDelayMs(identityFailures)
      if (Date.now() - identityFailedAt < waitMs) return botOpenId
    }
    identityPending = true
    try {
      // 两道时限缺一不可：`timeout` 只盖住 `bot/v3/info` 这一次往返，换 token 那一段
      // 不受它约束（见 withDeadline），所以外面还要一条硬上限。
      const response = await withDeadline(
        client.request({ method: 'GET', url: BOT_INFO_PATH, timeout: BOT_INFO_TIMEOUT_MS }),
        BOT_INFO_TIMEOUT_MS,
        `取身份超时（${BOT_INFO_TIMEOUT_MS / 1000} 秒内没结算：换 tenant_access_token 与 bot/v3/info 任一段挂住都算）`,
      )
      // 正常在 `response.bot`；`response.data.bot` 只是给「哪天 SDK 包一层」留的余地。
      const openId = response?.bot?.open_id ?? response?.data?.bot?.open_id
      if (typeof openId === 'string' && openId.trim() !== '') {
        botOpenId = openId.trim()
        identityError = ''
        identityFailures = 0
        identityReported = false
        logger.info(`feishu ${appId}: bot open_id ${botOpenId}`)
        return botOpenId
      }
      const code = response?.code
      identityError = `响应里没有 bot.open_id${typeof code === 'number' && code !== 0 ? `（code=${code}）` : ''}`
    } catch (error) {
      // 超时那句话已经能给人看了（它点名了「取身份超时」）；别的错误取原文。
      identityError = isTimedOut(error) ? error.message : messageOf(error)
    } finally {
      identityPending = false
    }

    // 走到这里一定是「这一次真的失败了」（成功那条路已经在 try 里 return）。
    // 于是「记下一次失败」与「说出去」在同一处发生：一次失败 = 一条告警 + 一次请求。
    identityFailures += 1
    identityFailedAt = Date.now()
    identityReported = false
    try {
      const failure = identityFailure(identityError)
      logger.warn(`feishu ${appId}: ${failure.message}`)
      if (report && !handshakeFailed) {
        identityReported = true
        reportError(failure)
      }
    } catch {
      // 取身份是「尽力而为」：连告警都不许把这条路径变成抛点。
    }
    return ''
  }

  /**
   * 把手头那次身份失败报到面板上。**只在握手确认健康时**调用（onReady /
   * onReconnected，或 bootstrap 在 start() 结算且状态已 online 之后）。
   * 重复调用安全：同一次失败只报一条。
   */
  function reportIdentityFailure() {
    if (identityError === '' || identityReported || handshakeFailed) return
    identityReported = true
    try {
      reportError(identityFailure(identityError))
    } catch {
      // 取身份是「尽力而为」：告警不许变成抛点。
    }
  }

  /**
   * 一条 `im.message.receive_v1`。
   *
   * 归一化交给 `feishu-normalize.js`（它的出口与企微同构），这里只负责把平台
   * 私有的回复上下文 `{ chatId, chatType, msgid }` 一起交出去——飞书答复只需要
   * `chat_id`，没有帧、没有 streamId。
   *
   * **收到的形状要小心**：`EventDispatcher` 在把事件交给 handler 之前会调
   * `RequestHandle.parse()`，它把 `{ schema, header, event }` **摊平**成
   * `{ ...header, ...event }`（源码核实：`lib/index.js` 的 `parse`）。所以正常
   * 情况下 handler 拿到的直接就是带 `message` / `sender` 的那一层。这里再兜一层
   * 完整信封：换一个 SDK 版本或换一条投递方式（webhook 的 `invoke`）时，少这一
   * 层判断就会变成「一条消息都收不到」的静默故障。
   *
   * @param {any} payload
   */
  function handleEvent(payload) {
    const body = payload !== null && typeof payload === 'object'
      && typeof payload.event === 'object' && payload.event !== null
      && typeof payload.message !== 'object'
      ? payload.event
      : payload

    // 身份是**懒重试**的：`bot/v3/info` 在启动时没拿到（权限刚开、网络刚断），下一条
    // 群消息到达时再试一次；成功后这条路立刻恢复正常。这里不等它（回调里不能挂住），
    // 所以本条消息按「还不知道身份」处理——即排队丢掉，而不是猜。
    const isGroup = body?.message?.chat_type !== 'p2p'
    if (isGroup && botOpenId === '') void ensureBotIdentity().catch(() => {})

    const inbound = normalizeFeishuInbound(body, { botOpenId })
    if (inbound === null) {
      logger.warn(`feishu ${appId}: unroutable event (${body?.message?.message_type ?? 'unknown'})`)
      return
    }
    if (inbound.chatType === 'group' && inbound.botIdentityKnown === false) {
      // 原因要说清楚：不是「这条没 @ 我」，而是「我根本不知道自己是谁，判不了」。
      // 用 `info` 不用 `warn`：限流过的 warn 在 `ensureBotIdentity` 里已经报过一次，
      // 这里按消息再 warn 一次，等于权限永久缺失时按消息刷宿主日志（复审 N2）。
      logger.info(
        `feishu ${appId}: 群消息 ${inbound.msgid} 被丢弃：`
        + '还不知道机器人自己的 open_id（bot/v3/info 没取到），无法判断它有没有 @ 机器人',
      )
    }
    hooks.onMessage?.(inbound, {
      chatId: inbound.chatId,
      chatType: inbound.chatType,
      msgid: inbound.msgid,
    })
  }

  /**
   * 凭据形状自检。**必须**在 `WSClient.start()` 之前：那一函数对不合法的 appId 只是
   * `logger.error(...)` + `return`（resolve，不 reject），于是 `start()` 的 catch 永远
   * 跑不到、`onError` 不触发、面板「离线且无原因」。自己判一次，把原因说出来。
   *
   * @returns {string} 空串 = 形状没问题；否则是一句能照着改的话
   */
  function credentialsProblem() {
    if (!APP_ID_PATTERN.test(appId)) {
      // 整串 appId 不许进错误文案：它会经 reportError → lastError → /state，
      // 而 AC-7 只暴露尾 6 位（state.toRow 的 appIdTail）。给人看结尾就够认出
      // 自己填的是哪一串了。
      const shown = appId === '' ? '空' : `结尾是「…${appId.slice(-6)}」`
      return `应用 ID 形状不对（现在填的是${shown}）：`
        + '飞书自建应用的应用 ID 是 `cli_` 开头 + 16 位十六进制，共 20 个字符'
    }
    if (appSecret === '') return '应用密钥是空的：在飞书开放平台「凭证与基础信息」里重新取一次'
    return ''
  }

  async function bootstrap() {
    // 形状不对就别去连了：连也连不上，而且那条路是静默的（见 credentialsProblem）。
    const problem = credentialsProblem()
    if (problem !== '') {
      setStatus('offline')
      logger.warn(`feishu ${appId}: ${problem}（不建连）`)
      reportError(new Error(`${problem}，机器人连不上`))
      return
    }

    try {
      // SDK 惰性解析与三个构造放在同一个 try 里：少装依赖、SDK 形状变了、构造
      // 抛异常，三种失败都必须在面板上留下一条可排查的红字（AC-3），而不是只
      // 有一句日志和一行「离线」。
      const SDK = loadSdk('@larksuiteoapi/node-sdk', sdk)
      // 三个构造都必须拿到**脱敏 logger**：不给就回落到 SDK 的 `console.log`，
      // 而 token 端点一次传输失败会把带 app_secret 的原始 AxiosError 打出来
      // （见 createSdkLogger）。级别压在 error：连接流水由 onError 自己说。
      const sdkLogger = createSdkLogger(logger, `feishu ${appId}: `, appSecret)
      const sdkLoggerLevel = SDK.LoggerLevel?.error ?? 1
      client = new SDK.Client({
        appId,
        appSecret,
        appType: SDK.AppType?.SelfBuild ?? 0,
        loggerLevel: sdkLoggerLevel,
        logger: sdkLogger,
      })
      // 三个构造一个都不能漏：`EventDispatcher` 不传 logger 时也回落到 defaultLogger，
      // 建连就打一条 `[info]: event-dispatch is ready`，收到没注册过的事件类型还会
      // `[warn]: no <type> event handle` —— 不泄露凭据，但宿主的日志会被 SDK 的流水
      // 灌满，而且级别由不得我们（它默认 info）。同一个脱敏 logger + error 级别。
      dispatcher = new SDK.EventDispatcher({
        loggerLevel: sdkLoggerLevel,
        logger: sdkLogger,
      })
      dispatcher.register({ 'im.message.receive_v1': safe(handleEvent, 'im.message.receive_v1') })
      socket = new SDK.WSClient({
        appId,
        appSecret,
        handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
        loggerLevel: sdkLoggerLevel,
        logger: sdkLogger,
        // 状态以回调为准：onReady 才是真的连上了（start() 的 resolve 时机由 SDK
        // 的内部握手决定，不适合当唯一判据）。
        onReady: safe(() => {
          handshakeFailed = false
          setStatus('online')
          reportIdentityFailure()
        }, 'onReady'),
        onReconnected: safe(() => {
          handshakeFailed = false
          setStatus('online')
          reportIdentityFailure()
        }, 'onReconnected'),
        onReconnecting: safe(() => setStatus('connecting'), 'onReconnecting'),
        onError: safe((error) => {
          handshakeFailed = true
          setStatus('offline')
          // **真 SDK 的失败全走这里，不走 `start()` 的 catch**（实测 1.77.0：
          // `start()` 只 resolve，从不 reject）。所以那句「检查 appId/appSecret 与
          // 长连接投递方式」的人话必须挂在 onError 上，否则用户只看到 SDK 的英文
          // 原文，而最常见的原因恰好就在那句话里（复审 N3）。
          reportError(new Error(`${messageOf(error)}${CONNECT_HINT}`, { cause: error }))
        }, 'onError'),
      })
    } catch (error) {
      logger.warn(`feishu ${appId}: 建不起来：${messageOf(error)}`)
      client = null
      dispatcher = null
      socket = null
      setStatus('offline')
      reportError(error)
      return
    }

    setStatus('connecting')
    // 身份和握手并行取：它走的是 HTTP（自带 tenant_access_token），不依赖长连接。
    // 不 `await` 在握手之前——一条慢接口不该拖住收消息；也不丢掉它——`start()`
    // 结算前通常已经有结果，测试与「第一条群消息」都靠这一点。
    // 身份只取不报：报告留给下面那一处——握手失败时那条更准确的原因不能被
    // 「读不到机器人自身的信息」盖掉，握手成功时又要等 online 之后再说（否则
    // runtime 的 onStatus('online') 会把刚写上的红字清掉）。
    const identity = ensureBotIdentity({ report: false })
    try {
      await socket.start({ eventDispatcher: dispatcher })
    } catch (error) {
      // 防一条**未来**的 SDK：1.77.0 的 `start()` 从不 reject（失败走 `onError`，
      // 已经在那里带上人话提示了）。这里留着是为了「哪天它改成 reject」也不会静默，
      // 并且测试用假 WSClient 覆盖了这条防御路径。
      handshakeFailed = true
      setStatus('offline')
      reportError(new Error(`${messageOf(error)}${CONNECT_HINT}`, { cause: error }))
      logger.warn(
        `feishu ${appId}: 长连接建不起来（${messageOf(error)}）${CONNECT_HINT}`,
      )
    }
    await identity
    // start() 正常是在 onReady 之后才结算的；状态还没到 online 时先不说，
    // onReady 那一路会来接。
    if (readStatus() === 'online') reportIdentityFailure()
  }

  /**
   * 建连。**绝不抛、绝不 reject**：失败以状态回调表达，宿主只需要调一次。
   *
   * @returns {Promise<void>}
   */
  function start() {
    if (disposed || starting || socket !== null) return Promise.resolve()
    starting = true
    return bootstrap()
      .catch((error) => {
        // bootstrap 内部已经兜住了所有已知路径；这里只是保证「不 reject」这条
        // 契约在将来改代码时仍然成立。
        logger.warn(`feishu ${appId}: start failed: ${messageOf(error)}`)
        setStatus('offline')
      })
      .finally(() => {
        starting = false
      })
  }

  /** 断连。幂等：`stop()` 调两次、卸载时再调一次，都不该有副作用。 */
  function stop() {
    disposed = true
    const current = socket
    socket = null
    dispatcher = null
    client = null
    if (current !== null) {
      try {
        current.close({ force: false })
      } catch {
        // 卸载期间关不掉连接没有补救手段，也不该抛。
      }
    }
    setStatus('offline')
  }

  /**
   * 现在到底连上没有。
   *
   * 先问 SDK（它是唯一的事实来源），问不到才退回镜像值：`onReady` 这类回调可能
   * 因为某个监听器抛异常而丢失，面板不能因此显示一个和事实相反的颜色。
   *
   * @returns {'connecting' | 'online' | 'offline'}
   */
  function getStatus() {
    if (socket !== null && typeof socket.getConnectionStatus === 'function') {
      try {
        const info = socket.getConnectionStatus()
        if (info !== null && typeof info === 'object' && typeof info.state === 'string') {
          return mapConnectionState(info.state)
        }
      } catch {
        // 读不到就退回镜像值。
      }
    }
    return readStatus()
  }

  /**
   * 上传一个文件/图片并发到来源会话，`send()` 的附件分支。
   *
   * 飞书要先传素材拿 key，再发一条对应 msg_type 的消息。`ctx.cache` / `ctx.cacheKey`
   * 由 router 挂在「这一轮」的 pending 上：同一回合同一文件只上传一次，但每次都发消息。
   *
   * @param {{ kind: 'file', buffer: Buffer, name?: string, mediaType?: string }} request
   * @param {any} ctx
   * @returns {Promise<{ via: 'reply' | 'push', mediaId: string }>}
   */
  async function sendFile(request, ctx) {
    if (client === null) throw new Error('上传失败：飞书机器人还没建好连接')
    const buffer = Buffer.isBuffer(request.buffer) ? request.buffer : null
    if (buffer === null) throw new Error('上传失败：没有读到文件内容')
    const name = typeof request.name === 'string' && request.name !== '' ? request.name : 'file'
    const mediaType = request.mediaType === 'image' ? 'image' : 'file'
    if (mediaType === 'image' && buffer.length > FEISHU_IMAGE_MAX_BYTES) {
      throw new Error(`上传失败：飞书图片不能超过 ${Math.round(FEISHU_IMAGE_MAX_BYTES / 1024 / 1024)} MB（实际 ${buffer.length} 字节）`)
    }
    if (mediaType === 'file' && buffer.length > FEISHU_FILE_MAX_BYTES) {
      throw new Error(`上传失败：飞书文件不能超过 ${Math.round(FEISHU_FILE_MAX_BYTES / 1024 / 1024)} MB（实际 ${buffer.length} 字节）`)
    }
    const fromCtx = typeof ctx?.chatId === 'string' && ctx.chatId.trim() !== '' ? ctx.chatId.trim() : ''
    const target = typeof ctx?.target === 'string' ? ctx.target.trim() : ''
    const chatId = fromCtx !== '' ? fromCtx : target
    if (chatId === '') throw new Error('发送失败：这条消息没有可回的会话（缺 chat_id）')
    // 有 pending 的来源 ctx.chatId 永远是 chat_id（群与 p2p 都是 oc_…）。没有
    // pending 时 router 给的是 resolvePushTarget：私聊格存的是 open_id（ou_…），
    // 群格才是 chat_id，所以这里按前缀决定 receive_id_type；不能一律按 chat_id 发。
    const receiveIdType = fromCtx === '' && chatId.startsWith('ou_') ? 'open_id' : 'chat_id'

    const cacheKey = typeof ctx?.cacheKey === 'string' ? ctx.cacheKey : ''
    const cache = ctx?.cache instanceof Map ? ctx.cache : null
    let mediaId = ''
    const cached = cache !== null && cacheKey !== '' ? cache.get(cacheKey) : undefined
    if (cached !== null && typeof cached === 'object'
      && cached.mediaType === mediaType && typeof cached.mediaId === 'string' && cached.mediaId !== '') {
      mediaId = cached.mediaId
    }
    if (mediaId === '') {
      let uploaded
      try {
        const uploader = mediaType === 'image' ? client.im?.image : client.im?.file
        if (typeof uploader?.create !== 'function') {
          throw new Error(`当前 SDK 版本不支持上传飞书${mediaType === 'image' ? '图片' : '文件'}`)
        }
        const upload = uploader.create(mediaType === 'image'
          ? { data: { image_type: 'message', image: buffer } }
          : { data: { file_type: 'stream', file_name: name, file: buffer } })
        uploaded = await withDeadline(
          upload,
          FEISHU_MEDIA_TIMEOUT_MS,
          `上传超时：${FEISHU_MEDIA_TIMEOUT_MS / 1000} 秒内没完成（换 tenant_access_token 或上传接口挂住了）`,
        )
      } catch (error) {
        if (isTimedOut(error)) throw error
        throw new Error(`上传失败：${messageOf(error)}`)
      }
      // SDK 1.77 的 im.image.create / im.file.create 只返回响应体里的 data
      // （业务失败时为 null），顶层 code/msg 已被剥掉；所以只能靠 key 是否回来判成败。
      const key = mediaType === 'image'
        ? (uploaded?.image_key ?? uploaded?.data?.image_key)
        : (uploaded?.file_key ?? uploaded?.data?.file_key)
      mediaId = typeof key === 'string' ? key : ''
      if (mediaId === '') {
        throw new Error(`上传失败：飞书拒绝上传或没有返回 ${mediaType === 'image' ? 'image_key' : 'file_key'}`)
      }
      if (cache !== null && cacheKey !== '') cache.set(cacheKey, { mediaType, mediaId })
    }

    let response
    try {
        response = await withDeadline(
          client.im.message.create({
            params: { receive_id_type: receiveIdType },
            data: {
            receive_id: chatId,
            msg_type: mediaType,
            content: JSON.stringify(mediaType === 'image' ? { image_key: mediaId } : { file_key: mediaId }),
          },
        }),
        SEND_TIMEOUT_MS,
        `发送超时：${SEND_TIMEOUT_MS / 1000} 秒内没结算（换 tenant_access_token 或 `
        + 'im.message.create 挂住了）——这条附件可能没有发出，也可能稍后才到，请到群里确认',
      )
    } catch (error) {
      if (isTimedOut(error)) throw error
      throw new Error(`发送失败：${messageOf(error)}`)
    }
    if (typeof response?.code === 'number' && response.code !== 0) {
      throw new Error(`发送失败：${response.msg || `飞书返回 ${response.code}`}`)
    }
    return { via: fromCtx !== '' ? 'reply' : 'push', mediaId }
  }

  /**
   * 下载一条飞书消息里的图片/文件资源。
   *
   * 飞书不给附件临时 URL，只给 `message_id` + `image_key` / `file_key`；必须用
   * `im.v1.messageResource.get` 按这两项取二进制流。`ref` 是 feishu-normalize 编出来的
   * `feishu-resource:` 引用；`meta.name` 是文件消息的 `file_name`。
   *
   * @param {string} ref
   * @param {string} [_aesKey]
   * @param {{ kind?: string, name?: string, maxBytes?: number }} [meta]
   * @returns {Promise<{ buffer: Buffer, filename?: string }>}
   */
  async function downloadFile(ref, _aesKey, meta = {}) {
    if (client === null) throw new Error('飞书机器人还没建好连接')
    const parsed = parseFeishuResourceRef(ref)
    if (parsed === null) throw new Error('不是飞书消息资源引用')
    if (typeof client.im?.messageResource?.get !== 'function') {
      throw new Error('当前 SDK 版本不支持读取飞书消息资源')
    }
    const maxBytes = Number.isInteger(meta?.maxBytes) && meta.maxBytes > 0
      ? meta.maxBytes
      : FEISHU_DOWNLOAD_MAX_BYTES
    const resourcePath = { message_id: parsed.messageId, file_key: parsed.fileKey }
    const timeoutText = `下载超时：${FEISHU_MEDIA_TIMEOUT_MS / 1000} 秒内没完成`
    const tooLarge = () => new Error(`文件超过 ${Math.round(maxBytes / 1024 / 1024)}MB，没有收下`)
    const destroy = stream => {
      try {
        stream?.destroy?.()
      } catch {
        // 流已经关闭 / destroy 失败，交给上面的超时原因。
      }
    }
    const request = rangeHeader => rangeHeader === null
      ? client.im.messageResource.get({ params: { type: parsed.kind }, path: resourcePath })
      : client.im.messageResource.get(
          { params: { type: parsed.kind }, path: resourcePath },
          { headers: { Range: rangeHeader } },
        )

    /** 原单请求路径：image 与较小上限继续走这里。 */
    const readWhole = () => {
      /** @type {any} */
      let stream = null
      return withDeadline((async () => {
        const response = await request(null)
        stream = typeof response?.getReadableStream === 'function' ? response.getReadableStream() : null
        if (stream === null || typeof stream[Symbol.asyncIterator] !== 'function') {
          throw new Error('飞书没有返回资源流')
        }
        return readStreamToBuffer(stream, maxBytes)
      })(), FEISHU_MEDIA_TIMEOUT_MS, timeoutText, () => destroy(stream))
    }

    /**
     * 飞书文件资源 >100 MB 时必须用 Range 分片。`Content-Range` 的 start/end
     * 是闭区间、total 是完整字节数；逐片校验长度再拼接。没有该响应头就说明
     * 服务器/旧 fake 没走分片时仅首片退回整包读取（<=100 MB 的原路径仍然成立）；
     * 后续片缺头直接报错，避免用半片覆盖完整结果。
     */
    const readChunk = (start, end, allowWholeFallback) => {
      /** @type {any} */
      let stream = null
      return withDeadline((async () => {
        const response = await request(`bytes=${start}-${end}`)
        stream = typeof response?.getReadableStream === 'function' ? response.getReadableStream() : null
        if (stream === null || typeof stream[Symbol.asyncIterator] !== 'function') {
          throw new Error('飞书没有返回资源流')
        }
        let range
        try {
          range = parseContentRange(response?.headers)
        } catch (error) {
          destroy(stream)
          throw error
        }
        if (range === null) {
          if (!allowWholeFallback) {
            destroy(stream)
            throw new Error('飞书后续 Range 分片缺少 Content-Range')
          }
          return { range: null, buffer: await readStreamToBuffer(stream, maxBytes) }
        }
        if (range.start !== start) {
          destroy(stream)
          throw new Error(`飞书返回的 Range 起点不对：要 ${start}，得到 ${range.start}`)
        }
        if (range.end > end) {
          destroy(stream)
          throw new Error(`飞书返回的 Range 越界：要 ${start}-${end}，得到 ${range.start}-${range.end}`)
        }
        if (range.total > maxBytes) {
          destroy(stream)
          throw tooLarge()
        }
        const expected = range.end - range.start + 1
        const piece = await readStreamToBuffer(stream, expected)
        if (piece.length !== expected) {
          destroy(stream)
          throw new Error(`飞书返回的 Range 分片长度不对：应为 ${expected}，实得 ${piece.length}`)
        }
        return { range, buffer: piece }
      })(), FEISHU_MEDIA_TIMEOUT_MS, timeoutText, () => destroy(stream))
    }

    let buffer
    try {
      if (parsed.kind === 'file' && maxBytes >= FEISHU_RANGE_THRESHOLD_BYTES) {
        const parts = []
        let offset = 0
        /** @type {number | null} */
        let total = null
        let whole = null
        while (total === null || offset < total) {
          const end = total === null
            ? offset + FEISHU_RANGE_CHUNK_BYTES - 1
            : Math.min(offset + FEISHU_RANGE_CHUNK_BYTES - 1, total - 1)
          const got = await readChunk(offset, end, parts.length === 0)
          if (got.range === null) {
            whole = got.buffer
            break
          }
          if (total === null) total = got.range.total
          else if (got.range.total !== total) throw new Error('飞书返回的 Range 总大小前后不一致')
          parts.push(got.buffer)
          offset += got.buffer.length
        }
        buffer = whole === null ? Buffer.concat(parts, total ?? 0) : whole
      } else {
        buffer = await readWhole()
      }
    } catch (error) {
      if (isTimedOut(error)) throw error
      throw new Error(messageOf(error))
    }
    const filename = typeof meta?.name === 'string' && meta.name !== '' ? meta.name : undefined
    return filename === undefined ? { buffer } : { buffer, filename }
  }

  /**
   * 回一条到来源会话。
   *
   * - 文本走 `im.message.create`，`receive_id` 是**触发消息的 `chat_id`**（群回群、
   *   p2p 回那个人），`content` 必须是 `JSON.stringify({ text })` 这层字符串。
   * - 文件请求走 {@link sendFile}：先上传图片/文件拿 key，再发对应 msg_type 的消息。
   *
   * 截断放在这里而不是只靠 router：router 那一道是企微的 20KB 上限，飞书的单条
   * 限制与它不同，出口自己再兜一次才不会某天换掉 router 就漏出去。
   *
   * @param {string | { kind: 'file' }} content
   * @param {any} ctx
   * @returns {Promise<{ via: 'reply', mediaId?: string }>}
   */
  async function send(content, ctx) {
    if (isFileRequest(content)) return sendFile(content, ctx)
    const chatId = typeof ctx?.chatId === 'string' ? ctx.chatId.trim() : ''
    if (chatId === '') throw new Error('发送失败：这条消息没有可回的会话（缺 chat_id）')
    if (client === null) throw new Error('发送失败：飞书机器人还没建好连接')

    const body = truncateUtf8(
      typeof content === 'string' ? content : String(content ?? ''),
      FEISHU_REPLY_MAX_BYTES,
    )
    let response
    try {
      // 同一条链路、同一张网：`im.message.create` 也要先换 token，而 SDK 的
      // `httpInstance` 没有默认超时。挂住时这里永不结算 ⇒ router 等不到 reject，
      // 群里没答复、面板一条红字都没有（AC-3 的反面，见 SEND_TIMEOUT_MS）。
      response = await withDeadline(
        client.im.message.create({
          params: { receive_id_type: 'chat_id' },
          data: {
            receive_id: chatId,
            msg_type: 'text',
            content: JSON.stringify({ text: body }),
          },
        }),
        SEND_TIMEOUT_MS,
        `发送超时：${SEND_TIMEOUT_MS / 1000} 秒内没结算（换 tenant_access_token 或 `
        + 'im.message.create 挂住了）——这条答复可能没有发出，也可能稍后才到，请到群里确认',
      )
    } catch (error) {
      // 超时那句话已经点名了「发送超时」，不要再套一层「发送失败」把主语盖掉。
      if (isTimedOut(error)) throw error
      throw new Error(`发送失败：${messageOf(error)}`)
    }
    // SDK 正常会把非 0 的 code 抛成异常；真要是它哪天改成返回来，这里也不许
    // 把一条没发出去的消息当成功（「静默丢」是最难查的故障）。
    if (typeof response?.code === 'number' && response.code !== 0) {
      throw new Error(`发送失败：${response.msg || `飞书返回 ${response.code}`}`)
    }
    return { via: 'reply' }
  }

  return {
    platform: 'feishu',
    appId,
    start,
    stop,
    getStatus,
    send,
    downloadFile,
  }
}
