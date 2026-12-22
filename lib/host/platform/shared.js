/**
 * 适配层内部共用的小工具。
 *
 * 单独一个文件（而不是两家各抄一份）是因为它们定义的是**契约**而不是实现细节：
 * 两个平台对「文件请求长什么样」「回调怎么防炸」「状态值域是哪三个词」「失败怎么
 * 上报」必须理解一致，否则 router 会在某一家上踩到只在另一家成立的前提。
 *
 * 这里只 import `node:module`（没有内部依赖），所以 `platform/index.js` 与两个
 * 适配器都可以放心引它，不会有环。
 */
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

/**
 * 把一个错误/值翻成一句话。日志与错误文案都要人话，`[object Object]` 不是。
 *
 * @param {unknown} error
 * @returns {string}
 */
export function messageOf(error) {
  if (error instanceof Error) return error.message
  if (error === null || error === undefined) return '未知错误'
  if (typeof error === 'object') {
    const message = error.message ?? error.msg ?? error.errmsg
    if (typeof message === 'string' && message !== '') return message
  }
  return String(error)
}

/**
 * 造一个「回调护栏」。
 *
 * 适配器里的每个回调都是从 socket / EventEmitter / SDK 的事件循环里被调用的：
 * 在那种地方抛出去没有任何人接，宿主会跟着一起挂（PRD R6）。所以每个入口都
 * 必须过这道网——`safe(fn, 'label')(…args)`，异常只变成一行 warn。
 *
 * @param {{ info?: Function, warn?: Function } | undefined} logger
 * @param {string} [prefix] - 日志前缀（通常带 botId / appId，排查时能对上是哪一行）
 * @returns {(fn: Function, label: string) => (...args: any[]) => any}
 */
export function createSafe(logger, prefix = '') {
  const warn = (message) => {
    try {
      logger?.warn?.(message)
    } catch {
      // 日志本身不许成为故障点。
    }
  }
  return (fn, label) => (...args) => {
    try {
      return fn(...args)
    } catch (error) {
      warn(`${prefix}${label} failed: ${messageOf(error)}`)
      return undefined
    }
  }
}

/**
 * 惰性解析一个平台 SDK。
 *
 * 少装依赖应该表现为「这一行机器人离线」，而不是「插件起不来」——一个可选的
 * 对外通道没有资格否决整个插件。
 *
 * @param {string} packageName
 * @param {any} [injected] - 测试注入的假 SDK（生产永远省略）
 * @returns {any}
 */
export function loadSdk(packageName, injected) {
  if (injected !== undefined && injected !== null) return injected
  return require(packageName)
}

/**
 * 两个适配器共用的状态镜像 + 错误上报出口。
 *
 * 这一段以前在 `wecom.js` 与 `feishu.js` 各抄一份：状态值域（三个词）、只在真的
 * 变化时回调、错误一律规范成 `Error`、回调抛异常只变一行 warn——四条契约任何一条
 * 在一家改了另一家没改，router / runtime 就会只对一半平台成立。放到这里之后两家
 * 从同一处拿出口，只保留各自的平台私有逻辑。
 *
 * @param {object} input
 * @param {{ info?: Function, warn?: Function }} [input.log]
 * @param {string} [input.prefix] - 日志前缀（带 botId / appId）
 * @param {{ onStatus?: Function, onError?: Function }} [input.hooks]
 * @returns {{
 *   safe: (fn: Function, label: string) => (...args: any[]) => any,
 *   getStatus: () => 'connecting' | 'online' | 'offline',
 *   setStatus: (next: 'connecting' | 'online' | 'offline') => void,
 *   reportError: (error: unknown) => void,
 * }}
 */
export function createAdapterControls({ log, prefix = '', hooks = {} } = {}) {
  const safe = createSafe(log, prefix)
  const invoke = (fn, label) => safe(fn, label)()
  /** @type {'connecting' | 'online' | 'offline'} */
  let status = 'offline'
  const getStatus = () => status
  /** 状态只在真的变了的时候回调一次：面板每 3 秒轮询，抖一下就多一次写盘。 */
  const setStatus = (next) => {
    if (status === next) return
    status = next
    invoke(() => hooks.onStatus?.(next), `onStatus(${next})`)
  }
  const reportError = (error) => {
    const normalized = error instanceof Error ? error : new Error(messageOf(error))
    invoke(() => hooks.onError?.(normalized), 'onError')
  }
  return { safe, getStatus, setStatus, reportError }
}

/**
 * 「这不是一段文字，而是一个文件请求」。
 *
 * router 只用这一个形状把文件交给适配器：
 *   `{ kind: 'file', buffer, name, mediaType: 'image' | 'file' }`
 * 适配器只认这一个形状。文本永远是 string，所以判据是「对象且有 kind:'file'」，
 * 不是「不是 string」——那样一个手滑传进来的 undefined 会被当成空文件去上传。
 *
 * @param {unknown} value
 * @returns {value is { kind: 'file', buffer: Buffer, name?: string, mediaType?: string }}
 */
export function isFileRequest(value) {
  return value !== null && typeof value === 'object' && value.kind === 'file'
}
