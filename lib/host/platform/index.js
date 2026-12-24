/**
 * 平台适配层：一张注册表 + 一个工厂。
 *
 * 为什么有这一层：`router.js` 只认**归一化后的入站对象**与一个平台无关的
 * `send()`，它对「这条消息是从企微的长连接还是飞书的长连接来的」一无所知。
 * 加一家 IM 于是等于「加一个文件 + 在 {@link PLATFORMS} 里登记一行」，而不是在
 * 路由里再插一个 `if (platform === …)`。
 *
 * 契约（两家实现都必须给全，少一个就是一处静默的洞）：
 *
 * ```
 * start()             建连。绝不抛、绝不 reject —— 失败以状态回调表达。
 * stop()              断连。必须幂等（卸载会调它，而且可能调两次）。
 * getStatus()         'connecting' | 'online' | 'offline'（面板只认这三个词）
 * send(content, ctx)  回一条。content 是文本，或 { kind: 'file', … }。
 *                     失败必须抛（文案是给人看的），**不许静默丢**。
 * downloadFile(ref, aesKey, meta)  下载一条入站附件，返回 { buffer, filename? }；
 *                     失败必须抛。飞书按 messageResource 引用解析，企微按加密 URL 解密。
 * ```
 *
 * `ctx` 是**平台私有的回复上下文**，由适配器自己解释：企微要回调帧 + streamId
 * （被动回复挂在帧的 `req_id` 上，窗口很短），飞书要 `chat_id`。router 只负责
 * 把两边都可能要的字段都放进去，自己从不读它。
 *
 * 凭据的**形状**也由这里定义（{@link credentialsFor}）：一行绑定是扁平的
 * （企微 `botId`/`secret`，飞书 `appId`/`appSecret` 二选一），而适配器只想看到
 * 自己那两把。两边共用同一个读取函数，「缺哪个」的文案才不会漂成两份。
 */
import { createFeishuConnection } from './feishu.js'
import { createWecomConnection } from './wecom.js'
import { createMailConnection } from './mail.js'

/** 支持平台的**唯一**白名单。state 的加载校验、面板的下拉、工厂都读它。 */
export const PLATFORMS = Object.freeze(['wecom', 'feishu', 'mail'])

/**
 * 老 `state.json` 没有 `platform` 字段：一律按企微处理（AC-1）。
 *
 * 这是**唯一**的缺省值定义点：state 的加载器、工厂、面板读同一个常量。
 */
export const DEFAULT_PLATFORM = 'wecom'

/**
 * 人话名字。面板与日志共用，避免「飞书」/「Lark」/「feishu」三种写法并存。
 *
 * @type {Record<string, string>}
 */
const LABELS = { wecom: '企业微信', feishu: '飞书', mail: '邮件' }

/** @type {Record<string, (input: any) => any>} */
const FACTORIES = {
  wecom: createWecomConnection,
  feishu: createFeishuConnection,
  mail: createMailConnection,
}

/**
 * 每个平台必须齐的两把凭据（顺序即文案里的顺序）。
 *
 * 文案用**中文标签**而不是字段名（`secret` / `appSecret`）：这句话会经
 * `platformErrorOf` 进到 `/api-wecom-bridge/state` 的那一行红字里，而那个响应
 * 里一个 `secret` 字样都不许出现（AC-7）。日志里另有字段名（见 {@link hintFor}）。
 *
 * @type {Record<string, [string, string, string, string]>}
 */
const REQUIRED_CREDENTIALS = {
  // [字段, 字段, 中文, 中文]
  wecom: ['botId', 'secret', '机器人 ID', '机器人密钥'],
  feishu: ['appId', 'appSecret', '应用 ID', '应用密钥'],
  mail: ['email', 'password', '邮箱地址', '邮箱密码'],
}

/**
 * 把任意输入折成平台名：去空白、转小写、空值落到 {@link DEFAULT_PLATFORM}。
 *
 * 折平大小写是有意的：`Feishu` / ` feishu ` 都是同一个人手打的，不该因为它变成
 * 一行红字。**未知值原样返回**（不吞掉用户的输入），由 {@link isKnownPlatform}
 * 判红——面板要能显示他到底写了个什么。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizePlatform(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return text === '' ? DEFAULT_PLATFORM : text
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isKnownPlatform(value) {
  return PLATFORMS.includes(normalizePlatform(value))
}

/**
 * @param {unknown} platform
 * @returns {string} 未知平台原样返回，绝不把用户的输入换成「未知」
 */
export function platformLabel(platform) {
  const name = normalizePlatform(platform)
  return LABELS[name] ?? name
}

/**
 * 「这个平台名我不认识」那句话。
 *
 * 一处定义、两处使用（`createConnection` 抛错、`state.platformErrorOf` 标红）：
 * 同一件事实在日志、表单、面板里必须是同一句话，否则排障时人会以为是两回事。
 *
 * @param {unknown} platform - 用户填的原文（不做折平，要原样回显）
 * @returns {string}
 */
export function unknownPlatformText(platform) {
  const raw = typeof platform === 'string' ? platform.trim() : String(platform ?? '')
  const list = PLATFORMS.map(item => `${platformLabel(item)}(${item})`).join(' / ')
  return `不认识的平台「${raw}」：只支持 ${list}`
}

/**
 * 从一行绑定（或落盘的一条记录）里取出**该平台**的两把凭据。
 *
 * 扁平存储、按平台切片：适配器永远只看到自己那两把，不知道别的平台有什么字段。
 *
 * @param {unknown} platform
 * @param {any} source
 * @returns {{ botId?: string, secret?: string, appId?: string, appSecret?: string }}
 */
export function credentialsFor(platform, source) {
  const read = key => (typeof source?.[key] === 'string' ? source[key].trim() : '')
  if (normalizePlatform(platform) === 'mail') {
    const num = (key, fallback) => {
      const n = Number(source?.[key])
      return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback
    }
    return {
      email: read('email'),
      password: read('password'),
      imapHost: read('imapHost') || 'imap.feishu.cn',
      imapPort: num('imapPort', 993),
      imapSecurity: read('imapSecurity') || 'SSL/TLS',
      smtpHost: read('smtpHost') || 'smtp.feishu.cn',
      smtpPortSsl: num('smtpPortSsl', 465),
      smtpPortStarttls: num('smtpPortStarttls', 587),
      dailySendLimit: num('dailySendLimit', 100),
    }
  }
  if (normalizePlatform(platform) === 'feishu') {
    return { appId: read('appId'), appSecret: read('appSecret') }
  }
  return { botId: read('botId'), secret: read('secret') }
}

/**
 * 「还缺什么」——空串表示齐了。
 *
 * 文案是**用户能照做**的：告诉他缺哪个字段，而不是「参数不合法」。这个函数同时
 * 被工厂（运行期建连）和 state 的加载校验（标红那一行）使用，所以同一件事实在
 * 面板和日志里是同一句话。
 *
 * 只说中文标签，不带字段名、更不带凭据值：这句话会进 `/state`（AC-7）。字段名
 * 在日志里另有（{@link hintFor} 与适配器自己的日志）。
 *
 * @param {unknown} platform
 * @param {any} credentials - {@link credentialsFor} 的结果，或任何带那两把的对象
 * @returns {string}
 */
export function missingCredentialsText(platform, credentials) {
  const spec = REQUIRED_CREDENTIALS[normalizePlatform(platform)] ?? REQUIRED_CREDENTIALS.wecom
  const missing = []
  for (let index = 0; index < 2; index += 1) {
    const value = credentials?.[spec[index]]
    if (typeof value !== 'string' || value.trim() === '') missing.push(spec[index + 2])
  }
  return missing.length === 0 ? '' : `缺少 ${missing.join(' 或 ')}`
}

/**
 * 一行绑定的「账号」标识：平台 + 该平台的机器人/应用 id。
 *
 * 一个账号只能被一行绑定占用（两个 socket 抢同一批入站帧是灾难），所以唯一性
 * 检查也必须按平台分开——企微的 botId 与飞书的 appId 各自成域。
 *
 * @param {any} binding
 * @returns {string}
 */
export function accountIdOf(binding) {
  const platform = normalizePlatform(binding?.platform)
  if (platform === 'mail') {
    return typeof binding?.email === 'string' ? binding.email.trim() : ''
  }
  const account = platform === 'feishu' ? binding?.appId : binding?.botId
  return typeof account === 'string' ? account.trim() : ''
}

/**
 * 「平台 + 账号」的合成键，见 {@link accountIdOf}。
 *
 * @param {any} binding
 * @returns {string}
 */
export function accountKeyOf(binding) {
  return `${normalizePlatform(binding?.platform)}:${accountIdOf(binding)}`
}

/**
 * 建一条平台连接。
 *
 * 参数问题一律抛「能照做」的中文错误：调用方（runtime）会把它变成面板上那一行
 * 的红字，而不是让插件启动失败——一行坏掉不该拖死别的行（AC-5）。
 *
 * @param {object} input
 * @param {unknown} [input.platform] - 缺省 {@link DEFAULT_PLATFORM}
 * @param {any} [input.credentials] - 扁平凭据，见 {@link credentialsFor}
 * @param {{ onStatus?: Function, onMessage?: Function, onError?: Function }} [input.hooks]
 * @param {{ info: Function, warn: Function }} [input.log]
 * @param {any} [input.sdk] - 仅供测试注入假 SDK；生产一律省略（适配器自己 require）
 * @returns {{
 *   platform: string,
 *   start: () => any,
 *   stop: () => void,
 *   getStatus: () => 'connecting' | 'online' | 'offline',
 *   send: (content: any, ctx: any) => Promise<any>,
 *   [extra: string]: any,
 * }}
 */
export function createConnection({ platform, credentials, hooks, log, sdk, options } = {}) {
  const name = normalizePlatform(platform)
  if (!isKnownPlatform(name)) {
    throw new Error(unknownPlatformText(platform))
  }

  const fields = credentials !== null && typeof credentials === 'object' ? credentials : {}
  const missing = missingCredentialsText(name, fields)
  if (missing !== '') {
    throw new Error(`${platformLabel(name)}的绑定${missing}，连不上：${hintFor(name)}`)
  }

  const factory = FACTORIES[name]
  const connection = factory({
    platform: name,
    credentials: fields,
    // 宿主只给一个回调对象；适配器负责每个回调都过 safe()。
    hooks: hooks !== null && typeof hooks === 'object' ? hooks : {},
    log,
    sdk,
    options,
  })
  if (connection === null || typeof connection !== 'object') {
    throw new Error(`${platformLabel(name)}的连接没有建起来`)
  }
  // 契约校验放在工厂入口，而不是等到第一条消息：少一个方法意味着某条路径会在
  // 三小时后才炸，那时已经没人记得是哪个适配器少写了。
  for (const method of ['start', 'stop', 'getStatus', 'send']) {
    if (typeof connection[method] !== 'function') {
      throw new Error(`${platformLabel(name)}的适配器没有实现 ${method}()（这是插件自己的 bug）`)
    }
  }
  // `platform` 放在最后：适配器也可以自报家门，但注册表说了算（它是白名单的
  // 唯一来源，多一层覆盖就多一种「两边说法不一致」的可能）。
  return { ...connection, platform: name }
}

/**
 * 缺凭据时告诉人去哪儿找——一句话，越具体越好。
 *
 * 同样只用中文标签：这句话会跟着建连失败的异常进到面板那一行（`lastError`），
 * 而 `/state` 里不许出现 `secret` / `appSecret` 字样（AC-7）。
 *
 * @param {string} platform
 * @returns {string}
 */
function hintFor(platform) {
  if (platform === 'feishu') return '在飞书开放平台「凭证与基础信息」里能拿到应用 ID 与应用密钥'
  if (platform === 'mail') return '邮箱配置里能拿到邮箱地址和邮箱密码（IMAP/SMTP 默认走飞书企业邮）'
  return '在企微「智能机器人」的详情页里能拿到机器人 ID 与机器人密钥'
}
