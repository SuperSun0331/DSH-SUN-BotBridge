/**
 * 附件落盘：企微给的是「加密 URL + 每条唯一的 aeskey」，解密交给 SDK 的
 * `downloadFile(url, aesKey)`，本模块不碰加解密，也不新增任何依赖。
 *
 * **这个模块不拥有任何目录。** 落点是调用方给的那一个「会话工作区」——
 * 附件是会话的资产，不是桥接器的缓存（2026-11-18 拍板）——本模块只往
 * `<工作区>/attachments/` 里写，桥的 `$DSH_HOME/wecom-bridge/` 下不再留东西。
 *
 * 往里写之前要过四道关，每一道都是为了不把外面的「脏东西」带进会话工作区：
 *
 * 1. **净化名字**——远端返回的 `filename` 是外部输入：可能是完整路径、可能带
 *    `../../`、可能带 NUL。只取最后一段、去掉 `..` 与控制字符，再按字节截断。
 * 2. **限量**——单文件 200MB。超限只返回理由，不抛，也不留半截文件。
 * 3. **目录确认**——文件名净化之后再算一次「目标文件的父目录就是 attachments」，
 *    不一致宁可拒收。这条正常永远走不到，它是「名字来自外部」的保险。
 * 4. **realpath 包含**——`attachments` 可能是指向工作区之外的符号链接。建目录
 *    之后用 realpath 判一次，并**用 realpath 之后的目录写入**，不顺着链接写出去。
 *
 * 落盘权限与 `state.json` 同口径（新建目录 0700、文件 0600）：别人发来的附件
 * 同样可能是敏感内容。已存在的 `attachments/` 不改它的 mode —— 工作区是用户的。
 *
 * 失败一律是返回值而不是异常：调用点在 WS 回调链上，抛出去就是宿主崩溃
 * （PRD R6「所有 IO 失败只告警不抛」）。
 */
import fs from 'node:fs'
import path from 'node:path'

/** 单文件上限（200MB）。超过就只回一句提示，不落盘。 */
export const MAX_ATTACHMENT_BYTES = 200 * 1024 * 1024

/**
 * 一条消息最多收几个附件。
 *
 * `mixed` 消息的 `msg_item` 长度由发送方决定，没有上限就等于让陌生人一次
 * 写满磁盘；取 10 是因为人一次性发图文混排很少超过这个数。
 */
export const MAX_ATTACHMENTS_PER_MESSAGE = 10

/**
 * 工作区里放附件的那一层目录名。
 *
 * 不直接丢在工作区根上是有意的：工作区可能是 git 仓库，群里发一个叫
 * `README.md` 的文件就会覆盖工程文件。专用子目录把「外部来的东西」关在一层里。
 */
export const ATTACHMENTS_DIR_NAME = 'attachments'

/** 文件名按 UTF-8 字节截断到的上限。ext4 单段上限 255 字节，留足余量。 */
const MAX_NAME_BYTES = 180

/** `msgid` 当目录名时截到的字符数。msgid 本身不该这么长，这是防御性的。 */
const MAX_SEGMENT_CHARS = 64

/** 重名时最多试到第几号。到这个数还排不上，就当这条附件收不下。 */
const MAX_NAME_ATTEMPTS = 1000

/**
 * 把任意字符串变成「安全的一段路径」。
 *
 * 只保留 `[A-Za-z0-9._-]`，其余一律换成 `_`；再把连续的 `.` 压平，这样
 * `../../etc` 这种输入既不会留下分隔符，也不会留下一个能当 `..` 用的段。
 *
 * @param {unknown} value
 * @param {string} [fallback]
 * @returns {string}
 */
export function sanitizeSegment(value, fallback = 'item') {
  const raw = typeof value === 'string' ? value : ''
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, MAX_SEGMENT_CHARS)
  return cleaned === '' ? fallback : cleaned
}

/**
 * 净化远端文件名。
 *
 * 规则按「宁可改名，不可越界」来定：
 * - 先只取最后一段（`/` 和 `\` 都算分隔符，企微的 filename 在 Windows 上抓过反斜杠）；
 * - 去控制字符（POSIX 的路径在 NUL 处会被截断）；
 * - 换掉 Windows 保留标点；
 * - `..` 压成 `_`（`..` 在文件名里没有任何正当用途）；
 * - 去掉开头的点（隐藏文件 / 保留名）与首尾空白；
 * - 按字节截断，保留扩展名。
 *
 * 空名字不报错，退回 `<kind>-<index>`，扩展名尽量从内容里猜。
 *
 * @param {unknown} input
 * @param {{ kind?: string, index?: number, ext?: string }} [options]
 * @returns {string}
 */
export function sanitizeFilename(input, { kind = 'file', index = 0, ext = '' } = {}) {
  const fallback = `${kind}-${index + 1}${ext}`
  const raw = typeof input === 'string' ? input : ''
  const base = raw.split(/[\\/]/).pop() ?? ''
  const name = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[.\s]+/, '')
    .trim()
  if (name === '') return clampName(fallback)
  return clampName(name)
}

/**
 * 按 UTF-8 字节截断文件名，但不切在字符中间，也不丢掉扩展名。
 *
 * @param {string} name
 * @returns {string}
 */
function clampName(name) {
  if (Buffer.byteLength(name, 'utf8') <= MAX_NAME_BYTES) return name

  let ext = path.extname(name)
  // 扩展名自己就能吃掉整个预算（`a.` + 300 个 `b`）——那是异常输入，截短它。
  // 不截的话 stem 一个字符都放不下，总长反而超过上限，落盘 ENAMETOOLONG。
  if (Buffer.byteLength(ext, 'utf8') > 32) ext = headBytes(ext, 32)
  const stem = name.slice(0, name.length - path.extname(name).length)
  const budget = Math.max(0, MAX_NAME_BYTES - Buffer.byteLength(ext, 'utf8'))
  const out = headBytes(stem, budget)
  const trimmed = out.replace(/[.\s]+$/, '')
  return `${trimmed === '' ? 'attachment' : trimmed}${ext}`
}

/**
 * 按 UTF-8 字节取前缀，不切在字符中间。
 *
 * @param {string} text
 * @param {number} budget
 * @returns {string}
 */
function headBytes(text, budget) {
  let out = ''
  let used = 0
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8')
    if (used + size > budget) break
    used += size
    out += char
  }
  return out
}

/**
 * 从内容头猜扩展名。
 *
 * 只在远端**没有**给文件名时用得上：企微的 `file` 消息体只有 `url` + `aeskey`，
 * 文件名是下载响应里带的，偶尔为空。有名字就信名字，没名字才猜。
 *
 * @param {unknown} buffer
 * @returns {string} 带点的扩展名，猜不出就是空串
 */
export function guessExtension(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return ''
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return '.png'
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return '.jpg'
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) return '.gif'
  if (buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46) return '.pdf'
  if (buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04) return '.zip'
  if (buffer.length >= 8 && buffer.subarray(4, 8).toString('latin1') === 'ftyp') return '.mp4'
  return ''
}

/**
 * 会话工作区里的附件目录。
 *
 * 只接受绝对路径：`session.header.cwd` 按格式定义就是绝对路径，收到别的形态
 * 说明这一行拿到的不是工作区，此时返回空串让调用方拒收 —— 宁可不收，也不
 * 相对着 `process.cwd()` 把文件写到某个无关目录里。
 *
 * @param {unknown} cwd
 * @returns {string} 绝对路径，或空串表示「这个会话没有工作区」
 */
export function workspaceAttachmentsDir(cwd) {
  const root = typeof cwd === 'string' ? cwd.trim() : ''
  if (root === '' || !path.isAbsolute(root)) return ''
  return path.join(root, ATTACHMENTS_DIR_NAME)
}

/**
 * @typedef {{ ok: true, path: string, rel: string, filename: string, bytes: number }
 *   | { ok: false, reason: string }} SaveResult
 */

/**
 * @param {object} options
 * @param {(input: { bindingId?: string, url: string, aesKey?: string, kind: string, name?: string, maxBytes?: number })
 *   => Promise<{ buffer: Buffer, filename?: string }>} [options.download]
 * @param {{ info?: Function, warn?: Function }} [options.log]
 */
export function createAttachmentStore({ download, log } = {}) {
  /**
   * 本进程内「谁写过哪个文件」。两个用途：
   *
   * - **幂等**：企微重投同一条消息时，`msgid` + `index` 命中就直接返回上次的
   *   路径，不会再落第二份 `photo-2.png`。
   * - **跨重启会退化**：宿主重启后这张表是空的，重投的同一条消息会走重名兜底。
   *   这是 at-least-once 去重的既有代价（README「边界」有记）。
   *
   * @type {Map<string, string>}
   */
  const owners = new Map()

  const notify = (level, message) => {
    try {
      log?.[level]?.(message)
    } catch {
      // 日志永远不能成为压垮桥的那一环。
    }
  }

  /**
   * 建目录、判越界，返回真实路径。
   *
   * 只有**新建**的目录才 chmod：用户自己的 `attachments/` 可能有意留 0755，
   * 桥没有资格替它改。
   *
   * @param {string} root - 会话工作区（绝对路径）
   * @returns {{ realDir: string, realRoot: string }}
   */
  function prepare(root) {
    const dir = path.join(root, ATTACHMENTS_DIR_NAME)
    const created = !fs.existsSync(dir)
    if (created) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      try {
        fs.chmodSync(dir, 0o700)
      } catch {
        // 没有 POSIX 权限位的文件系统（或不是属主）保持默认即可。
      }
    }

    const realDir = fs.realpathSync(dir)
    const realRoot = fs.realpathSync(root)
    const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`
    if (realDir !== realRoot && !realDir.startsWith(prefix)) {
      const error = new Error(`${ATTACHMENTS_DIR_NAME} 指向工作区之外`)
      error.code = 'ESCAPE'
      throw error
    }
    return { realDir, realRoot }
  }

  /**
   * 找一个没被占用的文件名。
   *
   * @param {string} dir - realpath 之后的目录
   * @param {string} filename - 已净化的名字
   * @returns {string} 绝对路径，排不上就是空串
   */
  function allocate(dir, filename) {
    const direct = path.join(dir, filename)
    if (!fs.existsSync(direct)) return direct

    const ext = path.extname(filename)
    const stem = ext === '' ? filename : filename.slice(0, filename.length - ext.length)
    for (let n = 2; n < MAX_NAME_ATTEMPTS; n += 1) {
      const candidate = path.join(dir, `${stem}-${n}${ext}`)
      if (!fs.existsSync(candidate)) return candidate
    }
    return ''
  }

  /**
   * 下载并落盘一个附件。
   *
   * @param {{ bindingId?: string, msgid?: string, workspace?: string, attachment?: any, index?: number }} input
   * @returns {Promise<SaveResult>}
   */
  async function save({ bindingId, msgid, workspace, attachment, index = 0 } = {}) {
    const root = typeof workspace === 'string' ? workspace.trim() : ''
    if (workspaceAttachmentsDir(root) === '') return { ok: false, reason: '这个会话没有工作区' }

    const url = typeof attachment?.url === 'string' ? attachment.url : ''
    if (url === '') return { ok: false, reason: '附件没有下载地址' }
    if (typeof download !== 'function') return { ok: false, reason: '附件下载未启用' }

    const kind = typeof attachment?.kind === 'string' && attachment.kind !== '' ? attachment.kind : 'file'

    let downloaded
    try {
      downloaded = await download({
        bindingId,
        url,
        aesKey: attachment?.aesKey,
        kind,
        name: typeof attachment?.name === 'string' ? attachment.name : undefined,
        maxBytes: MAX_ATTACHMENT_BYTES,
      })
    } catch (error) {
      const reason = String(error && error.message || error)
      // URL 带临时签名，绝不写进日志。
      notify('warn', `attachment download failed (${bindingId || '-'}): ${reason}`)
      return { ok: false, reason: `下载失败（${reason}）` }
    }

    const buffer = Buffer.isBuffer(downloaded?.buffer) ? downloaded.buffer : null
    if (buffer === null || buffer.length === 0) return { ok: false, reason: '下载到的内容是空的' }
    if (buffer.length > MAX_ATTACHMENT_BYTES) {
      const limit = Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)
      notify('warn', `attachment too large (${bindingId || '-'}): ${buffer.length} bytes > ${limit}MB`)
      return { ok: false, reason: `文件超过 ${limit}MB，没有收下` }
    }

    // 幂等：同一条消息的同一个位置已经落过盘，就不再写第二份。
    const key = `${bindingId || '-'}|${msgid || '-'}|${index}`
    const previous = owners.get(key)
    if (typeof previous === 'string' && fs.existsSync(previous)) {
      return {
        ok: true,
        path: previous,
        rel: relativeOf(root, previous),
        filename: path.basename(previous),
        bytes: buffer.length,
      }
    }

    const ext = guessExtension(buffer)
    const filename = sanitizeFilename(downloaded?.filename, { kind, index, ext })

    let realDir
    let realRoot
    try {
      ({ realDir, realRoot } = prepare(root))
    } catch (error) {
      const reason = String(error && error.message || error)
      notify('warn', `attachment workspace rejected (${bindingId || '-'}): ${reason}`)
      if (error?.code === 'ESCAPE') return { ok: false, reason: `附件目录不可用（${reason}）` }
      return { ok: false, reason: '写文件失败' }
    }

    const target = allocate(realDir, filename)
    if (target === '') return { ok: false, reason: `同名附件太多了（${filename}）` }

    // 净化之后再确认一次。如果文件名还能跳出目录，宁可拒收也不写。
    const resolvedTarget = path.resolve(target)
    if (path.dirname(resolvedTarget) !== path.resolve(realDir)) {
      return { ok: false, reason: '附件文件名不合法' }
    }

    try {
      fs.writeFileSync(resolvedTarget, buffer, { mode: 0o600 })
      try {
        fs.chmodSync(resolvedTarget, 0o600)
      } catch {
        // 同上：非 POSIX 文件系统。
      }
    } catch (error) {
      const reason = String(error && error.message || error)
      notify('warn', `attachment write failed (${resolvedTarget}): ${reason}`)
      return { ok: false, reason: '写文件失败' }
    }

    owners.set(key, resolvedTarget)
    notify('info', `attachment saved: ${resolvedTarget} (${buffer.length} bytes)`)
    return {
      ok: true,
      path: resolvedTarget,
      rel: path.relative(realRoot, resolvedTarget),
      filename: path.basename(resolvedTarget),
      bytes: buffer.length,
    }
  }

  /**
   * 相对会话工作区的路径。注入文本用这个：agent 的文件工具就以工作区为根，
   * 给它相对路径比给 `/home/dsh/attachments/x.png` 更贴近它看到的世界。
   *
   * @param {unknown} workspace
   * @param {string} absolute
   * @returns {string} 工作区相对路径；算不出来就退回绝对路径
   */
  function relativeOf(workspace, absolute) {
    const root = typeof workspace === 'string' ? workspace.trim() : ''
    if (root === '' || !path.isAbsolute(root)) return absolute
    try {
      const rel = path.relative(fs.realpathSync(root), absolute)
      return rel === '' ? absolute : rel
    } catch {
      return absolute
    }
  }

  return { save }
}
