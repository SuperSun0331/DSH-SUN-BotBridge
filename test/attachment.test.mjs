/**
 * 附件落盘是唯一一个「外部字符串直接变成文件路径」的地方，所以它的测试重点
 * 不是 happy path，而是**越界**：`../`、绝对路径、Windows 盘符、超长中文名、
 * 超大文件、下载抛异常、外指软链。这些都必须变成「一句理由」，而不是一个写歪
 * 的文件 —— 更重要的，一个**写进用户工作区**的歪文件。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  ATTACHMENTS_DIR_NAME,
  MAX_ATTACHMENT_BYTES,
  createAttachmentStore,
  guessExtension,
  sanitizeFilename,
  sanitizeSegment,
  workspaceAttachmentsDir,
} from '../lib/host/attachment.js'

/** 一个真实的 PNG 头，让「猜扩展名」有东西可猜。 */
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')

const posix = { skip: process.platform === 'win32' }

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wecom-bridge-attach-'))
}

/** 一个会话工作区（真实存在的临时目录）。 */
function workspace() {
  return tempDir()
}

/** A store with one canned download answer. */
function storeWith(download) {
  return createAttachmentStore({ download, log: { info() {}, warn() {} } })
}

/** 附件目录，也就是断言里的「工作区之内」。 */
function dirOf(root) {
  return path.join(path.resolve(root), ATTACHMENTS_DIR_NAME)
}

test('a filename can lose its path but never its meaning', () => {
  assert.equal(sanitizeFilename('报告.pdf'), '报告.pdf')
  assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd')
  assert.equal(sanitizeFilename('C:\\Windows\\evil.txt'), 'evil.txt')
  assert.equal(sanitizeFilename('/absolute/path/photo.jpg'), 'photo.jpg')
  // `..` 在文件名里没有任何正当用途。
  assert.equal(sanitizeFilename('..'), '_')
  // NUL 会在 POSIX 上截断路径，控制字符一律不留。
  assert.equal(sanitizeFilename('a\u0000b.txt'), 'ab.txt')
  // Windows 保留标点不能带出去。
  assert.equal(sanitizeFilename('a:b*c?.log'), 'a_b_c_.log')
  // 没有名字就退回一个可读的默认名。
  assert.equal(sanitizeFilename('', { kind: 'image', index: 2, ext: '.png' }), 'image-3.png')
})

test('a very long name is clamped by bytes without cutting a character', () => {
  const ascii = sanitizeFilename(`${'a'.repeat(500)}.png`)
  assert.ok(Buffer.byteLength(ascii, 'utf8') <= 180)
  assert.ok(ascii.endsWith('.png'))

  const chinese = sanitizeFilename(`${'汉'.repeat(100)}.pdf`)
  assert.ok(Buffer.byteLength(chinese, 'utf8') <= 180)
  assert.ok(chinese.endsWith('.pdf'))
  assert.equal(chinese.includes('\uFFFD'), false)

  // 扩展名自己就想吃掉整个预算时也得截：否则 stem 放不下一字节，总长反而超 180
  //（落盘结果是 ENAMETOOLONG，虽安全但不变式破了）。
  const wildExt = sanitizeFilename(`a.${'b'.repeat(300)}`)
  assert.ok(Buffer.byteLength(wildExt, 'utf8') <= 180)
})

test('the msgid is a path segment too, so it gets the same treatment', () => {
  assert.equal(sanitizeSegment('MSG-1'), 'MSG-1')
  assert.equal(sanitizeSegment('../../etc'), 'etc')
  assert.equal(sanitizeSegment('..', 'msg'), 'msg')
  assert.equal(sanitizeSegment('', 'msg'), 'msg')
  assert.equal(sanitizeSegment('a/b\\c'), 'a_b_c')
  assert.ok(sanitizeSegment('x'.repeat(200)).length <= 64)
})

test('guessExtension reads the magic bytes and admits when it cannot', () => {
  assert.equal(guessExtension(PNG), '.png')
  assert.equal(guessExtension(Buffer.from('ffd8ffe000104a464946', 'hex')), '.jpg')
  assert.equal(guessExtension(Buffer.from('%PDF-1.7')), '.pdf')
  assert.equal(guessExtension(Buffer.from('PK\u0003\u0004')), '.zip')
  assert.equal(guessExtension(Buffer.from('plain text')), '')
  assert.equal(guessExtension(null), '')
})

test('the attachment directory hangs off the workspace, and only off an absolute one', () => {
  const root = workspace()
  assert.equal(workspaceAttachmentsDir(root), path.join(path.resolve(root), ATTACHMENTS_DIR_NAME))
  // 相对路径不是工作区：宁可判「没有工作区」，也不相对着 process.cwd() 乱写。
  assert.equal(workspaceAttachmentsDir('relative/dir'), '')
  assert.equal(workspaceAttachmentsDir(''), '')
  assert.equal(workspaceAttachmentsDir(undefined), '')
  assert.equal(workspaceAttachmentsDir(42), '')
})

test('a hostile filename still lands inside the workspace attachment directory', async () => {
  const root = workspace()
  const store = storeWith(async () => ({ buffer: PNG, filename: '../../../etc/passwd' }))

  const result = await store.save({
    bindingId: 'b1',
    msgid: '../../weird-msgid',
    workspace: root,
    attachment: { kind: 'file', url: 'https://example.invalid/f' },
    index: 0,
  })

  assert.equal(result.ok, true)
  assert.equal(path.dirname(result.path), dirOf(root))
  assert.equal(path.basename(result.path), 'passwd')
  assert.equal(fs.readFileSync(result.path).equals(PNG), true)
  // 相对路径是给 agent 看的那一份，也必须落在 attachments/ 里。
  assert.equal(result.rel, path.join(ATTACHMENTS_DIR_NAME, 'passwd'))
})

test('a file is written into <workspace>/attachments with its own bytes', async () => {
  const root = workspace()
  const store = storeWith(async () => ({ buffer: PNG, filename: 'photo.png' }))

  const result = await store.save({ bindingId: 'b1', msgid: 'MSG-9', workspace: root, attachment: { kind: 'image', url: 'u' }, index: 0 })
  assert.equal(result.ok, true)
  assert.equal(result.bytes, PNG.length)
  assert.equal(path.dirname(result.path), dirOf(root))
  assert.deepEqual(fs.readdirSync(dirOf(root)), ['photo.png'])
  // 工作区根上不多出任何东西：桥只碰自己的那一层。
  assert.deepEqual(fs.readdirSync(root), [ATTACHMENTS_DIR_NAME])
})

test('a nameless download gets a name from its content', async () => {
  const store = storeWith(async () => ({ buffer: PNG }))
  const result = await store.save({ bindingId: 'b1', msgid: 'MSG-N', workspace: workspace(), attachment: { kind: 'image', url: 'u' }, index: 0 })
  assert.equal(result.ok, true)
  assert.equal(result.filename, 'image-1.png')
})

test('the same msgid and index is written once, however often WeCom redelivers', async () => {
  const store = storeWith(async () => ({ buffer: PNG, filename: 'photo.png' }))
  const root = workspace()
  const first = await store.save({ bindingId: 'b1', msgid: 'MSG-R', workspace: root, attachment: { kind: 'image', url: 'u' }, index: 0 })
  const second = await store.save({ bindingId: 'b1', msgid: 'MSG-R', workspace: root, attachment: { kind: 'image', url: 'u' }, index: 0 })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(first.path, second.path)
  assert.deepEqual(fs.readdirSync(dirOf(root)), ['photo.png'])
})

test('two different messages with the same filename do not overwrite each other', async () => {
  const store = storeWith(async () => ({ buffer: PNG, filename: 'photo.png' }))
  const root = workspace()
  const first = await store.save({ bindingId: 'b1', msgid: 'MSG-1', workspace: root, attachment: { kind: 'image', url: 'u' }, index: 0 })
  const second = await store.save({ bindingId: 'b1', msgid: 'MSG-2', workspace: root, attachment: { kind: 'image', url: 'u' }, index: 0 })

  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(path.basename(first.path), 'photo.png')
  assert.equal(path.basename(second.path), 'photo-2.png')
  assert.deepEqual(fs.readdirSync(dirOf(root)).sort(), ['photo-2.png', 'photo.png'])
})

test('a file over 200MB is refused instead of written', async () => {
  assert.equal(MAX_ATTACHMENT_BYTES, 200 * 1024 * 1024)
  const root = workspace()
  const store = storeWith(async () => ({ buffer: Buffer.allocUnsafe(MAX_ATTACHMENT_BYTES + 1), filename: 'big.bin' }))

  const result = await store.save({ bindingId: 'b1', msgid: 'MSG-BIG', workspace: root, attachment: { kind: 'file', url: 'u' }, index: 0 })
  assert.equal(result.ok, false)
  assert.match(result.reason, /200MB/)
  assert.equal(fs.existsSync(dirOf(root)), false, '超限不落盘，连目录都不建')
})

test('a session without a workspace refuses the file instead of storing it somewhere else', async () => {
  const store = storeWith(async () => ({ buffer: PNG, filename: 'photo.png' }))

  for (const workspace of ['', '   ', 'relative/dir', undefined]) {
    const result = await store.save({ bindingId: 'b1', msgid: 'MSG-W', workspace, attachment: { kind: 'file', url: 'u' }, index: 0 })
    assert.equal(result.ok, false)
    assert.match(result.reason, /没有工作区/)
  }
})

test('a failed download is a reason, never an exception', async () => {
  const failing = storeWith(async () => {
    throw new Error('socket hang up')
  })
  const result = await failing.save({ bindingId: 'b1', msgid: 'MSG-E', workspace: workspace(), attachment: { kind: 'file', url: 'u' }, index: 0 })
  assert.equal(result.ok, false)
  assert.match(result.reason, /socket hang up/)

  const empty = storeWith(async () => ({ buffer: Buffer.alloc(0) }))
  assert.equal((await empty.save({ bindingId: 'b1', msgid: 'MSG-Z', workspace: workspace(), attachment: { url: 'u' }, index: 0 })).ok, false)

  const noUrl = storeWith(async () => ({ buffer: PNG }))
  assert.equal((await noUrl.save({ bindingId: 'b1', msgid: 'MSG-U', workspace: workspace(), attachment: {}, index: 0 })).ok, false)

  const unwritable = createAttachmentStore({ download: 'nope' })
  assert.equal((await unwritable.save({ bindingId: 'b1', msgid: 'MSG-D', workspace: workspace(), attachment: { url: 'u' }, index: 0 })).ok, false)
})

test('an attachments symlink pointing outside the workspace is refused', posix, async () => {
  const root = workspace()
  const outside = tempDir()
  fs.symlinkSync(outside, path.join(root, ATTACHMENTS_DIR_NAME), 'dir')

  const store = storeWith(async () => ({ buffer: PNG, filename: 'leak.png' }))
  const result = await store.save({ bindingId: 'b1', msgid: 'MSG-L', workspace: root, attachment: { kind: 'file', url: 'u' }, index: 0 })

  assert.equal(result.ok, false)
  assert.match(result.reason, /工作区之外/)
  assert.deepEqual(fs.readdirSync(outside), [], '一个字节都不该顺着链接写出去')
})

test('a created directory is 0700 and the file 0600 where the platform has modes', posix, async () => {
  const root = workspace()
  const store = storeWith(async () => ({ buffer: PNG, filename: 'photo.png' }))
  const result = await store.save({ bindingId: 'b1', msgid: 'MSG-P', workspace: root, attachment: { kind: 'image', url: 'u' }, index: 0 })
  assert.equal(result.ok, true)
  assert.equal(fs.statSync(path.dirname(result.path)).mode & 0o777, 0o700)
  assert.equal(fs.statSync(result.path).mode & 0o777, 0o600)
})

test('an attachments directory the user already made keeps its own mode', posix, async () => {
  const root = workspace()
  const dir = dirOf(root)
  fs.mkdirSync(dir, { recursive: true })
  fs.chmodSync(dir, 0o755)

  const store = storeWith(async () => ({ buffer: PNG, filename: 'photo.png' }))
  const result = await store.save({ bindingId: 'b1', msgid: 'MSG-M', workspace: root, attachment: { kind: 'image', url: 'u' }, index: 0 })

  assert.equal(result.ok, true)
  assert.equal(fs.statSync(dir).mode & 0o777, 0o755, '工作区是用户的，桥不改它的权限')
})
