/**
 * 出站媒体的**纯规则层**：路径边界、类型判定、大小上限。
 *
 * 这一层故意只做三件事，而且**不碰网络、不读文件内容**：出站是一条不可撤回的
 * 外发通道（PRD D2），所以「能不能发」必须能在没有 bot、没有群的情况下被单测
 * 钉死。真正的读 / 上传 / 选通道在 `router.sendAttachment`。
 *
 * 校验顺序是有意的，不能调换：
 *
 * 1. **先纯词法**比一次工作区前缀——这一关不碰磁盘，所以「工作区外存在」与
 *    「工作区外不存在」给出**同一句话**，越界路径不能拿来当存在性探针；
 * 2. 词法在内之后才 `realpath`，再按 `realpath` 的结果**复核一次**前缀——这一
 *    关收的是「工作区内有个链接指向外面」；
 * 3. 越界判定之后才 `stat` —— 越界的文件连它多大、是不是目录都不该问出来；
 * 4. 大小在 `readFile` **之前**就用 `stat` 判掉（PRD R4）—— 不允许把 60MB 读
 *    进内存再报错。
 *
 * 前缀比较带分隔符：`/a/bc` 不能被当成 `/a/b` 的子路径，否则工作区旁边一个
 * 前缀相同的目录就能把文件读出去。两道闸门拒绝时给的是**同一句话**：「直接写
 * 工作区外的绝对路径」在词法关就被挡下，「工作区内有个链接指向外面」在 realpath
 * 关被挡下，模型看不出区别。
 *
 * **硬链接这道闸门管不了**：`realpath` 不解硬链接，把一个工作区外的文件 `mklink /H`
 * 进来，这里看到的就是「工作区内的普通文件」。路径式边界表达不了「来源」，
 * 这条限制写在 design §6 与 README 里。
 *
 * 失败一律抛 `Error`，消息前缀见 `design.md` §3（模型与测试共同依赖它）。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * 单文件上限 48 MiB。
 *
 * 与入站上限（attachment.js 的 200MB）是两套数：出站上限由企微 SDK 的分片能力
 * 决定——单片 ≤ 512KiB、最多 100 片 ⇒ 约 48.8MiB。取 48 MiB 留一点余量。
 */
export const MAX_OUTBOUND_BYTES = 48 * 1024 * 1024

/**
 * 按扩展名判定的图片白名单。
 *
 * 企微没写明图片格式白名单（research 第 2 条），gif/webp 是否被接受视版本而定。
 * 这个集合只决定「当成 image 发」还是「当成 file 发」，**不看内容**：扩展名
 * 撒谎的后果是企微拒收，错误原样回到模型，比嗅探一份 PDF 里有没有 PNG 头更
 * 可解释。其余一律 `file`（pdf / docx / xlsx / zip / 7z / log 一视同仁）。
 */
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])

/**
 * 按扩展名判定这条消息该以什么媒体类型发出。
 *
 * @param {unknown} filename - 文件名或任意路径（只看最后一段的扩展名）
 * @returns {'image' | 'file'}
 */
export function mediaKindFor(filename) {
  const name = typeof filename === 'string' ? filename.trim() : ''
  return IMAGE_EXTENSIONS.has(path.extname(name).toLowerCase()) ? 'image' : 'file'
}

/**
 * 比较两个路径时怎么归一。Windows 的路径**大小写不敏感**，而 `realpath` 对同一
 * 个目录两次调用一般给出同样的大小写——「一般」不是保证，所以这里显式折平。
 *
 * @param {string} value
 * @returns {string}
 */
function comparable(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

/**
 * 把一个路径解析成「工作区里的一个普通文件」，或抛出一句具体的理由。
 *
 * @param {unknown} cwd - 会话工作区（`session.header.cwd`，必须是绝对路径）
 * @param {unknown} requested - 模型给的路径：工作区相对路径，或工作区内的绝对路径
 * @returns {Promise<{ realPath: string, name: string, bytes: number,
 *   kind: 'image' | 'file' }>} `realPath` 是 realpath 之后的绝对路径
 */
export async function resolveWorkspaceFile(cwd, requested) {
  const root = typeof cwd === 'string' ? cwd.trim() : ''
  // 老会话没记 cwd：与入站「拒收附件」同口径，宁可不发，也不相对 process.cwd()
  // 去解释一个相对路径（那会变成「发给谁」都不确定）。
  if (root === '' || !path.isAbsolute(root)) throw new Error('这个会话没有工作区')

  let realRoot
  try {
    realRoot = await fs.realpath(root)
  } catch {
    // 工作区本身不存在 / 读不了：对模型来说就是「没有工作区」。
    throw new Error('这个会话没有工作区')
  }

  const input = typeof requested === 'string' ? requested.trim() : ''
  if (input === '') throw new Error('没有指定要发送的文件路径')

  const rootKey = comparable(realRoot)
  const prefix = rootKey.endsWith(path.sep) ? rootKey : `${rootKey}${path.sep}`

  /**
   * 这个绝对路径在不在工作区里（**只比字符串，不看磁盘**）。
   *
   * @param {string} absolute
   * @returns {boolean}
   */
  const inside = (absolute) => {
    const key = comparable(absolute)
    // 工作区本身（`path: '.'`）算「在内」：它是个目录，由下面 stat 那一关回
    // `不是普通文件`。除此之外必须以上面带分隔符的前缀开头。
    return key === rootKey || key.startsWith(prefix)
  }

  // 绝对路径原样参与 resolve（`path.resolve` 遇到绝对路径会忽略 base）；
  // 相对路径以**realpath 之后的工作区**为根，避免经由工作区自己的软链再绕一圈。
  // resolve 顺带把 `..` 和重复分隔符折平，所以词法判定看到的就是最终形态。
  const target = path.resolve(realRoot, input)

  // **这一关必须在 `realpath` 之前。** 反过来写就是一个存在性 oracle：工作区外的
  // `C:\Windows\win.ini` 会走「realpath 成功 ⇒ 文件不在会话工作区内」，而
  // `C:\Windows\并不存在.ini` 会走「realpath ENOENT ⇒ 文件不存在」——两条前缀
  // 并排，被注入的模型就能一位一位地问出工作区外面有没有某个文件。词法判定不
  // 碰磁盘，这两种情况在这里给出**同一句话**。
  if (!inside(target)) throw new Error('文件不在会话工作区内')

  /** @type {string} */
  let realTarget
  try {
    realTarget = await fs.realpath(target)
  } catch (error) {
    // 词法上已经在工作区里，这里再失败就只剩「工作区内确实没有这个路径」。
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw new Error('文件不存在')
    throw new Error(`读取失败：${error && error.message || error}`)
  }

  // 词法在内、解完却在外：只剩「工作区里有个链接指向外面」这一类，答案与上面
  // 那条词法拒绝**逐字相同**，所以两种越界对模型不可区分。
  //
  // 残留（design §6 已记）：一个指向工作区外**不存在**路径的链接，会在这一行
  // 之前就 ENOENT ⇒ 仍能问出 1 bit「外面有没有这个路径」。只泄露存在性、不含
  // 任何内容，且要问就得先能在工作区里落一个链接；路径式边界无法表达更多。
  if (!inside(realTarget)) throw new Error('文件不在会话工作区内')

  // 先判越界、后 stat：越界的路径连 metadata 都不碰（PRD R2/A3）。
  let info
  try {
    info = await fs.stat(realTarget)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw new Error('文件不存在')
    throw new Error(`读取失败：${error && error.message || error}`)
  }

  // 目录、设备、FIFO、socket 都不是「一个文件」：发出去的只能是字节。
  if (!info.isFile()) throw new Error('不是普通文件')

  // 大小必须在这里判掉：调用方拿到 file 之后就会 readFile（PRD R4）。
  if (info.size > MAX_OUTBOUND_BYTES) {
    throw new Error(`文件超过 48 MiB（实际 ${info.size} 字节）`)
  }

  const name = path.basename(realTarget)
  return {
    realPath: realTarget,
    name,
    bytes: info.size,
    kind: mediaKindFor(name),
  }
}
