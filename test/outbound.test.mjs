/**
 * 出站媒体的两道闸门：**路径边界**与**大小上限**。
 *
 * 出站是不可撤回的外发通道，所以这里的测试重点不是 happy path，而是「凭什么
 * 拒绝」：`../` 逃逸、指向外面的软链、目录、不存在、超过 48 MiB、没有工作区。
 * 每条拒绝都必须是**一句具体理由**（design §3 的固定前缀），而且**一个字节都
 * 没有读**——最后这一条用「工具层没有调用 sendAttachment」来钉（implement.md
 * 复核闸门：可用注入的 fs 假件，或断言上传次数为 0；这里取后者）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import {
  MAX_OUTBOUND_BYTES,
  mediaKindFor,
  resolveWorkspaceFile,
} from '../lib/host/outbound.js'
import { SEND_FILE_TOOL, registerTools } from '../lib/host/tool.js'

/** 会话 id 随便编一个：这一层只把它当字符串用。 */
const SESSION = '11111111-2222-4333-8444-555555555555'

/** 这一次跑出来的临时目录，跑完一起删（不留一打目录在 %TEMP% 里）。 */
const madeDirs = []

function tempDir(prefix = 'wecom-bridge-outbound-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  madeDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of madeDirs) fs.rmSync(dir, { recursive: true, force: true })
})

/** 一个真实存在的工作区，里面放一个 1 字节的文件。 */
function workspace() {
  const root = tempDir()
  fs.writeFileSync(path.join(root, 'photo.png'), 'x')
  return root
}

/**
 * 造一个刚好 `size` 字节的文件，但不真的写进去：`truncate` 只改长度，
 * 48MiB 的用例因此是毫秒级的，也不吃内存。
 */
function sparseFile(filePath, size) {
  fs.writeFileSync(filePath, '')
  fs.truncateSync(filePath, size)
  return filePath
}

/** 一个指向工作区**之外**的链接。Windows 上用 junction，不需要管理员权限。 */
function escapeLink(root, outside) {
  const link = path.join(root, 'outside-link')
  try {
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    return link
  } catch {
    return null
  }
}

/**
 * 断言一个 promise 以**逐字一致**的中文前缀失败。
 *
 * 不用 `assert.rejects(p, /^前缀/)`：正则匹配的是 `String(error)`，也就是
 * `Error: 前缀…`，`^` 永远对不上。前缀是 design §3 的契约，所以这里按
 * `error.message` 逐字断言。
 *
 * @param {Promise<unknown> | (() => Promise<unknown>)} promise
 * @param {string} prefix
 */
async function rejectsWith(promise, prefix) {
  await assert.rejects(promise, error => {
    assert.equal(typeof error?.message, 'string')
    assert.ok(
      error.message.startsWith(prefix),
      `错误消息应以「${prefix}」开头，实际是「${error.message}」`,
    )
    return true
  })
}

// ── 类型判定 ──────────────────────────────────────────────────────

test('a name decides the media type, and only three image families are images', () => {
  for (const name of ['a.png', 'a.PNG', 'b.jpg', 'b.JPEG', 'c.gif', 'd.webp']) {
    assert.equal(mediaKindFor(name), 'image', name)
  }
  // 其余一律当 file 发：pdf/docx/xlsx/zip/7z/log 一视同仁（PRD R3）。
  for (const name of ['a.pdf', 'a.docx', 'a.xlsx', 'a.zip', 'a.7z', 'a.log', 'a.tar.gz', 'README', '']) {
    assert.equal(mediaKindFor(name), 'file', name)
  }
  // 扩展名撒谎是发出去之后由企微拒收的事，判定这一层不做内容嗅探。
  assert.equal(mediaKindFor('a.png.txt'), 'file')
  assert.equal(mediaKindFor('a.bmp'), 'file')
  // 非字符串输入不该抛。
  assert.equal(mediaKindFor(undefined), 'file')
  assert.equal(mediaKindFor(42), 'file')
})

test('the outbound cap is the SDK shard budget, not the inbound 25MB', () => {
  assert.equal(MAX_OUTBOUND_BYTES, 48 * 1024 * 1024)
  assert.ok(MAX_OUTBOUND_BYTES > 25 * 1024 * 1024)
})

// ── 路径边界 ──────────────────────────────────────────────────────

test('a relative path is resolved inside the workspace and describes the file', async () => {
  const root = workspace()
  const file = await resolveWorkspaceFile(root, 'photo.png')

  assert.equal(file.realPath, fs.realpathSync(path.join(root, 'photo.png')))
  assert.equal(file.name, 'photo.png')
  assert.equal(file.bytes, 1)
  assert.equal(file.kind, 'image')
  assert.equal(path.isAbsolute(file.realPath), true)
})

test('an absolute path inside the workspace is accepted, and nested names work', async () => {
  const root = workspace()
  fs.mkdirSync(path.join(root, 'out', 'deep'), { recursive: true })
  fs.writeFileSync(path.join(root, 'out', 'deep', '报告.pdf'), 'pdf')

  const byAbsolute = await resolveWorkspaceFile(root, path.join(root, 'out', 'deep', '报告.pdf'))
  assert.equal(byAbsolute.name, '报告.pdf')
  assert.equal(byAbsolute.kind, 'file')
  assert.equal(byAbsolute.bytes, 3)

  const byRelative = await resolveWorkspaceFile(root, path.join('out', 'deep', '报告.pdf'))
  assert.equal(byRelative.realPath, byAbsolute.realPath)
})

test('a path that climbs out of the workspace is refused without being stat-ed', async () => {
  const root = workspace()
  const outside = tempDir('wecom-bridge-outside-')
  // 外面那个文件是**真实存在**的：拒绝的理由必须来自边界判断，而不是「找不到」。
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'chmod 600')

  const relative = `..${path.sep}${path.basename(outside)}${path.sep}secret.txt`
  await rejectsWith(resolveWorkspaceFile(root, relative), '文件不在会话工作区内')
  // 绝对路径同样被挡下：D2 只接受工作区内。
  await rejectsWith(
    resolveWorkspaceFile(root, path.join(outside, 'secret.txt')),
    '文件不在会话工作区内',
  )
})

test('an outside path answers the same whether or not it exists', async () => {
  const root = workspace()
  const outside = tempDir('wecom-bridge-oracle-')
  fs.writeFileSync(path.join(outside, 'there.txt'), 'x')

  /**
   * 拿到一条拒绝的理由（不抛就成了 `null`，让下面的断言直接失败）。
   *
   * @param {string} requested
   */
  async function messageOf(requested) {
    try {
      await resolveWorkspaceFile(root, requested)
    } catch (error) {
      return error.message
    }
    return null
  }

  const existing = await messageOf(path.join(outside, 'there.txt'))
  // 关键：**不存在**的越界路径必须给出与存在的那个**逐字相同**的答案，否则模型
  // 可以一位一位地问出工作区外面有什么（先 `realpath` 再判越界就是这种漏洞）。
  assert.equal(await messageOf(path.join(outside, 'never-there.txt')), existing)
  assert.ok(String(existing).startsWith('文件不在会话工作区内'))

  // 「外面有没有这个目录」同样问不出来。
  assert.equal(
    await messageOf(path.join(os.tmpdir(), 'wecom-bridge-no-such-dir-xyz', 'a.txt')),
    existing,
  )
  // `../` 这条最常用的探测路也一样。
  assert.equal(
    await messageOf(`..${path.sep}${path.basename(outside)}${path.sep}never-there.txt`),
    existing,
  )
})

test('a sibling directory that shares the workspace prefix does not count as inside', async () => {
  // `/a/b` 的前缀判定必须带分隔符，否则 `/a/bc` 会被当成工作区内。
  const parent = tempDir('wecom-bridge-prefix-')
  const root = path.join(parent, 'ws')
  const sibling = path.join(parent, 'ws-evil')
  fs.mkdirSync(root, { recursive: true })
  fs.mkdirSync(sibling, { recursive: true })
  fs.writeFileSync(path.join(sibling, 'secret.txt'), 'nope')

  await rejectsWith(
    resolveWorkspaceFile(root, path.join(sibling, 'secret.txt')),
    '文件不在会话工作区内',
  )
})

test('a link pointing out of the workspace is refused, whatever it is called', async (t) => {
  const root = workspace()
  const outside = tempDir('wecom-bridge-link-')
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'leak')

  const link = escapeLink(root, outside)
  if (link === null) {
    t.skip('这个平台不允许创建软链 / junction')
    return
  }

  await rejectsWith(
    resolveWorkspaceFile(root, path.join('outside-link', 'secret.txt')),
    '文件不在会话工作区内',
  )
})

test('a directory, a missing file and a nameless path each say exactly what is wrong', async () => {
  const root = workspace()
  fs.mkdirSync(path.join(root, 'out'), { recursive: true })

  await rejectsWith(resolveWorkspaceFile(root, 'out'), '不是普通文件')
  await rejectsWith(resolveWorkspaceFile(root, '.'), '不是普通文件')
  await rejectsWith(resolveWorkspaceFile(root, 'nope.txt'), '文件不存在')
  await rejectsWith(resolveWorkspaceFile(root, ''), '没有指定要发送的文件路径')
})

test('a session without a workspace refuses to resolve anything at all', async () => {
  for (const cwd of ['', '   ', 'relative/dir', undefined, null, 42, path.join(os.tmpdir(), 'wecom-bridge-does-not-exist')]) {
    await rejectsWith(resolveWorkspaceFile(cwd, 'photo.png'), '这个会话没有工作区')
  }
})

test('the cap is checked with stat, so the boundary is exact', async (t) => {
  const root = workspace()
  // 这两个是 48MiB 级的文件，用完就删：不给磁盘留石头。
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  sparseFile(path.join(root, 'exactly.bin'), MAX_OUTBOUND_BYTES)
  const atCap = await resolveWorkspaceFile(root, 'exactly.bin')
  assert.equal(atCap.bytes, MAX_OUTBOUND_BYTES)
  assert.equal(atCap.kind, 'file')

  sparseFile(path.join(root, 'over.bin'), MAX_OUTBOUND_BYTES + 1)
  await rejectsWith(resolveWorkspaceFile(root, 'over.bin'), '文件超过 48 MiB')
})

// ── 工具面（参数 / 结果形状 / 拒绝路径不发送） ────────────────────

/**
 * 一个只收 `register()` 的假注册表。
 *
 * `readTools` 会先试 `reflect.get`、再试 `ctx.get`，最后才是 `ctx.tools`——
 * 这里走的就是最后那条（与宿主把工具服务直接挂在 context 上时一致）。
 */
function fakeTools() {
  const registered = []
  return {
    registered,
    ctx: { tools: { register: definition => registered.push(definition) } },
  }
}

/** 工具层用到的两个出口：查绑定、发文件（这里只记录，不碰网络）。 */
function fakeDeps({ bindingId = 'bind-x', chatId = 'CHAT-A' } = {}) {
  const sent = []
  return {
    sent,
    deps: {
      findBindingBySession: sessionId => (sessionId === SESSION ? { id: bindingId, sessionId, chatId } : undefined),
      sendAttachment: async (id, file) => {
        sent.push({ id, file })
        return { name: file.name, kind: file.kind, bytes: file.bytes, mediaId: 'media-1', via: 'reply' }
      },
    },
  }
}

/** 注册一次，拿回工具定义。 */
async function toolWith(deps) {
  const fake = fakeTools()
  assert.equal(await registerTools(fake.ctx, deps), true)
  assert.equal(fake.registered.length, 1)
  return fake.registered[0]
}

/** 一次工具调用：会话 id / 工作区由参数决定。 */
function call(definition, { cwd, path: filePath, aborted = false }) {
  const session = { id: SESSION, header: {} }
  if (cwd !== undefined) session.header.cwd = cwd
  const controller = new AbortController()
  if (aborted) controller.abort()
  return definition.execute(
    { path: filePath },
    { agent: { id: SESSION, session }, signal: controller.signal },
  )
}

test('the tool declares the shape the design promised', async () => {
  assert.equal(SEND_FILE_TOOL, 'wecom_send_file')
  const definition = await toolWith(fakeDeps().deps)

  assert.equal(definition.name, 'wecom_send_file')
  assert.equal(definition.parameters.type, 'object')
  assert.deepEqual(definition.parameters.required, ['path'])
  assert.equal(definition.parameters.properties.path.type, 'string')
  for (const key of ['name', 'kind', 'bytes', 'mediaId', 'via']) {
    assert.ok(definition.output.schema.properties[key], key)
  }
  // 编译之后的形状必须是宿主认的那一份：`required` 是 object 节点上的**数组**，
  // 不能留在属性节点上（`ctx.tools.register()` 会用 assertSupportedJsonSchema
  // 检查它，属性上的 `required` 直接违规，工具就注册不上了）。
  assert.deepEqual(definition.output.schema.required, ['name', 'kind', 'bytes', 'mediaId', 'via'])
  assert.equal(definition.output.schema.additionalProperties, false)
  for (const key of ['path']) {
    assert.equal(Object.hasOwn(definition.parameters.properties[key], 'required'), false, key)
  }
  for (const key of ['name', 'kind', 'bytes', 'mediaId', 'via']) {
    assert.equal(Object.hasOwn(definition.output.schema.properties[key], 'required'), false, key)
  }

  // 一句人话：文件名 / 类型 / 字节数 / 走哪条通道。
  const rendered = definition.output.render({ path: 'a.png' }, { name: 'a.png', kind: 'image', bytes: 12, mediaId: 'm', via: 'reply' })
  assert.equal(rendered[0].type, 'text')
  assert.ok(rendered[0].text.includes('a.png'))
  assert.ok(rendered[0].text.includes('12'))
  assert.ok(rendered[0].text.includes('回复'))
})

test('a file inside the workspace is handed to sendAttachment with its facts', async () => {
  const root = workspace()
  const { deps, sent } = fakeDeps()
  const definition = await toolWith(deps)

  const result = await call(definition, { cwd: root, path: 'photo.png' })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].id, 'bind-x')
  assert.equal(sent[0].file.name, 'photo.png')
  assert.equal(sent[0].file.kind, 'image')
  assert.deepEqual(result, { name: 'photo.png', kind: 'image', bytes: 1, mediaId: 'media-1', via: 'reply' })
})

test('a session without a workspace is refused before anything is sent', async () => {
  const { deps, sent } = fakeDeps()
  const definition = await toolWith(deps)

  await rejectsWith(call(definition, { cwd: undefined, path: 'photo.png' }), '这个会话没有工作区')
  assert.equal(sent.length, 0)
})

test('a session that is not bound to a group is refused, not silently dropped', async () => {
  const { deps, sent } = fakeDeps()
  const definition = await toolWith(deps)

  const unbound = {
    findBindingBySession: () => undefined,
    sendAttachment: deps.sendAttachment,
  }
  const unboundTool = await toolWith(unbound)
    await rejectsWith(call(unboundTool, { cwd: workspace(), path: 'photo.png' }), '这个会话没有绑定 IM 会话（企业微信或飞书）')
  assert.equal(sent.length, 0)
  // 空会话 id 同样是「没有绑定」，不是「发给所有人」。
  await rejectsWith(
    definition.execute(
      { path: 'photo.png' },
      { agent: { session: { header: { cwd: workspace() } } }, signal: new AbortController().signal },
    ),
      '这个会话没有绑定 IM 会话（企业微信或飞书）',
  )
})

test('an escaping path never reaches sendAttachment (A3)', async () => {
  const root = workspace()
  const outside = tempDir('wecom-bridge-tool-outside-')
  fs.writeFileSync(path.join(outside, 'id_rsa'), 'PRIVATE')
  const { deps, sent } = fakeDeps()
  const definition = await toolWith(deps)

  await rejectsWith(
    call(definition, { cwd: root, path: path.join('..', path.basename(outside), 'id_rsa') }),
    '文件不在会话工作区内',
  )
  assert.equal(sent.length, 0, '越界文件一个字节都不该上传（A3）')
})

test('a file over 48 MiB never reaches sendAttachment, let alone readFile (A5)', async (t) => {
  const root = workspace()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  sparseFile(path.join(root, 'big.iso'), MAX_OUTBOUND_BYTES + 1)
  const { deps, sent } = fakeDeps()
  const definition = await toolWith(deps)

  // 这里能观察到的就是「没发」：`resolveWorkspaceFile` 在 stat 就把大文件拒了，
  // `sendAttachment`（唯一会 readFile 的地方）根本没被调用（A5）。
  await rejectsWith(call(definition, { cwd: root, path: 'big.iso' }), '文件超过 48 MiB')
  assert.equal(sent.length, 0)
})

test('an empty path and an already-cancelled call are both refused', async () => {
  const { deps, sent } = fakeDeps()
  const definition = await toolWith(deps)
  const root = workspace()

  await rejectsWith(call(definition, { cwd: root, path: '   ' }), '没有指定要发送的文件路径')
  await rejectsWith(call(definition, { cwd: root, path: 'photo.png', aborted: true }), '这一轮已经取消了')
  assert.equal(sent.length, 0)
})

test('a host without a tool registry simply does not register', async () => {
  assert.equal(await registerTools({}, fakeDeps().deps), false)
  assert.equal(await registerTools({ tools: {} }, fakeDeps().deps), false)
})
