/**
 * 平台适配层：契约、企微搬迁、飞书归一化与发送。
 *
 * 这一层是「bridge 与平台解耦」的全部实现，所以每一格都钉在**真实形状**上：
 *
 * - 飞书的样本事件体是照官方事件文档写的（`schema: 2.0` + `header` + `event`），
 *   字段路径与 design §2 核实过的完全一致，`content` 是**JSON 字符串**；
 * - 假 SDK 只假**传输**（WSClient / 客户端），适配器的逻辑一行都不假；
 * - 异常路径（钩子抛异常、连不上、飞书返回非 0、文件请求）都要有断言：这一层
 *   最大的风险不是「不工作」，而是「安静地不工作」。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
  import os from 'node:os'
  import path from 'node:path'
  import { Readable } from 'node:stream'
  import test from 'node:test'
import { inspect } from 'node:util'

import {
  DEFAULT_PLATFORM,
  PLATFORMS,
  accountKeyOf,
  createConnection,
  credentialsFor,
  isKnownPlatform,
  missingCredentialsText,
  normalizePlatform,
  platformLabel,
} from '../lib/host/platform/index.js'
import { createWecomConnection } from '../lib/host/platform/wecom.js'
  import {
    FEISHU_DOWNLOAD_MAX_BYTES,
    FEISHU_FILE_MAX_BYTES,
    FEISHU_IMAGE_MAX_BYTES,
    FEISHU_RANGE_CHUNK_BYTES,
    FEISHU_REPLY_MAX_BYTES,
    createFeishuConnection,
  } from '../lib/host/platform/feishu.js'
import { createAdapterControls } from '../lib/host/platform/shared.js'
  import {
    makeFeishuResourceRef,
    normalizeFeishuInbound,
    parseFeishuResourceRef,
    parseTextContent,
  stripMentions,
} from '../lib/host/platform/feishu-normalize.js'
  import { createBridgeState } from '../lib/host/state.js'
  import { createRouter } from '../lib/host/router.js'
  import { createAttachmentStore } from '../lib/host/attachment.js'
// 与 router 测试共用同一份假 WSClient（唯一的一份 SDK 传输契约）。
import { fakeWecomClient } from './helpers/fake-wecom-client.mjs'

const flush = () => new Promise(resolve => setTimeout(resolve, 0))
/**
 * 同一个「让出事件循环」，但**不过 `setTimeout`**。
 *
 * `t.mock.timers` 一旦接管了 setTimeout，`flush()` 就再也不会返回——凡是把时钟
 * 拿在手里的用例（硬超时那两条）都用这个。
 */
const flushNow = () => new Promise(resolve => setImmediate(resolve))

const SESSION = '11111111-2222-4333-8444-555555555555'
const BOT = 'aib-feishu-test'
/**
 * 合法的飞书自建应用 ID 形状：`cli_` + 16 位十六进制（SDK 的 `WSClient.start()` 与
 * 适配器的自检都用这个判据）。
 */
const APP_ID = 'cli_a1b2c3d4e5f60718'
const APP_SECRET = 'feishu-secret-value'
const CHAT_ID = 'oc_9f8e7d6c5b4a'
const OPEN_ID = 'ou_zhangsan_0001'
/** 机器人自己的 open_id —— `bot/v3/info` 的 `bot.open_id`，@ 判据全靠它。 */
const BOT_OPEN_ID = 'ou_bot_0001'

const quietLog = { info () {}, warn () {} }

// ── 假 SDK：只假传输，适配器的逻辑是真的 ──────────────────────────

/**
 * 一个假的飞书 SDK 命名空间。只实现适配器用到的出口，其余照真实形状：
 * `Client.im.message.create`、`Client.request`（取机器人自己的 open_id）、
 * `EventDispatcher.register`、`WSClient.start/close/getConnectionStatus`。
 *
 * `emit(event)` 把一个事件推给**适配器注册进去的那个 handler**，等于 SDK 收到
 * 长连接推送时做的事。
 */
function fakeFeishuSdk() {
  /** @type {Map<string, Function>} */
  const handlers = new Map()
  const state = {
    created: [],
    starts: [],
    closes: 0,
    clientOptions: null,
    wsOptions: null,
    /** 让测试能把 `create` 改成失败。 */
    failWith: null,
    /** 让测试能改 `getConnectionStatus()` 的答复。 */
    connectionState: 'idle',
    /** `bot/v3/info` 的调用记录（url 列表）。 */
    requests: [],
    /** `bot.open_id`；设为 `null` 让接口「成功但没给 open_id」。 */
    botOpenId: BOT_OPEN_ID,
    /** 让 `bot/v3/info` 抛错（权限没开 / 网络不通）。 */
    botInfoError: null,
    /**
     * 让 `bot/v3/info` **永不结算**：真 SDK 的换 token 那一段没有超时（axios 的
     * `create()` 没有默认值），所以「挂住」是它唯一能表达那种故障的形状。
     */
    botInfoHangs: false,
    /** 让 `im.message.create` 永不结算：同一条链路，同一个洞。 */
    createHangs: false,
    /** 飞书图片 / 文件上传的调用记录（`im.image.create` / `im.file.create`）。 */
    imageUploads: [],
    fileUploads: [],
    /** 消息资源下载的调用记录（`im.messageResource.get`）。 */
    resources: [],
    /** 同上，但连第二个参数（options.headers 的 Range）也留下。 */
    resourceRequests: [],
    /** 可选：完全接管 messageResource.get 的响应（Range 测试用）。 */
    resourceHandler: null,
    /** 让上传抛错。 */
    uploadFailWith: null,
    /** 让上传像真 SDK 业务失败那样返回 null。 */
    uploadEmpty: false,
    /** 让消息资源下载抛错。 */
    resourceFailWith: null,
    /** 消息资源下载返回的分片；null 用默认的一小段字节。 */
    resourceChunks: null,
    /** 可选：返回 AsyncIterable 以模拟流式下载（用于验证超限提前中止）。 */
    resourceStream: null,
    /** 最近一次交给适配器的下载流。 */
    lastStream: null,
    /**
     * 把一条事件推给**适配器注册进去的那个 handler**，形状与真实 SDK 一致。
     *
     * `EventDispatcher` 在调用 handler 之前会跑 `RequestHandle.parse()`，它把
     * `{ schema, header, event }` **摊平**成 `{ ...header, ...event }`（源码核实：
     * `lib/index.js` 的 `parse`）。这里照做，于是适配器看到的东西与线上一样。
     */
    emit(envelope, eventType = 'im.message.receive_v1') {
      const handler = handlers.get(eventType)
      assert.ok(handler, `adapter did not register ${eventType}`)
      const { header, event, ...rest } = envelope ?? {}
      handler({ ...rest, ...(header ?? {}), ...(event ?? {}) })
    },
    /**
     * 把一条**没摊平**的信封原样推给 handler：用来验证适配器那一层兜底
     * （webhook 的 `invoke`，或哪天 SDK 不再摊平）。
     */
    raw(payload, eventType = 'im.message.receive_v1') {
      const handler = handlers.get(eventType)
      assert.ok(handler, `adapter did not register ${eventType}`)
      handler(payload)
    },
  }

  class FakeClient {
    constructor(options) {
      state.clientOptions = options
      this.im = {
        message: {
          create: async (args) => {
            if (state.createHangs) return new Promise(() => {})
            if (state.failWith !== null) throw state.failWith
            state.created.push(args)
            return { code: 0, msg: 'success', data: { message_id: `om_out_${state.created.length}` } }
          },
        },
        image: {
          create: async (args) => {
            state.imageUploads.push(args)
            if (state.uploadFailWith !== null) throw state.uploadFailWith
            if (state.uploadEmpty) return null
            return { image_key: `img_out_${state.imageUploads.length}` }
          },
        },
        file: {
          create: async (args) => {
            state.fileUploads.push(args)
            if (state.uploadFailWith !== null) throw state.uploadFailWith
            if (state.uploadEmpty) return null
            return { file_key: `file_out_${state.fileUploads.length}` }
          },
        },
        messageResource: {
          get: async (args, options) => {
            state.resources.push(args)
            state.resourceRequests.push({ args, options })
            if (state.resourceFailWith !== null) throw state.resourceFailWith
            if (typeof state.resourceHandler === 'function') return state.resourceHandler(args, options)
            const source = state.resourceStream === null
              ? (state.resourceChunks ?? [Buffer.from('feishu-resource-bytes')])
              : state.resourceStream()
            const stream = Readable.from(source)
            state.lastStream = stream
            return {
              getReadableStream: () => stream,
            }
          },
        },
      }
      /**
       * 照真实 `Client.request` 的约定：url 是 `/open-apis/...` 这种相对路径，返回
       * **响应体本身**（axios 那层已经被 SDK 拆掉了）。`bot/v3/info` 的返回体长这样：
       * `{ code, msg, bot: { activate_status, app_name, avatar_url, ip_white_list,
       *    open_id } }` —— 注意 `bot` 在顶层，不在 `data` 里。
       */
      this.request = async (payload) => {
        state.requests.push(payload)
        if (state.botInfoHangs) return new Promise(() => {})
        if (state.botInfoError !== null) throw state.botInfoError
        return {
          code: 0,
          msg: 'ok',
          bot: state.botOpenId === null
            ? { activate_status: 2, app_name: '值班机器人' }
            : { activate_status: 2, app_name: '值班机器人', avatar_url: '', ip_white_list: [], open_id: state.botOpenId },
        }
      }
    }
  }

  class FakeEventDispatcher {
    constructor(options) { state.dispatcherOptions = options }
    register(map) {
      for (const [key, fn] of Object.entries(map)) handlers.set(key, fn)
      return this
    }
  }

  class FakeWSClient {
    constructor(options) {
      state.wsOptions = options
      state.socket = this
    }
    async start({ eventDispatcher }) {
      state.starts.push(eventDispatcher)
      state.connectionState = 'connected'
      // 真实 SDK 在握手成功后回调 onReady：适配器的状态就该从这一刻变成 online。
      state.wsOptions?.onReady?.({})
    }
    close(args = {}) {
      state.closes += 1
      state.closeArgs = args
      state.connectionState = 'idle'
    }
    getConnectionStatus() {
      return { state: state.connectionState, reconnectAttempts: 0 }
    }
  }

  return {
    state,
    sdk: {
      Client: FakeClient,
      EventDispatcher: FakeEventDispatcher,
      WSClient: FakeWSClient,
      AppType: { SelfBuild: 0, ISV: 1 },
      LoggerLevel: { fatal: 0, error: 1, warn: 2, info: 3, debug: 4, trace: 5 },
    },
  }
}

// ── 真实事件体样本（照官方事件文档的字段路径写） ────────────────────

/**
 * 一条**群**里 @ 了机器人的文本消息。
 *
 * 这是照飞书 `im.message.receive_v1` 的事件体写的：外层 `{ schema, header, event }`，
 * `content` 是 JSON **字符串**，正文里的 @ 是 `@_user_1` 占位符，被 @ 的人的名字在
 * `mentions[0].name` 里。
 */
function groupMentionEvent(overrides = {}) {
  const event = {
    sender: {
      sender_id: { open_id: OPEN_ID, user_id: 'on_zhangsan', union_id: 'on_union_zhangsan' },
      sender_type: 'user',
      tenant_key: '736588c9260f175d',
    },
    message: {
      message_id: 'om_dc13264520392913993dd051dabc1234',
      root_id: 'om_root_0001',
      parent_id: 'om_root_0001',
      create_time: '1734567890123',
      chat_id: CHAT_ID,
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: '@_user_1 磁盘满了怎么办' }),
      mentions: [{
        key: '@_user_1',
        id: { open_id: 'ou_bot_0001', union_id: 'on_bot_0001', user_id: 'on_bot_0001' },
        name: '值班机器人',
        tenant_key: '736588c9260f175d',
      }],
    },
    ...overrides.event,
  }
  return {
    schema: '2.0',
    header: {
      event_id: 'b57f3f0a1f0e4a0ba1c0d2e3f4a5b6c7',
      event_type: 'im.message.receive_v1',
      create_time: '1734567890123',
      token: 'verification-token-not-used-by-ws',
      app_id: APP_ID,
      tenant_key: '736588c9260f175d',
    },
    event,
  }
}

/** 一条**私聊**消息：p2p 没有 mentions，也没有任何 @ 占位符。 */
function p2pEvent(text = '你好，在吗') {
  const base = groupMentionEvent()
  return {
    ...base,
    event: {
      ...base.event,
      message: {
        message_id: 'om_p2p_0001',
        create_time: '1734567890124',
        chat_id: 'oc_p2p_sun_0001',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text }),
      },
    },
  }
}

/** 群里的图片：`message_type` 不是 text，`content` 是图片 key。 */
function groupImageEvent() {
  const base = groupMentionEvent()
  return {
    ...base,
    event: {
      ...base.event,
      message: {
        message_id: 'om_image_0001',
        chat_id: CHAT_ID,
        chat_type: 'group',
        message_type: 'image',
        content: JSON.stringify({ image_key: 'img_v3_02f0' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_0001' }, name: '值班机器人' }],
      },
    },
  }
}

/** 群里 @ 了机器人的文件消息（`message_type: 'file'`）；sha 形状照官方事件文档。 */
function groupFileEvent(overrides = {}) {
  const base = groupMentionEvent()
  return {
    ...base,
    event: {
      ...base.event,
      message: {
        message_id: 'om_file_0001',
        chat_id: CHAT_ID,
        chat_type: 'group',
        message_type: 'file',
        content: JSON.stringify({ file_key: 'file_v3_02f0', file_name: '报告.pdf' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_0001' }, name: '值班机器人' }],
        ...overrides,
      },
    },
  }
}

/** 群里的视频：飞书 `message_type: 'media'`，`file_key` 是视频本体，`image_key` 只是封面。 */
function groupVideoEvent(overrides = {}) {
  const base = groupMentionEvent()
  return {
    ...base,
    event: {
      ...base.event,
      message: {
        message_id: 'om_video_0001',
        chat_id: CHAT_ID,
        chat_type: 'group',
        message_type: 'media',
        content: JSON.stringify({
          file_key: 'file_v3_video_02f0',
          image_key: 'img_v3_cover_02f0',
          file_name: '演示视频.mp4',
          duration: 2000,
        }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_0001' }, name: '值班机器人' }],
        ...overrides,
      },
    },
  }
}

/** 群里的闲聊：没有 @ 任何人。 */
function groupChitChatEvent() {
  const base = groupMentionEvent()
  return {
    ...base,
    event: {
      ...base.event,
      message: {
        message_id: 'om_chitchat_0001',
        chat_id: CHAT_ID,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '今天天气不错' }),
      },
    },
  }
}

/**
 * 群里 @ 了**别人**（不是机器人）：`mentions` 非空，但那一条不是机器人。
 *
 * 这是复审 2026-12-14 的 A 号复现：旧判据（`mentions.length > 0`）会把它当成
 * 「@ 了机器人」，于是进会话、回群、还把「李四」学成机器人的名字。
 */
function groupMentionSomeoneElseEvent() {
  const base = groupMentionEvent()
  return {
    ...base,
    event: {
      ...base.event,
      message: {
        ...base.event.message,
        message_id: 'om_mention_other_0001',
        content: JSON.stringify({ text: '@_user_1 你看下这台机器' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_lisi_0002' }, name: '李四' }],
      },
    },
  }
}

/**
 * 群里 @ 了同事**和**机器人，且同事排在前面。
 *
 * 这是 B 号复现：机器人确实被 @ 了（所以要进会话），但旧代码取 `mentions[0].name`
 * 学到的却是「李四」。
 */
function groupMultiMentionEvent() {
  const base = groupMentionEvent()
  return {
    ...base,
    event: {
      ...base.event,
      message: {
        ...base.event.message,
        message_id: 'om_multi_mention_0001',
        content: JSON.stringify({ text: '@_user_1 @_user_2 帮我看下这台机' }),
        mentions: [
          { key: '@_user_1', id: { open_id: 'ou_lisi_0002' }, name: '李四' },
          { key: '@_user_2', id: { open_id: BOT_OPEN_ID }, name: '值班机器人' },
        ],
      },
    },
  }
}

test('the official event fixture carries a millisecond create_time, not a placeholder', () => {
  const stamp = groupMentionEvent().event.message.create_time
  assert.match(String(stamp), /^\d{13}$/, `事件样本的 create_time 要是 13 位毫秒值: ${stamp}`)
})

// ── 契约：注册表 + 工厂（design §7 第 1 行） ─────────────────────

  test('the platform vocabulary has one default and three members', () => {
    assert.deepEqual([...PLATFORMS], ['wecom', 'feishu', 'mail'])
  assert.equal(DEFAULT_PLATFORM, 'wecom')
  // 缺省、空串、大小写、空白都是同一个平台：手打的东西不该变成一行红字。
  assert.equal(normalizePlatform(undefined), 'wecom')
  assert.equal(normalizePlatform(''), 'wecom')
  assert.equal(normalizePlatform('  FeiShu '), 'feishu')
    assert.equal(isKnownPlatform('feishu'), true)
    assert.equal(isKnownPlatform('mail'), true)
  assert.equal(isKnownPlatform('telegram'), false)
    assert.equal(platformLabel('wecom'), '企业微信')
    assert.equal(platformLabel('feishu'), '飞书')
    assert.equal(platformLabel('mail'), '邮件')
  // 未知平台原样返回：面板要能显示人到底填了什么，不能换成「未知」。
  assert.equal(platformLabel('telegram'), 'telegram')
})

test('credentials are sliced per platform, and "missing" speaks Chinese only', () => {
  assert.deepEqual(credentialsFor('wecom', { botId: ' b ', secret: ' s ', appId: 'x' }), { botId: 'b', secret: 's' })
  assert.deepEqual(
    credentialsFor('feishu', { botId: 'b', secret: 's', appId: ' a ', appSecret: ' k ' }),
    { appId: 'a', appSecret: 'k' },
  )
  assert.equal(missingCredentialsText('wecom', {}), '缺少 机器人 ID 或 机器人密钥')
  assert.equal(missingCredentialsText('feishu', { appId: 'a' }), '缺少 应用密钥')
  assert.equal(missingCredentialsText('feishu', { appId: 'a', appSecret: 'k' }), '')
  // 这句会进 `/state` 的那一行红字：不许出现 secret / appSecret 字样（AC-7）。
  for (const text of [
    missingCredentialsText('wecom', {}),
    missingCredentialsText('feishu', {}),
  ]) {
    assert.equal(/secret/i.test(text), false, text)
  }
  // 账号唯一性按平台分开算。
  assert.equal(accountKeyOf({ platform: 'wecom', botId: 'x' }), 'wecom:x')
  assert.equal(accountKeyOf({ platform: 'feishu', appId: 'x' }), 'feishu:x')
})

test('createConnection gives every platform the same four methods, and refuses politely', () => {
  const { sdk } = fakeFeishuSdk()
  for (const [platform, credentials] of [
    ['wecom', { botId: BOT, secret: 's' }],
    ['feishu', { appId: APP_ID, appSecret: APP_SECRET }],
  ]) {
    const connection = createConnection({
      platform,
      credentials,
      log: quietLog,
      sdk: platform === 'feishu' ? sdk : { WSClient: function () { return fakeWecomClient() } },
    })
    assert.equal(connection.platform, platform)
    for (const method of ['start', 'stop', 'getStatus', 'send']) {
      assert.equal(typeof connection[method], 'function', `${platform}.${method}`)
    }
    assert.equal(connection.getStatus(), 'offline')
    connection.stop()
  }

  // 未知平台：一句话说清支持哪两个，而不是「参数不合法」。
  assert.throws(
    () => createConnection({ platform: 'telegram', credentials: {} }),
    /不认识的平台「telegram」：只支持 企业微信\(wecom\) \/ 飞书\(feishu\)/,
  )
  // 缺凭据：缺哪个说哪个，并告诉人去哪儿拿。
  assert.throws(
    () => createConnection({ platform: 'feishu', credentials: { appId: APP_ID } }),
    /飞书的绑定缺少 应用密钥，连不上：在飞书开放平台/,
  )
  assert.throws(
    () => createConnection({ platform: 'wecom', credentials: { botId: BOT } }),
    /企业微信的绑定缺少 机器人密钥/,
  )
  // 平台缺省 = 企业微信（老配置没有任何 platform 字段）。
  assert.throws(
    () => createConnection({ credentials: { botId: BOT } }),
    /企业微信的绑定缺少 机器人密钥/,
  )
})

test('a domain in credentials is not a supported override on the Feishu adapter', async () => {
  const { sdk, state } = fakeFeishuSdk()
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET, domain: 'https://open.larksuite.com' },
    log: quietLog,
    sdk,
  })
  await connection.start()
  assert.equal(state.clientOptions?.domain, undefined, 'v1 固定飞书中国站：domain 不再从凭据透传给 SDK')
  assert.equal(state.wsOptions?.domain, undefined)
  connection.stop()
})

test('the shared adapter controls own status dedup and error normalization for both platforms', () => {
  const statuses = []
  const errors = []
  const warnings = []
  const controls = createAdapterControls({
    log: { info() {}, warn: message => warnings.push(message) },
    prefix: 'p: ',
    hooks: {
      onStatus: status => statuses.push(status),
      onError: error => errors.push(error),
    },
  })
  assert.equal(controls.getStatus(), 'offline')
  controls.setStatus('connecting')
  controls.setStatus('connecting')
  controls.setStatus('online')
  assert.deepEqual(statuses, ['connecting', 'online'], '状态没变就不该重复回调')
  controls.setStatus('online')
  assert.deepEqual(statuses, ['connecting', 'online'])

  controls.reportError('plain string failure')
  assert.equal(errors.length, 1)
  assert.ok(errors[0] instanceof Error, '非 Error 也要规范成 Error')
  assert.equal(errors[0].message, 'plain string failure')

  // 钩子自己抛异常不能逃出适配器控制面（PRD R6）。
  const exploding = createAdapterControls({
    log: { info() {}, warn: message => warnings.push(message) },
    prefix: 'p: ',
    hooks: {
      onStatus: () => { throw new Error('hook exploded') },
      onError: () => { throw new Error('error hook exploded') },
    },
  })
  assert.doesNotThrow(() => exploding.setStatus('connecting'))
  assert.doesNotThrow(() => exploding.reportError(new Error('boom')))
  assert.ok(warnings.some(line => line.includes('onStatus(connecting) failed')))
  assert.ok(warnings.some(line => line.includes('onError failed')))
})

test('the handler tolerates both the flattened event and a full envelope', async () => {
  const { sdk, state } = fakeFeishuSdk()
  const seen = []
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    hooks: { onMessage: inbound => seen.push(inbound.msgid) },
    log: quietLog,
    sdk,
  })
  await connection.start()

  // 正常路径：SDK 摊平后的那一层（`{...header, ...event}`）。
  state.emit(groupMentionEvent())
  assert.deepEqual(seen, ['om_dc13264520392913993dd051dabc1234'])

  // 兜底路径：把**完整信封**原样塞给 handler（webhook 的 `invoke`、或换一个 SDK
  // 版本不再摊平）。少了这层兜底，那两种情形都会变成「一条消息都收不到」。
  state.raw(groupMentionEvent())
  assert.deepEqual(seen, ['om_dc13264520392913993dd051dabc1234', 'om_dc13264520392913993dd051dabc1234'])
  connection.stop()
})

test('a throwing hook never escapes the adapter', async () => {
  const { sdk, state } = fakeFeishuSdk()
  const connection = createConnection({
    platform: 'feishu',
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    // socket 回调里抛异常 = 宿主崩（PRD R6）：适配器必须自己吞掉。
    hooks: {
      onStatus: () => { throw new Error('hook exploded') },
      onMessage: () => { throw new Error('handler exploded') },
      onError: () => { throw new Error('error hook exploded') },
    },
    log: quietLog,
    sdk,
  })
  await connection.start()
  // 状态回调抛了，但 start() 照常完成、状态照常更新。
  assert.equal(connection.getStatus(), 'online')
  // 消息钩子抛了，适配器不往上抛（否则 SDK 的 EventEmitter 会把宿主带走）。
  state.emit(groupMentionEvent())
  state.connectionState = 'failed'
  state.wsOptions.onError(new Error('socket died'))
  assert.equal(connection.getStatus(), 'offline')
  connection.stop()
})

test('stop() is idempotent on both platforms', async () => {
  const client = fakeWecomClient()
  const wecom = createConnection({
    platform: 'wecom',
    credentials: { botId: BOT, secret: 's' },
    log: quietLog,
    sdk: { WSClient: function () { return client } },
  })
  wecom.start()
  wecom.stop()
  wecom.stop()
  assert.equal(client.disconnects, 1, '第二次 stop 不该再断一次')
  assert.equal(wecom.getStatus(), 'offline')
  // stop 之后再 start 不该复活（卸载是单向的）。
  wecom.start()
  assert.equal(client.connects, 1)

  const { sdk, state } = fakeFeishuSdk()
  const feishu = createConnection({
    platform: 'feishu',
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    log: quietLog,
    sdk,
  })
  await feishu.start()
  feishu.stop()
  feishu.stop()
  assert.equal(state.closes, 1)
  assert.deepEqual(state.closeArgs, { force: false })
  assert.equal(feishu.getStatus(), 'offline')
})

// ── 企微：搬迁后的行为（消息 → inbound → ctx；文本 → 被动回复流） ─────

test('a wecom frame becomes an inbound plus the private reply context', () => {
  const client = fakeWecomClient()
  const seen = []
  const connection = createWecomConnection({
    credentials: { botId: BOT, secret: 's' },
    hooks: { onMessage: (inbound, ctx) => seen.push({ inbound, ctx }) },
    log: quietLog,
    sdk: { WSClient: function () { return client } },
  })
  connection.start()

  const frame = {
    headers: { req_id: 'req-1' },
    body: {
      msgid: 'MSG-1',
      aibotid: BOT,
      chatid: 'CHAT-ALPHA',
      chattype: 'group',
      from: { userid: 'zhangsan' },
      msgtype: 'text',
      text: { content: '@值班机器人 磁盘满了' },
    },
  }
  client.emit('message', frame)

  assert.equal(seen.length, 1)
  const { inbound, ctx } = seen[0]
  assert.equal(inbound.msgid, 'MSG-1')
  assert.equal(inbound.chatId, 'CHAT-ALPHA')
  assert.equal(inbound.chatType, 'group')
  assert.equal(inbound.senderId, 'zhangsan')
  assert.equal(inbound.text, '@值班机器人 磁盘满了')
  // 企微只投被 @ 的消息：到达即 @，名字要由 router 从正文开头读。
  assert.equal(inbound.mentionsBot, true)
  assert.equal(inbound.nameCandidate, '')
  // 被动回复的上下文：原始帧 + 稳定的 streamId（同一个气泡）。
  assert.equal(ctx.frame, frame)
  assert.equal(ctx.streamId, 'str_MSG-1')
  assert.equal(ctx.chatId, 'CHAT-ALPHA')

  // 进不了路由的帧（没有 msgid / chatid）：不调 onMessage，但也不抛。
  client.emit('message', { body: { msgtype: 'text' } })
  assert.equal(seen.length, 1)
  connection.stop()
})

test('wecom send() still opens the passive stream on the first call', async () => {
  const client = fakeWecomClient()
  const connection = createWecomConnection({
    credentials: { botId: BOT, secret: 's' },
    log: quietLog,
    sdk: { WSClient: function () { return client } },
  })
  connection.start()
  const ctx = { frame: { headers: { req_id: 'r1' } }, streamId: 'str_MSG-1' }

  // 一轮的第一次 send：ACK 必须立刻发出、且不关流（占住被动回复窗口）。
  await connection.send('已收到，正在处理…', { ...ctx, finish: false })
  await connection.send('结论：磁盘满了。', { ...ctx, finish: true })

  assert.equal(client.replies.length, 2)
  assert.equal(client.replies[0].content, '已收到，正在处理…')
  assert.equal(client.replies[0].finish, false)
  assert.equal(client.replies[0].streamId, 'str_MSG-1')
  assert.equal(client.replies[1].content, '结论：磁盘满了。')
  assert.equal(client.replies[1].finish, true)
  assert.equal(client.replies[1].streamId, 'str_MSG-1')
  connection.stop()
})

test('wecom keeps the two platform-only escape hatches (n8n push, attachment download)', async () => {
  const client = fakeWecomClient()
  const connection = createWecomConnection({
    credentials: { botId: BOT, secret: 's' },
    log: quietLog,
    sdk: { WSClient: function () { return client } },
  })
  // 没连上时的错误是给人看的，不是 `undefined is not a function`。
  await assert.rejects(connection.sendMessage('CHAT-ALPHA', {}), /这个机器人当前没有连接/)
  await assert.rejects(connection.downloadFile('https://example.invalid/a'), /这个机器人当前没有连接/)
  connection.start()
  await connection.sendMessage('CHAT-ALPHA', { msgtype: 'markdown', markdown: { content: 'hi' } })
  assert.deepEqual(client.sent[0].chatId, 'CHAT-ALPHA')
  client.downloadFile = async () => ({ buffer: Buffer.from('x'), filename: 'a.png' })
  assert.deepEqual(await connection.downloadFile('https://example.invalid/a', 'k'), {
    buffer: Buffer.from('x'),
    filename: 'a.png',
  })
  connection.stop()
})

// ── 飞书归一化（design §7 第 2 行） ────────────────────────────
//
// 2026-12-14 复审把 @ 判据从「mentions 非空」改成「mentions 里有一条是我自己」。
// 下面这几条断言就是新语义：**被 @ 的是不是我**，而不是「有没有人被 @」。

/** 归一化时统一带上「我是谁」：线上由 `bot/v3/info` 提供。 */
const asBot = { botOpenId: BOT_OPEN_ID }

test('a real group @ sample normalizes into the shared inbound shape', () => {
  const inbound = normalizeFeishuInbound(groupMentionEvent().event, asBot)
  assert.equal(inbound.msgid, 'om_dc13264520392913993dd051dabc1234')
  assert.equal(inbound.chatId, CHAT_ID)
  assert.equal(inbound.senderId, OPEN_ID)
  assert.equal(inbound.chatType, 'group')
  // 占位符是传输层加的，模型看见 `@_user_1` 只会问「这是谁」。
  assert.equal(inbound.text, '磁盘满了怎么办')
  assert.equal(inbound.mentionsBot, true)
  assert.equal(inbound.nameCandidate, '值班机器人')
  assert.equal(inbound.botIdentityKnown, true)
  assert.equal(inbound.unsupported, false)
  assert.equal(inbound.msgtype, 'text')
  // 与企微同构：router 依赖的字段都在。
  assert.equal(inbound.quoteText, '')
  assert.deepEqual(inbound.attachments, [])
})

test('a p2p sample is always addressed to the bot and has no mention name', () => {
  const inbound = normalizeFeishuInbound(p2pEvent('帮我看下这台机器').event, asBot)
  assert.equal(inbound.chatType, 'single')
  assert.equal(inbound.chatId, 'oc_p2p_sun_0001')
  assert.equal(inbound.text, '帮我看下这台机器')
  // p2p 不受 @ 门禁约束（成员准入照旧由 router 决定）。
  assert.equal(inbound.mentionsBot, true)
  assert.equal(inbound.nameCandidate, '')
})

test('@ someone else is NOT a mention of the bot, and teaches no name (A)', () => {
  const other = normalizeFeishuInbound(groupMentionSomeoneElseEvent().event, asBot)
  // 判据 = mentions 里有没有 open_id 等于我自己那一条。李四不是机器人。
  assert.equal(other.mentionsBot, false)
  // 旧代码取 `mentions[0].name`，会把「李四」学成机器人的名字。
  assert.equal(other.nameCandidate, '')
  assert.equal(other.text, '你看下这台机器')
  assert.equal(other.botIdentityKnown, true)
})

test('@ 李四 @ 机器人: still mine, and the name is mine not his (B)', () => {
  const multi = normalizeFeishuInbound(groupMultiMentionEvent().event, asBot)
  assert.equal(multi.mentionsBot, true, '机器人被 @ 了，这条要进会话')
  // 名字只取**我自己那一条**：同事排在最前面也不影响。
  assert.equal(multi.nameCandidate, '值班机器人')
  assert.equal(multi.text, '帮我看下这台机')
})

test('a group message that mentions nobody is not ours', () => {
  const chitChat = normalizeFeishuInbound(groupChitChatEvent().event, asBot)
  assert.equal(chitChat.mentionsBot, false)
  assert.equal(chitChat.nameCandidate, '')
  assert.equal(chitChat.text, '今天天气不错')
})

test('without our own open_id nobody is "the bot" — no guessing fallback (C)', () => {
  // 还没有 open_id：不许退回「有人被 @ 就算我」。宁可漏答，也不能替同事作答。
  const unknown = normalizeFeishuInbound(groupMentionEvent().event, { botOpenId: '' })
  assert.equal(unknown.mentionsBot, false)
  assert.equal(unknown.nameCandidate, '')
  assert.equal(unknown.botIdentityKnown, false)
  // 连「@ 了别人」也不用区分了：没身份时全是 false。
  assert.equal(
    normalizeFeishuInbound(groupMentionSomeoneElseEvent().event, {}).mentionsBot,
    false,
  )
  // p2p 不受影响：它本来就不靠 @ 判定。
  const p2p = normalizeFeishuInbound(p2pEvent('在吗').event, { botOpenId: '' })
  assert.equal(p2p.mentionsBot, true)
  assert.equal(p2p.chatType, 'single')
})

test('the README teaches the same @ rule as the code: open_id match, never mentions[0] (P1-1)', () => {
  // README 那两段是这次修复的**说明书**：写反了会把人带回「mentions 非空就算 @ 我」
  // 与「群里只有被 @ 的才推」这两条已被推翻的说法。文案不进任何运行时路径，所以
  // 没有别的断言能兜住它——这里只钉住两件事实，不钉具体措辞。
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  assert.equal(
    readme.includes('mentions[0].name'),
    false,
    'README 不许再说「事件体里直接给了被 @ 的是谁（mentions[0].name）」：mentions[0] 常是同事',
  )
  assert.ok(readme.includes('bot.open_id'), 'README 要点出判据来自机器人自己的 bot.open_id')
  assert.ok(readme.includes('只处理 @ 到自己的'), 'README 要说明「收到全部时只处理 @ 到自己的」')
  assert.ok(
    readme.includes('获取群组中所有消息'),
    'README 的「群里只有被 @ 的才推」是条件句：授予「获取群组中所有消息」后会收到全部',
  )
})

  test('a feishu image sample becomes an attachment instead of unsupported', () => {
    const inbound = normalizeFeishuInbound(groupImageEvent().event, asBot)
    assert.equal(inbound.msgtype, 'image')
    assert.equal(inbound.text, '')
    assert.equal(inbound.unsupported, false)
    assert.equal(inbound.attachments.length, 1)
    assert.equal(inbound.attachments[0].kind, 'image')
    assert.deepEqual(parseFeishuResourceRef(inbound.attachments[0].url), {
      messageId: 'om_image_0001',
      fileKey: 'img_v3_02f0',
      kind: 'image',
    })
    // 仍然有 msgid / chatId / @ 结论：router 要能路由到正确的行与群。
    assert.equal(inbound.msgid, 'om_image_0001')
    assert.equal(inbound.chatId, CHAT_ID)
    assert.equal(inbound.mentionsBot, true)
  })

  test('a feishu file sample keeps the original file name and routes like an image', () => {
    const inbound = normalizeFeishuInbound(groupFileEvent().event, asBot)
    assert.equal(inbound.msgtype, 'file')
    assert.equal(inbound.text, '')
    assert.equal(inbound.unsupported, false)
    assert.equal(inbound.attachments.length, 1)
    assert.equal(inbound.attachments[0].kind, 'file')
    assert.equal(inbound.attachments[0].name, '报告.pdf')
    assert.deepEqual(parseFeishuResourceRef(inbound.attachments[0].url), {
      messageId: 'om_file_0001',
      fileKey: 'file_v3_02f0',
      kind: 'file',
    })
  })

  test('a feishu video (message_type media) becomes a video attachment downloaded by its file_key', () => {
    const inbound = normalizeFeishuInbound(groupVideoEvent().event, asBot)
    assert.equal(inbound.msgtype, 'media')
    assert.equal(inbound.text, '')
    assert.equal(inbound.unsupported, false)
    assert.equal(inbound.attachments.length, 1)
    assert.equal(inbound.attachments[0].kind, 'video')
    assert.equal(inbound.attachments[0].name, '演示视频.mp4')
    assert.deepEqual(parseFeishuResourceRef(inbound.attachments[0].url), {
      messageId: 'om_video_0001',
      fileKey: 'file_v3_video_02f0',
      kind: 'file',
    })
    assert.equal(inbound.msgid, 'om_video_0001')
    assert.equal(inbound.chatId, CHAT_ID)
    assert.equal(inbound.mentionsBot, true)
  })

  test('other non-text / malformed attachment samples stay routable but unsupported', () => {
    const broken = normalizeFeishuInbound({
      message: {
        message_id: 'om_broken_image',
        chat_id: CHAT_ID,
        chat_type: 'p2p',
        message_type: 'image',
        content: '{"image_key":',
      },
    }, asBot)
    assert.equal(broken.unsupported, true)
    assert.deepEqual(broken.attachments, [])
    // 没有图片/文件 key 的图片消息仍要能回一句明确的不支持，而不是静默丢。
    assert.equal(broken.msgid, 'om_broken_image')

    const post = normalizeFeishuInbound({
      message: {
        message_id: 'om_post_0001',
        chat_id: CHAT_ID,
        chat_type: 'p2p',
        message_type: 'post',
        content: JSON.stringify({ content: [] }),
      },
    }, asBot)
    assert.equal(post.unsupported, true)
    assert.deepEqual(post.attachments, [])

    const brokenVideo = normalizeFeishuInbound({
      message: {
        message_id: 'om_broken_video',
        chat_id: CHAT_ID,
        chat_type: 'p2p',
        message_type: 'media',
        content: JSON.stringify({ image_key: 'img_v3_only_cover' }),
      },
    }, asBot)
    assert.equal(brokenVideo.unsupported, true)
    assert.deepEqual(brokenVideo.attachments, [])

    assert.equal(parseFeishuResourceRef('https://example.invalid/x'), null)
    assert.equal(parseFeishuResourceRef('feishu-resource:bad'), null)
  })

test('the normalizer never throws on junk', () => {
  assert.equal(normalizeFeishuInbound(null), null)
  assert.equal(normalizeFeishuInbound({}), null)
  // 没有 chat_id 就没有回处，硬路由等于拿空地址发消息。
  assert.equal(normalizeFeishuInbound({ message: { message_id: 'om_1' } }), null)
  assert.equal(normalizeFeishuInbound({ message: { chat_id: 'oc_1' } }), null)
  assert.equal(
    normalizeFeishuInbound({ message: { message_id: 'om_1', chat_id: 'oc_1', chat_type: 'p2p' } })?.chatType,
    'single',
  )
  // 未知 chat_type 按群处理：宁可多一道 @ 门禁，也不要让陌生群消息直接进会话。
  assert.equal(
    normalizeFeishuInbound({ message: { message_id: 'om_1', chat_id: 'oc_1', chat_type: 'topic' } })?.chatType,
    'group',
  )
})

test('text content is a JSON string, and mention placeholders are stripped', () => {
  assert.equal(parseTextContent('{"text":"你好"}'), '你好')
  assert.equal(parseTextContent('not json'), '')
  assert.equal(parseTextContent('{"image_key":"img_1"}'), '')
  assert.equal(parseTextContent(undefined), '')

  assert.equal(stripMentions('@_user_1 磁盘满了'), '磁盘满了')
  assert.equal(stripMentions('在吗@_user_1 帮我看下'), '在吗 帮我看下')
  assert.equal(stripMentions('@_user_12 @_all 开会了'), '开会了')
  // 多行正文是用户打的字，不能被吃掉。
  assert.equal(stripMentions('@_user_1 第一行\n第二行'), '第一行\n第二行')
  assert.equal(stripMentions('@_userx 不是占位符'), '@_userx 不是占位符')
})

// ── 机器人自身身份（bot/v3/info）与凭据形状自检 ──────────────────
//
// 两件都属「静默故障」那一类：不修的话桥会安静地不工作，面板只说「离线」不说原因。

test('the adapter asks bot/v3/info for its own open_id once and caches it', async () => {
  const { sdk, state } = fakeFeishuSdk()
  const seen = []
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    hooks: { onMessage: inbound => seen.push(inbound) },
    log: quietLog,
    sdk,
  })
  await connection.start()

  // 一条群消息：@ 的就是机器人 → 进。判据靠的是这里取到的 open_id。
  assert.deepEqual(state.requests.map(item => item.url), ['/open-apis/bot/v3/info'])
  assert.equal(state.requests[0].method, 'GET')
  // N1 回归：`timeout` 被悄悄丢掉时 `identityPending` 会永不结算、群消息永久丢，
  // 而只断言「请求发过」会继续绿。单次请求必须带正超时。
  assert.ok(state.requests[0].timeout > 0, `bot/v3/info 要带 timeout: ${inspect(state.requests[0])}`)
  state.emit(groupMentionEvent())
  assert.equal(seen.length, 1)
  assert.equal(seen[0].mentionsBot, true)

  // 缓存：连接生命期内只问一次接口——再来一条群消息也不会重新打 bot/v3/info。
  state.emit(groupMentionEvent())
  assert.equal(state.requests.length, 1, '身份已缓存，第二条群消息不该再打 bot/v3/info')
  assert.equal(seen.length, 2, '第二条群消息照常交给路由')
  connection.stop()
})

test('without bot/v3/info, group messages are dropped with a reason — p2p still works (C)', async (t) => {
  // 退避读的是 `Date.now()`（不是 setTimeout），所以只接管 Date 就够：下面那次
  // 「过了窗口」靠 `t.mock.timers.tick` 把墙钟推过去，`flush()` 仍是真定时器。
  t.mock.timers.enable({ apis: ['Date'] })
  const { sdk, state } = fakeFeishuSdk()
  state.botInfoError = new Error('permission denied: bot info')
  const seen = []
  const errors = []
  const warnings = []
  const infos = []
  const log = { info: message => infos.push(message), warn: message => warnings.push(message) }
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    hooks: { onMessage: inbound => seen.push(inbound), onError: error => errors.push(error.message) },
    log,
    sdk,
  })
  // start() 不抛：连接是好的，坏的是「判不了 @ 没 @ 我」。
  await connection.start()
  assert.equal(connection.getStatus(), 'online')

  // 原因要能一路到面板（runtime 会把 onError 写进那一行红字）。
  assert.equal(errors.length, 1)
  assert.match(errors[0], /读不到机器人自身的信息/)
  assert.match(errors[0], /群消息暂时全部不处理/)
  assert.ok(warnings.some(line => line.includes('读不到机器人自身的信息')), JSON.stringify(warnings))

  // 群消息：@ 的明明是我，但没有身份就**不猜** → 判成「不是我」，不进会话。
  state.emit(groupMentionEvent())
  assert.equal(seen.length, 1)
  assert.equal(seen[0].mentionsBot, false, '没有 open_id 时不许退回「有人被 @ 就算」')
  assert.equal(seen[0].botIdentityKnown, false)
  assert.ok(
    // N2：这条「被丢弃」的逐消息说明是 `info` 级——warn 已经由 ensureBotIdentity
    // 限流报过一次，按消息再 warn 会在权限永久缺失时刷满宿主日志。
    infos.some(line => line.includes('被丢弃') && line.includes('open_id')),
    JSON.stringify(infos),
  )

  // p2p 不受影响：它本来就不靠 @ 判定。
  state.emit(p2pEvent('在吗'))
  assert.equal(seen.length, 2)
  assert.equal(seen[1].chatType, 'single')
  assert.equal(seen[1].mentionsBot, true)

  // 退避（P1-4）：上一次失败之后的窗口内，来几条群消息都不再打接口——否则权限
  // 永久缺失时请求量 ∝ 群消息量。
  state.emit(groupMentionEvent())
  await flush()
  assert.equal(state.requests.length, 1, `窗口内不该再打 bot/v3/info: ${state.requests.length}`)
  assert.equal(errors.length, 1, '窗口内也不该再报一条同样的红字')

  // 懒重试：过了窗口，下一条群消息到达时再试一次，这次通了 → 之后恢复路由。
  // 注意「再试一次」是异步的（回调里不能挂住），所以重试**当条**仍然被丢；
  // 这里跑到「真的有一条 @ 我的群消息进来了」为止，不钉死第几条。
  //
  // 旧断言锁的是「**每条**群消息都重试一次」——那正是 P1-4 要修的行为（请求量
  // 与消息量成正比），不是契约。所以这里先把墙钟推过 60 秒。
  t.mock.timers.tick(61_000)
  state.botInfoError = null
  let recovered = false
  for (let attempt = 0; attempt < 3 && !recovered; attempt += 1) {
    state.emit(groupMentionEvent())
    await flush()
    recovered = seen.at(-1)?.mentionsBot === true
  }
  assert.equal(recovered, true, '重试成功之后群消息必须恢复')
  assert.equal(state.requests.length, 2, '窗口过后只补一次请求（不是每条消息一次）')
  assert.equal(seen.at(-1).nameCandidate, '值班机器人')
  connection.stop()
})

test('a permanent identity failure costs one bot/v3/info per backoff step, not one per group message (P1-4)', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const { sdk, state } = fakeFeishuSdk()
  state.botInfoError = new Error('permission denied: bot info')
  const errors = []
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    hooks: { onError: error => errors.push(error.message) },
    log: quietLog,
    sdk,
  })
  await connection.start()
  assert.equal(state.requests.length, 1, '启动时取一次身份')
  assert.equal(errors.length, 1, '失败只报一次')

  // 五条群消息 = 零次请求。旧行为是每条消息一次接口（请求量 ∝ 消息量），这条
  // 断言就是 P1-4 的要害：限流挡的是日志，不是请求——必须挡请求。
  for (let index = 0; index < 5; index += 1) {
    state.emit(groupMentionEvent())
    await flush()
  }
  assert.equal(state.requests.length, 1, `退避窗口内一条都不该再打: ${state.requests.length}`)
  assert.equal(errors.length, 1, '也不该再报第二条')

  // p2p 根本不触发取身份：它不靠 @ 判定（别把这条规则也退了）。
  state.emit(p2pEvent('在吗'))
  await flush()
  assert.equal(state.requests.length, 1, 'p2p 不该触发 bot/v3/info')

  // 窗口过后才允许再试一次：同一条群消息路径，一次补试。
  t.mock.timers.tick(61_000)
  state.emit(groupMentionEvent())
  await flush()
  assert.equal(state.requests.length, 2, '过了窗口补一次')
  connection.stop()
})

test('a transient identity failure is retried by the next message after ~1s, not 60s later (P1-4)', async (t) => {
  // 退避不能把**瞬时**故障也挡一分钟（2026-12-14 复核指出的第三条）：一次 8 秒超时
  // 之后，接下来一分钟的群消息全丢，而修前的行为是「下一条消息就重试」。
  // 第一档是 1 秒：网线回来之后，下一条群消息就能恢复。
  t.mock.timers.enable({ apis: ['Date'] })
  const { sdk, state } = fakeFeishuSdk()
  state.botInfoError = new Error('socket hang up')   // 一次瞬时失败（不是权限缺失）
  const seen = []
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    hooks: { onMessage: inbound => seen.push(inbound) },
    log: quietLog,
    sdk,
  })
  await connection.start()
  assert.equal(state.requests.length, 1)

  state.botInfoError = null   // 网线回来了
  // 同一瞬间来的群消息仍被退避挡住：不是「每条消息都打一次接口」。
  state.emit(groupMentionEvent())
  await flush()
  assert.equal(state.requests.length, 1, '同一毫秒内不该又打一次 bot/v3/info')

  // 1 秒之后：这条群消息触发重试（它自己仍按「还不知道我是谁」丢掉）。
  t.mock.timers.tick(1_000)
  state.emit(groupMentionEvent())
  await flush()
  assert.equal(state.requests.length, 2, '第一档退避是 1 秒——瞬时失败不该被挡 60 秒')
  // 下一条就恢复正常：这才是「聊一分钟没人应」的反面。
  state.emit(groupMentionEvent())
  await flush()
  assert.equal(seen.at(-1)?.mentionsBot, true, '恢复之后群里 @ 它立刻恢复处理')
  connection.stop()
})

test('the identity retry backoff doubles and then caps, so a dead permission stays cheap (P1-4)', async (t) => {
  // 档位本身就是契约：1s → 2s → 4s → 8s → 16s → 32s → 60s（封顶）。
  // 翻倍的那几档负责「瞬时失败快点好」，封顶那档负责「权限永久缺失时不按消息量打接口」。
  t.mock.timers.enable({ apis: ['Date'] })
  const { sdk, state } = fakeFeishuSdk()
  state.botInfoError = new Error('permission denied: bot info')
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    log: quietLog,
    sdk,
  })
  await connection.start()
  assert.equal(state.requests.length, 1, '启动时取一次身份')

  /** 过 ms 毫秒再来一条群消息，返回这一行的请求总数。 */
  const attemptAfter = async (ms) => {
    t.mock.timers.tick(ms)
    state.emit(groupMentionEvent())
    await flush()
    return state.requests.length
  }

  const ladder = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]
  for (const [index, wait] of ladder.entries()) {
    const failedSoFar = index + 1
    // 差 1 毫秒不许试——否则「到点就试」那半条断言是空的。
    assert.equal(
      await attemptAfter(wait - 1),
      failedSoFar,
      `连败 ${failedSoFar} 次后要等 ${wait}ms，差 1ms 不该重试`,
    )
    assert.equal(
      await attemptAfter(1),
      failedSoFar + 1,
      `连败 ${failedSoFar} 次后等满 ${wait}ms 必须重试一次`,
    )
  }
  connection.stop()
})

test('a hung tenant-token leg turns into a visible failure instead of a forever-pending identity (P0-1)', async (t) => {
  // 真 SDK 的 `Client.request` 先换 tenant_access_token，而那个 `httpInstance` 是
  // `axios.create()`：**没有默认超时**。所以「挂住」不是「慢」，是「永不结算」——
  // `identityPending` 永久 true、`botOpenId` 永久空、`onError` 一次都不触发、
  // `start()` 也不结算（`starting` 永久 true）。硬上限是 8 秒，测试不能真等。
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const { sdk, state } = fakeFeishuSdk()
  state.botInfoHangs = true
  const errors = []
  const warnings = []
  const seen = []
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    hooks: { onMessage: inbound => seen.push(inbound), onError: error => errors.push(error.message) },
    log: { info () {}, warn: message => warnings.push(message) },
    sdk,
  })

  let settled = null
  void connection.start().then(() => { settled = 'resolved' }, error => { settled = error })
  await flushNow()
  // 挂住期间：握手是好的（在线），身份那条 HTTP 没有结算，start() 还挂着。
  assert.equal(connection.getStatus(), 'online')
  assert.equal(settled, null, 'start() 在等身份，这一刻不该结算')
  assert.equal(errors.length, 0, '挂住期间一条红字都不会有——这就是「面板是绿的」')

  t.mock.timers.tick(8_000)
  await flushNow()

  // 硬上限把静默故障变成一次看得见的失败。
  assert.equal(settled, 'resolved', 'start() 必须结算，否则 starting 永久为 true')
  assert.equal(errors.length, 1, '超时必须报一次 onError（面板那行红字）')
  assert.match(errors[0], /读不到机器人自身的信息/)
  assert.match(errors[0], /取身份超时/, `原因要点名是超时，而不是「响应里没有 bot.open_id」: ${errors[0]}`)
  assert.match(errors[0], /群消息暂时全部不处理/)
  assert.ok(warnings.some(line => line.includes('取身份超时')), JSON.stringify(warnings))

  // 复位验证：`identityPending` 回到 false，过了退避窗口就能再试一次。它要是还
  // 卡在 true，这一次请求根本发不出去，这一行会永久不答。
  state.botInfoHangs = false
  t.mock.timers.tick(61_000)
  state.emit(groupMentionEvent())
  await flushNow()
  assert.equal(state.requests.length, 2, '超时必须把 identityPending 复位，否则再也不会有第二次请求')
  // 第一次补试是异步触发的，那一条消息仍按「还不知道我是谁」丢掉；下一条才进。
  state.emit(groupMentionEvent())
  await flushNow()
  assert.equal(seen.at(-1)?.mentionsBot, true, '身份取到之后，群里 @ 它的消息必须恢复')
  connection.stop()
})

test('the SDK gets a redacting logger, so a rejected token endpoint never prints the appSecret (P0-3)', async () => {
  // 这条**必须**用真 SDK：假 Client 的 `request` 是我们自己写的，它的日志路径不是
  // 被测对象。真 SDK 的 `TokenManager.requestToken` 的 catch 是
  // `this.logger.error(e)`，传的是原始 AxiosError，`config.data` 就是
  // `{"app_id":…,"app_secret":…}`；而 `new Client({...})` 不传 `logger` 时回落到
  // `console.log('[error]:', …)`。
  //
  // 地址选 `ftp://`：axios 在协议这一层就拒了（2ms、不碰网络、不碰代理、不 DNS），
  // 所以这条用例在没有网卡的机器上也一样红/绿。
  const realSdk = createRequire(import.meta.url)('@larksuiteoapi/node-sdk')
  const { sdk: fake, state } = fakeFeishuSdk()
  const SECRET = 'feishu-appsecret-must-never-reach-the-log'
  const printed = []
  const originals = {}
  for (const key of ['log', 'warn', 'info', 'error', 'debug']) {
    originals[key] = console[key]
    // 与 SDK 的 defaultLogger 同一个形状：字符串原样、其余 `inspect`（泄漏正是
    // 靠 inspect 展开 `config.data` 现出来的，用 `String()` 会看不见它）。
    console[key] = (...args) => {
      printed.push(args.map(arg => (typeof arg === 'string' ? arg : inspect(arg, { depth: 6 }))).join(' '))
    }
  }
  const errors = []
  const warnings = []
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: SECRET },
    hooks: { onError: error => errors.push(error.message) },
    log: { info () {}, warn: message => warnings.push(String(message)) },
    // Client / 事件派发用真的（泄漏在 Client 的 token 管理里）；WSClient 用假的：
    // 这条用例不该去建真连接。
    sdk: {
      ...realSdk,
      // 适配器不再接受 `domain` 配置（v1 固定飞书中国站，见「domain 不是受支持配置」
      // 那条用例）；在测试的 SDK 边界把真 Client 指到 ftp://，让 axios 在协议层
      // 立刻拒掉、不碰网络。
      Client: class extends realSdk.Client {
        constructor(options) {
          super({ ...options, domain: 'ftp://127.0.0.1/x' })
        }
      },
      EventDispatcher: fake.EventDispatcher,
      WSClient: fake.WSClient,
      AppType: realSdk.AppType,
      LoggerLevel: realSdk.LoggerLevel,
    },
  })
  try {
    await connection.start()

    // 1) 先证明这条链路真的跑到失败：否则下面「没有泄漏」是空的。
    assert.equal(errors.length, 1, `取身份必须失败一次: ${JSON.stringify(errors)}`)
    assert.match(errors[0], /读不到机器人自身的信息/)
    // 2) 进程日志与宿主日志里都不许出现密钥的字面值。**这一条是 P0-3 的要害**：
    //    不传 logger 时 SDK 回落到 `console.log`，AxiosError 的 `config.data` 里
    //    就是 `{"app_id":…,"app_secret":…}`。
    assert.equal(printed.join('\n').includes(SECRET), false, `appSecret 漏进了 console: ${printed.join(' | ')}`)
    assert.equal(warnings.join('\n').includes(SECRET), false, 'appSecret 漏进了宿主日志')
    // 3) 但 SDK 的失败原因要留着（脱敏不是「把日志关掉」）。
    assert.ok(
      warnings.some(line => line.includes('SDK:') && line.includes('AxiosError')),
      `SDK 的失败原因要留着: ${JSON.stringify(warnings)}`,
    )
    // 4) 三个构造都得真的拿到那个 logger（Client / WSClient / EventDispatcher）：
    //    漏一个就是那一处回落到 defaultLogger —— EventDispatcher 建连就会打
    //    `[info]: event-dispatch is ready`，没注册过的事件类型还会 `[warn]: no <type>
    //    event handle`，级别与去处都由不得我们。
    assert.equal(typeof state.wsOptions?.logger?.error, 'function', 'WSClient 必须拿到脱敏 logger')
    assert.equal(typeof state.dispatcherOptions?.logger?.error, 'function', 'EventDispatcher 必须拿到脱敏 logger')
  } finally {
    for (const key of Object.keys(originals)) console[key] = originals[key]
    connection.stop()
  }
})

test('an appId of the wrong shape is refused before start(), so the row can say why (P2)', async () => {
  const { sdk, state } = fakeFeishuSdk()
  const errors = []
  const warnings = []
  const connection = createFeishuConnection({
    // 把企微的 botId 粘进飞书行是最常见的填错方式。
    credentials: { appId: 'aib-wecom-bot-id', appSecret: APP_SECRET },
    hooks: { onError: error => errors.push(error.message) },
    log: { info () {}, warn: message => warnings.push(message) },
    sdk,
  })
  await connection.start()

  // 真 SDK 的 start() 对不合法 appId 是 `logger.error` + return（resolve）：桥要是不
  // 自己判，这里就会是一条「离线且无原因」的静默故障。
  assert.equal(state.starts.length, 0, '形状不对就不该去连')
  assert.equal(connection.getStatus(), 'offline')
  assert.equal(errors.length, 1)
  assert.match(errors[0], /应用 ID 形状不对/)
  assert.match(errors[0], /`cli_` 开头 \+ 16 位十六进制/)
  // 整串 appId 不许经 lastError 进 /state（AC-7 只暴露尾 6 位）：只说形状与结尾。
  assert.equal(errors[0].includes('aib-wecom-bot-id'), false, `整串 appId 漏进错误文案: ${errors[0]}`)
  assert.ok(errors[0].includes('…bot-id'), `尾 6 位还是要给，人才认得出填了哪串: ${errors[0]}`)
  assert.ok(warnings.some(line => line.includes('应用 ID 形状不对')), JSON.stringify(warnings))
  // 面子上也别装成「连过」。
  assert.equal(state.clientOptions, null)
  connection.stop()
})

test('a legal appId with a wrong secret still reaches the connect diagnostic', async () => {
  const { sdk } = fakeFeishuSdk()
  const errors = []
  const warnings = []
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: 'wrong-secret' },
    hooks: { onError: error => errors.push(error.message) },
    log: { info () {}, warn: message => warnings.push(message) },
    sdk: {
      ...sdk,
      WSClient: class {
        constructor() { this.calls = 0 }
        async start() { this.calls += 1; throw new Error('handshake rejected: invalid app_secret') }
        close() {}
      },
    },
  })
  await connection.start()

  // 形状合法 ⇒ 该连；连不上是「合法 id + 错 secret」那条路径，诊断必须还在。
  assert.equal(connection.getStatus(), 'offline')
  assert.ok(errors.some(message => message.includes('invalid app_secret')), JSON.stringify(errors))
  assert.ok(
    warnings.some(line => line.includes('长连接建不起来') && line.includes('「长连接」')),
    JSON.stringify(warnings),
  )
  connection.stop()
})

test('the connect-failure error keeps the SDK error as cause when it appends the hint', async () => {
  const { sdk, state } = fakeFeishuSdk()
  const caught = []
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    hooks: { onError: error => caught.push(error) },
    log: quietLog,
    sdk,
  })
  await connection.start()
  const original = new Error('handshake failed')
  state.wsOptions.onError(original)

  assert.equal(caught.length, 1)
  assert.match(caught[0].message, /^handshake failed/)
  assert.match(caught[0].message, /长连接/, '提示必须跟在 SDK 原文后面')
  assert.equal(caught[0].cause, original, '原始 SDK 错误要留在 cause 上，别丢栈')
  connection.stop()
})

test('a non-Error start rejection still gets the connect hint and keeps the original as cause', async () => {
  const { sdk } = fakeFeishuSdk()
  const caught = []
  const warnings = []
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    hooks: { onError: error => caught.push(error) },
    log: { info () {}, warn: message => warnings.push(message) },
    sdk: {
      ...sdk,
      WSClient: class {
        async start() { throw { message: 'plain object rejection' } }
        close() {}
      },
    },
  })
  await connection.start()

  assert.equal(caught.length, 1)
  assert.match(caught[0].message, /plain object rejection/)
  assert.match(caught[0].message, /长连接/, '非 Error 的 rejection 也不许把 CONNECT_HINT 丢掉')
  assert.equal(caught[0].cause?.message, 'plain object rejection', '原始拒绝值要留在 cause 上')
  assert.ok(
    warnings.some(line => line.includes('plain object rejection') && line.includes('「长连接」')),
    JSON.stringify(warnings),
  )
  connection.stop()
})

test('the connect hint text lives in one place and is reused by the warning log', () => {
  const source = fs.readFileSync(new URL('../lib/host/platform/feishu.js', import.meta.url), 'utf8')
  const hint = '检查 appId/appSecret，以及开放平台「事件与回调」里的事件投递方式是否选了「长连接」'
  assert.equal(source.split(hint).length - 1, 1, '提示文案只该在 CONNECT_HINT 常量里出现一次')
})

test('the API spike flushes stdout and reports missing exports through the exit code', t => {
  const spike = new URL('../spike/feishu-api.mjs', import.meta.url)
  if (!fs.existsSync(spike)) {
    t.skip('spike/ is excluded from the open-source snapshot')
    return
  }
  const source = fs.readFileSync(spike, 'utf8')
  assert.equal(/process\.exit\s*\(/.test(source), false, '不许 process.exit()：管道下 stdout 可能被截断')
  assert.match(source, /process\.exitCode\s*=/, '退出码要反映检查结果')

  // 真跑一遍：把 spike 放进一个只有空 SDK 的临时目录，缺导出必须非 0 退出，
  // 且 stdout 的 exports 行要完整吐出来（这正是 process.exit 会截断的东西）。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-spike-'))
  try {
    const pkg = path.join(dir, 'node_modules', '@larksuiteoapi', 'node-sdk')
    fs.mkdirSync(pkg, { recursive: true })
    fs.writeFileSync(path.join(pkg, 'index.js'), 'module.exports = {}\n')
    fs.copyFileSync(spike, path.join(dir, 'spike.mjs'))
    const result = spawnSync(process.execPath, ['spike.mjs'], { cwd: dir, encoding: 'utf8' })
    assert.equal(result.status, 1, `缺导出必须以非 0 退出: ${result.stdout}${result.stderr}`)
    assert.match(result.stdout, /exports:/, 'stdout 的诊断输出必须完整')
    assert.match(result.stderr, /missing exports: WSClient, EventDispatcher, Client/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ── 飞书发送（design §7 第 3 行） ──────────────────────────────

test('feishu send() posts text with receive_id_type=chat_id and a JSON string body', async () => {
  const { sdk, state } = fakeFeishuSdk()
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    log: quietLog,
    sdk,
  })
  await connection.start()

  await connection.send('结论：磁盘满了。', { chatId: CHAT_ID })

  assert.equal(state.created.length, 1)
  const args = state.created[0]
  assert.deepEqual(args.params, { receive_id_type: 'chat_id' })
  assert.equal(args.data.receive_id, CHAT_ID)
  assert.equal(args.data.msg_type, 'text')
  // 飞书要的是**字符串**：`content` 是 JSON.stringify 之后的文本。
  assert.equal(typeof args.data.content, 'string')
  assert.equal(args.data.content, JSON.stringify({ text: '结论：磁盘满了。' }))
  assert.deepEqual(JSON.parse(args.data.content), { text: '结论：磁盘满了。' })
  // 建了连之后状态是 online（onReady 回调 + SDK 自己报的 connected 都对得上）。
  assert.equal(connection.getStatus(), 'online')
  connection.stop()
})

test('feishu send() truncates against its own reply budget, not ingest\'s default', async () => {
  const { sdk, state } = fakeFeishuSdk()
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    log: quietLog,
    sdk,
  })
  await connection.start()

  assert.equal(FEISHU_REPLY_MAX_BYTES, 20_480, '飞书自己的回复预算常量要在这里可见（不再隐式继承 ingest 默认值）')
  const exact = 'a'.repeat(20_480)
  await connection.send(exact, { chatId: CHAT_ID })
  assert.equal(JSON.parse(state.created[0].data.content).text, exact, '刚好到预算不该被截断')

  const long = '磁'.repeat(20_480) // 每个汉字 3 字节，远超预算
  await connection.send(long, { chatId: CHAT_ID })

  const text = JSON.parse(state.created[1].data.content).text
  assert.ok(Buffer.byteLength(text, 'utf8') <= 20_480, `actual ${Buffer.byteLength(text, 'utf8')}`)
  assert.ok(text.endsWith('…（内容过长已截断）'), text.slice(-20))
  // 没有把一个字劈成半个（UTF-8 里半个汉字会变成替换字符）。
  assert.equal(text.includes('\ufffd'), false)
  connection.stop()
})

  test('feishu sends an image attachment: upload image then a message in the same chat', async () => {
    const { sdk, state } = fakeFeishuSdk()
    const connection = createFeishuConnection({
      credentials: { appId: APP_ID, appSecret: APP_SECRET },
      log: quietLog,
      sdk,
    })
    await connection.start()
    const cache = new Map()
    const request = { kind: 'file', buffer: Buffer.from('png-bytes'), name: 'chart.png', mediaType: 'image' }
    const result = await connection.send(request, { chatId: CHAT_ID, cache, cacheKey: 'key-1' })
    assert.equal(result.via, 'reply')
    assert.equal(result.mediaId, 'img_out_1')
    assert.equal(state.imageUploads.length, 1)
    assert.equal(state.fileUploads.length, 0)
    assert.equal(state.imageUploads[0].data.image_type, 'message')
    assert.equal(state.imageUploads[0].data.image.toString(), 'png-bytes')
    const created = state.created.at(-1)
    assert.equal(created.params.receive_id_type, 'chat_id')
    assert.equal(created.data.receive_id, CHAT_ID)
    assert.equal(created.data.msg_type, 'image')
    assert.deepEqual(JSON.parse(created.data.content), { image_key: 'img_out_1' })

    // 同一回合同一内容：命中缓存，不再上传，但每次调用都真的发一条消息。
    await connection.send(request, { chatId: CHAT_ID, cache, cacheKey: 'key-1' })
    assert.equal(state.imageUploads.length, 1)
    assert.equal(state.created.length, 2)
    connection.stop()
  })

  test('feishu sends a file attachment via im.file.create + msg_type file', async () => {
    const { sdk, state } = fakeFeishuSdk()
    const connection = createFeishuConnection({
      credentials: { appId: APP_ID, appSecret: APP_SECRET },
      log: quietLog,
      sdk,
    })
    await connection.start()
    const result = await connection.send(
      { kind: 'file', buffer: Buffer.from('%PDF-1.4'), name: '报告.pdf', mediaType: 'file' },
      { target: CHAT_ID },
    )
    assert.equal(result.mediaId, 'file_out_1')
    assert.equal(result.via, 'push')
    assert.equal(state.imageUploads.length, 0)
    assert.equal(state.fileUploads.length, 1)
    assert.equal(state.fileUploads[0].data.file_type, 'stream')
    assert.equal(state.fileUploads[0].data.file_name, '报告.pdf')
    assert.equal(state.fileUploads[0].data.file.toString(), '%PDF-1.4')
    const created = state.created.at(-1)
    assert.equal(created.data.msg_type, 'file')
    assert.deepEqual(JSON.parse(created.data.content), { file_key: 'file_out_1' })
    connection.stop()
  })

  test('feishu attachments enforce the platform size limits and surface upload errors', async () => {
    const { sdk, state } = fakeFeishuSdk()
    const connection = createFeishuConnection({
      credentials: { appId: APP_ID, appSecret: APP_SECRET },
      log: quietLog,
      sdk,
    })
    await connection.start()
    await assert.rejects(
      connection.send(
        { kind: 'file', buffer: Buffer.alloc(FEISHU_IMAGE_MAX_BYTES + 1), name: 'huge.png', mediaType: 'image' },
        { chatId: CHAT_ID },
      ),
      /飞书图片不能超过 10 MB/,
    )
    await assert.rejects(
      connection.send(
        { kind: 'file', buffer: Buffer.alloc(FEISHU_FILE_MAX_BYTES + 1), name: 'huge.zip', mediaType: 'file' },
        { chatId: CHAT_ID },
      ),
      /飞书文件不能超过 30 MB/,
    )
    assert.equal(state.imageUploads.length, 0)
    assert.equal(state.fileUploads.length, 0)
    state.uploadFailWith = new Error('permission denied')
    await assert.rejects(
      connection.send({ kind: 'file', buffer: Buffer.from('x'), name: 'a.png', mediaType: 'image' }, { chatId: CHAT_ID }),
      /上传失败：permission denied/,
    )
    state.uploadFailWith = null
    state.uploadEmpty = true
    await assert.rejects(
      connection.send({ kind: 'file', buffer: Buffer.from('x'), name: 'a.png', mediaType: 'image' }, { chatId: CHAT_ID }),
      /上传失败：飞书拒绝上传或没有返回 image_key/,
    )
    connection.stop()
  })

  test('feishu downloadFile resolves feishu-resource refs via messageResource.get', async () => {
    const { sdk, state } = fakeFeishuSdk()
    const connection = createFeishuConnection({
      credentials: { appId: APP_ID, appSecret: APP_SECRET },
      log: quietLog,
      sdk,
    })
    await connection.start()
    state.resourceChunks = [Buffer.from('PNG'), Buffer.from('DATA')]
    const image = await connection.downloadFile(makeFeishuResourceRef('om_in_1', 'img_in_1', 'image'))
    assert.equal(image.buffer.toString(), 'PNGDATA')
    assert.equal(image.filename, undefined)
    assert.deepEqual(state.resources[0], {
      params: { type: 'image' },
      path: { message_id: 'om_in_1', file_key: 'img_in_1' },
    })

    const file = await connection.downloadFile(
      makeFeishuResourceRef('om_in_2', 'file_in_2', 'file'),
      undefined,
      { name: '报告.pdf' },
    )
    assert.equal(file.filename, '报告.pdf')
    assert.equal(state.resources[1].params.type, 'file')

    await assert.rejects(connection.downloadFile('https://example.invalid/x'), /不是飞书消息资源引用/)
    state.resourceFailWith = new Error('permission denied')
    await assert.rejects(
      connection.downloadFile(makeFeishuResourceRef('om_in_3', 'file_in_3', 'file')),
      /permission denied/,
    )
    connection.stop()

    const offline = createFeishuConnection({
      credentials: { appId: APP_ID, appSecret: APP_SECRET },
      log: quietLog,
      sdk: fakeFeishuSdk().sdk,
    })
    await assert.rejects(
      offline.downloadFile(makeFeishuResourceRef('om_in_4', 'img_in_4', 'image')),
      /飞书机器人还没建好连接/,
    )
  })

  test('feishu downloadFile merges 16 MiB Range chunks under the 200 MB ceiling', async () => {
    assert.equal(FEISHU_DOWNLOAD_MAX_BYTES, 200 * 1024 * 1024)
    const { sdk, state } = fakeFeishuSdk()
    const connection = createFeishuConnection({
      credentials: { appId: APP_ID, appSecret: APP_SECRET },
      log: quietLog,
      sdk,
    })
    await connection.start()
    const body = Buffer.alloc(FEISHU_RANGE_CHUNK_BYTES + 12345)
    for (let index = 0; index < body.length; index += 4096) body[index] = (index / 4096) % 251
    body[body.length - 1] = 0xAB
    state.resourceHandler = (_args, options) => {
      const raw = String(options?.headers?.Range ?? '')
      const match = /^bytes=(\d+)-(\d+)$/.exec(raw)
      assert.ok(match, `Range header expected, got ${raw}`)
      const start = Number(match[1])
      const end = Math.min(Number(match[2]), body.length - 1)
      const part = body.subarray(start, end + 1)
      return {
        headers: { 'content-range': `bytes ${start}-${end}/${body.length}` },
        getReadableStream: () => Readable.from([part]),
      }
    }
    try {
      const got = await connection.downloadFile(makeFeishuResourceRef('om_range', 'file_range', 'file'))
      assert.equal(got.buffer.length, body.length)
      assert.equal(got.buffer.equals(body), true)
      assert.equal(state.resourceRequests.length, 2)
      assert.equal(state.resourceRequests.every(request => request.args.params.type === 'file'), true)
      assert.equal(state.resourceRequests[0].options.headers.Range, `bytes=0-${FEISHU_RANGE_CHUNK_BYTES - 1}`)
      assert.equal(state.resourceRequests[1].options.headers.Range, `bytes=${FEISHU_RANGE_CHUNK_BYTES}-${body.length - 1}`)
    } finally {
      connection.stop()
    }
  })

  test('feishu downloadFile rejects a Range total over 200 MB before reading the stream', async () => {
    const { sdk, state } = fakeFeishuSdk()
    const connection = createFeishuConnection({
      credentials: { appId: APP_ID, appSecret: APP_SECRET },
      log: quietLog,
      sdk,
    })
    await connection.start()
    const stream = new Readable({ read() { throw new Error('stream must not be read') } })
    state.resourceHandler = () => ({
      headers: { 'content-range': `bytes 0-${FEISHU_RANGE_CHUNK_BYTES - 1}/${FEISHU_DOWNLOAD_MAX_BYTES + 1}` },
      getReadableStream: () => stream,
    })
    try {
      await assert.rejects(
        connection.downloadFile(makeFeishuResourceRef('om_over', 'file_over', 'file')),
        /文件超过 200MB，没有收下/,
      )
      assert.equal(stream.destroyed, true)
      assert.equal(state.resourceRequests[0].args.params.type, 'file')
    } finally {
      connection.stop()
    }
  })

  test('feishu downloadFile never mistakes a later chunk without Content-Range for the whole file', async () => {
    const { sdk, state } = fakeFeishuSdk()
    const connection = createFeishuConnection({
      credentials: { appId: APP_ID, appSecret: APP_SECRET },
      log: quietLog,
      sdk,
    })
    await connection.start()
    let calls = 0
    state.resourceHandler = () => {
      calls += 1
      if (calls === 1) {
        return {
          headers: { 'content-range': `bytes 0-15/${FEISHU_DOWNLOAD_MAX_BYTES}` },
          getReadableStream: () => Readable.from([Buffer.alloc(16, 1)]),
        }
      }
      return { headers: {}, getReadableStream: () => Readable.from([Buffer.alloc(8, 2)]) }
    }
    try {
      await assert.rejects(
        connection.downloadFile(makeFeishuResourceRef('om_missing_range', 'file_range_missing', 'file')),
        /后续 Range 分片缺少 Content-Range/,
      )
      assert.equal(state.resourceRequests.length, 2)
    } finally {
      connection.stop()
    }
  })

  test('feishu downloadFile stops reading and destroys the stream once maxBytes is exceeded', async () => {
    const { sdk, state } = fakeFeishuSdk()
    const connection = createFeishuConnection({
      credentials: { appId: APP_ID, appSecret: APP_SECRET },
      log: quietLog,
      sdk,
    })
    await connection.start()
    let produced = 0
    state.resourceStream = () => (async function* () {
      for (let index = 0; index < 100; index += 1) {
        produced += 1
        yield Buffer.alloc(1024)
      }
    })()
    await assert.rejects(
      connection.downloadFile(makeFeishuResourceRef('om_big', 'file_big', 'file'), undefined, { maxBytes: 4096 }),
      /文件超过/,
    )
    // 上限是 4KB：不能把 100 个 1KB 分片都拉进内存再判。
    assert.ok(produced < 30, `should stop early, produced=${produced}`)
    assert.equal(state.lastStream.destroyed, true)
    connection.stop()
  })

  test('feishu downloadFile destroys the stream when the 120s deadline fires', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { sdk, state } = fakeFeishuSdk()
    const connection = createFeishuConnection({
      credentials: { appId: APP_ID, appSecret: APP_SECRET },
      log: quietLog,
      sdk,
    })
    await connection.start()
    // 一个永不结束的流：没有超时销毁就会把下载 Promise 永远挂住。
    state.resourceStream = () => new Readable({ read () {} })
    const pending = connection.downloadFile(makeFeishuResourceRef('om_hang', 'file_hang', 'file'))
    const rejected = assert.rejects(pending, /下载超时/)
    await flushNow()
    assert.ok(state.lastStream, '适配器应该已经拿到资源流')
    assert.equal(state.lastStream.destroyed, false)
    t.mock.timers.tick(120_000)
    await flushNow()
    await rejected
    assert.equal(state.lastStream.destroyed, true, '超时后必须 destroy 流，不能继续累积')
    connection.stop()
  })

test('feishu send() fails visibly: no chat id, no client, SDK error, non-zero code', async () => {
  const { sdk, state } = fakeFeishuSdk()
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    log: quietLog,
    sdk,
  })
  // 还没 start：说清是「没连上」，不是静默成功。
  await assert.rejects(connection.send('hi', { chatId: CHAT_ID }), /飞书机器人还没建好连接/)
  // 没有 chat_id：这条消息根本不知道回哪儿。
  await assert.rejects(connection.send('hi', {}), /没有可回的会话/)
  await assert.rejects(connection.send('hi', null), /没有可回的会话/)

  await connection.start()
  state.failWith = new Error('tenant_access_token invalid')
  await assert.rejects(connection.send('hi', { chatId: CHAT_ID }), /发送失败：tenant_access_token invalid/)

  // SDK 改成「不抛、只回非 0」的那天，也不能把失败当成功。
  const connection2 = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    log: quietLog,
    sdk: {
      ...sdk,
      Client: class {
        constructor() {
          this.im = { message: { create: async () => ({ code: 99991663, msg: 'app not found' }) } }
        }
      },
    },
  })
  await connection2.start()
  await assert.rejects(connection2.send('hi', { chatId: CHAT_ID }), /发送失败：app not found/)
  connection.stop()
  connection2.stop()
})

test('a hung im.message.create fails out loud instead of never settling (P0-2)', async (t) => {
  // 发送与取身份是同一条链路：`im.message.create` 也要先换 token，而 SDK 的
  // `httpInstance` 没有默认超时。挂住时 `send()` 永不结算 ⇒ `router.reply` 只在
  // **reject** 时 `markReplyFailed` ⇒ 群里没答复、面板一条红字都没有（AC-3 的反面）。
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const { sdk, state } = fakeFeishuSdk()
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    log: quietLog,
    sdk,
  })
  await connection.start()

  state.createHangs = true
  /** @type {any} */
  let outcome = null
  void connection.send('结论：磁盘满了。', { chatId: CHAT_ID }).then(
    () => { outcome = 'resolved' },
    error => { outcome = error },
  )
  await flushNow()
  // 先钉住「它真的挂住了」：这就是静默失败的第四种形态。
  assert.equal(outcome, null, '没有超时的话 send() 会永远等下去')

  // 一次 tick 就把任何合理的上限推过去：测试不复制生产常量（改那个值不该让这条
  // 用例假红），验的是「有上限」，不是「上限是几秒」。
  t.mock.timers.tick(60_000)
  await flushNow()
  assert.ok(outcome instanceof Error, `send() 必须 reject，而不是永远等下去: ${outcome}`)
  assert.match(outcome.message, /^发送超时：/, outcome.message)
  // 措辞不许把话说死：到点只是「不再等」，那个请求还在飞，可能稍后才到群里。
  assert.match(outcome.message, /可能没有发出/, `不许断言「已经发不出去」: ${outcome.message}`)
  assert.match(outcome.message, /请到群里确认/, '要说清人该去哪儿看一眼')
  assert.equal(outcome.message.includes('这条答复没有发出去'), false, '旧措辞与事实相反，不许回来')
  // 没有把一条没发出去的消息当成功：`created` 一条都没有。
  assert.equal(state.created.length, 0)
  connection.stop()
})

test('feishu reports the SDK connection state, not just the last callback', async () => {
  const { sdk, state } = fakeFeishuSdk()
  const statuses = []
  const errors = []
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    hooks: { onStatus: status => statuses.push(status), onError: error => errors.push(error.message) },
    log: quietLog,
    sdk,
  })
  await connection.start()
  assert.equal(connection.getStatus(), 'online')
  assert.deepEqual(statuses, ['connecting', 'online'])

  // 重连中：面板要显示「在连」，不是「在线」也不是「离线」。
  state.connectionState = 'reconnecting'
  assert.equal(connection.getStatus(), 'connecting')

  // 最终失败：onError 是终点，桥不自己再拉一层重连（design §8）。
  state.connectionState = 'failed'
  state.wsOptions.onError(new Error('handshake failed'))
  assert.equal(connection.getStatus(), 'offline')
  // N3：真 SDK 的失败走 onError（`start()` 从不 reject），所以那句「检查
  // appId/appSecret 与长连接投递方式」的人话挂在这里、跟在 SDK 原文后面。
  assert.match(errors[0], /^handshake failed/)
  assert.match(errors[0], /长连接/)
  assert.equal(statuses.at(-1), 'offline')
  connection.stop()
})

test('an unreachable feishu app says what to check instead of hanging', async () => {
  const { sdk } = fakeFeishuSdk()
  const warnings = []
  const log = { info () {}, warn: message => warnings.push(message) }
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    log,
    sdk: {
      ...sdk,
      WSClient: class {
        constructor() { this.calls = 0 }
        async start() { throw new Error('connect ECONNREFUSED') }
        close() {}
      },
    },
  })
  // start() 的契约是「绝不抛、绝不 reject」。
  await connection.start()
  assert.equal(connection.getStatus(), 'offline')
  assert.ok(
    warnings.some(line => line.includes('长连接建不起来') && line.includes('「长连接」')),
    JSON.stringify(warnings),
  )
  connection.stop()
})

test('a missing SDK surfaces as "this bot is offline", not "the plugin is broken"', async () => {
  const wecom = createWecomConnection({
    credentials: { botId: BOT, secret: 's' },
    log: quietLog,
    sdk: {}, // 没有 WSClient
  })
  wecom.start()
  assert.equal(wecom.getStatus(), 'offline')
  await assert.rejects(wecom.send('hi', {}), /这个机器人当前没有连接/)

  const feishu = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    log: quietLog,
    sdk: {}, // 什么都造不出来
  })
  await feishu.start()
  assert.equal(feishu.getStatus(), 'offline')
  await assert.rejects(feishu.send('hi', { chatId: CHAT_ID }), /还没建好连接/)
})

test('a feishu construct failure reaches the panel with its reason, not just the log', async () => {
  const { sdk } = fakeFeishuSdk()
  const errors = []
  const warnings = []
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    hooks: { onError: error => errors.push(error.message) },
    log: { info () {}, warn: message => warnings.push(message) },
    sdk: {
      ...sdk,
      Client: class {
        constructor() { throw new Error('client construct exploded') }
      },
    },
  })
  await connection.start()
  assert.equal(connection.getStatus(), 'offline')
  assert.equal(errors.length, 1, `构造失败必须 reportError（面板要看见原因）: ${JSON.stringify(warnings)}`)
  assert.match(errors[0], /client construct exploded/)
  assert.ok(warnings.some(line => line.includes('建不起来') && line.includes('client construct exploded')))
  connection.stop()
})

test('a missing WeCom WSClient export surfaces on the panel with a reason', () => {
  const errors = []
  const warnings = []
  const connection = createWecomConnection({
    credentials: { botId: BOT, secret: 's' },
    hooks: { onError: error => errors.push(error.message) },
    log: { info () {}, warn: message => warnings.push(message) },
    sdk: {}, // 没有 WSClient：少装依赖 / SDK 形状变了
  })
  connection.start()
  assert.equal(connection.getStatus(), 'offline')
  assert.equal(errors.length, 1, `SDK 缺导出必须 reportError: ${JSON.stringify(warnings)}`)
  assert.match(errors[0], /has no WSClient export/)
  assert.ok(warnings.some(line => line.includes('建不起来')))
})

test('a WeCom constructor failure reaches the panel with its reason', () => {
  const errors = []
  const connection = createWecomConnection({
    credentials: { botId: BOT, secret: 's' },
    hooks: { onError: error => errors.push(error.message) },
    log: quietLog,
    sdk: {
      WSClient: class {
        constructor() { throw new Error('wecom construct exploded') }
      },
    },
  })
  assert.doesNotThrow(() => connection.start())
  assert.equal(connection.getStatus(), 'offline')
  assert.equal(errors.length, 1, '构造失败必须 reportError（面板要看见原因）')
  assert.match(errors[0], /wecom construct exploded/)
})

test('a WeCom listener registration failure never escapes start() and stays retryable', () => {
  const client = fakeWecomClient()
  let listenAttempts = 0
  client.on = () => {
    listenAttempts += 1
    throw new Error('on exploded')
  }
  const errors = []
  const warnings = []
  const connection = createWecomConnection({
    credentials: { botId: BOT, secret: 's' },
    hooks: { onError: error => errors.push(error.message) },
    log: { info () {}, warn: message => warnings.push(message) },
    sdk: { WSClient: function () { return client } },
  })
  // 平台层契约：start() 绝不抛；注册监听器抛异常也不能把宿主带走。
  assert.doesNotThrow(() => connection.start())
  assert.equal(connection.getStatus(), 'offline')
  assert.equal(errors.length, 1)
  assert.match(errors[0], /on exploded/)
  assert.ok(warnings.some(line => line.includes('listen failed')))
  // client 已清空 ⇒ 下一次 start 不会被「已建过」挡住，而是真的再试一次。
  assert.doesNotThrow(() => connection.start())
  assert.equal(listenAttempts, 2, '失败后必须能重试（状态不能永远停在 connecting）')
  assert.equal(connection.getStatus(), 'offline')
})

test('a synchronous WeCom connect failure is reported and stays retryable', () => {
  const client = fakeWecomClient()
  client.connect = () => { throw new Error('connect exploded') }
  const errors = []
  const connection = createWecomConnection({
    credentials: { botId: BOT, secret: 's' },
    hooks: { onError: error => errors.push(error.message) },
    log: quietLog,
    sdk: { WSClient: function () { return client } },
  })
  assert.doesNotThrow(() => connection.start())
  assert.equal(connection.getStatus(), 'offline')
  assert.equal(errors.length, 1, '同步建连失败必须 reportError（AC-3 带原因）')
  assert.match(errors[0], /connect exploded/)
  // client 已清空 ⇒ 还能再试一次，而不是永远停在那次失败上。
  assert.doesNotThrow(() => connection.start())
  assert.equal(errors.length, 2)
})

test('when both handshake and identity fail, the connect diagnostic is the one reported', async () => {
  const { sdk, state } = fakeFeishuSdk()
  state.botInfoError = new Error('bot info permission denied')
  const errors = []
  const warnings = []
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: 'wrong-secret' },
    hooks: { onError: error => errors.push(error.message) },
    log: { info () {}, warn: message => warnings.push(message) },
    sdk: {
      ...sdk,
      WSClient: class {
        constructor() { this.calls = 0 }
        async start() { this.calls += 1; throw new Error('handshake rejected: invalid app_secret') }
        close() {}
      },
    },
  })
  await connection.start()
  assert.equal(connection.getStatus(), 'offline')
  // 两条臂都失败时，只有建连那条能留下面板红字：它才是用户下一步要照着改的。
  assert.equal(errors.length, 1, `两条都失败时只报建连那条: ${errors.join(' | ')}`)
  assert.match(errors[0], /handshake rejected/)
  assert.equal(errors.some(message => message.includes('读不到机器人自身的信息')), false)
  assert.ok(warnings.some(line => line.includes('读不到机器人自身的信息')), '日志里仍要留下身份失败')
  connection.stop()
})

test('an identity failure is reported after online, so onReady cannot wipe it off the panel', async () => {
  const { sdk, state } = fakeFeishuSdk()
  state.botInfoError = new Error('permission denied: bot info')
  const events = []
  const connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    hooks: {
      onStatus: status => events.push(`status:${status}`),
      onError: error => events.push(`error:${error.message}`),
    },
    log: quietLog,
    sdk: {
      ...sdk,
      WSClient: class {
        constructor(options) {
          state.wsOptions = options
          state.socket = this
        }
        async start() {
          // 握手比身份接口慢：bot/v3/info 先失败，onReady 后到。
          await new Promise(resolve => setTimeout(resolve, 10))
          state.connectionState = 'connected'
          state.wsOptions?.onReady?.({})
        }
        close() {}
        getConnectionStatus() {
          return { state: state.connectionState, reconnectAttempts: 0 }
        }
      },
    },
  })
  await connection.start()
  assert.equal(connection.getStatus(), 'online')
  const lastOnline = events.lastIndexOf('status:online')
  const identityAt = events.findIndex(event => event.includes('读不到机器人自身的信息'))
  assert.ok(lastOnline !== -1, JSON.stringify(events))
  assert.ok(identityAt !== -1, JSON.stringify(events))
  // runtime 在 onStatus('online') 时会清 lastError；身份失败的 onError 必须在它之后
  // 才到，否则面板会显示「在线、无原因」而群消息其实全被丢。
  assert.ok(identityAt > lastOnline, `身份失败要在 online 之后才报: ${events.join(' | ')}`)
  assert.equal(events.filter(event => event.startsWith('error:')).length, 1)
  connection.stop()
})

// ── 端到端：飞书事件 → 路由 → 会话 → 答复回飞书 ────────────────────

/**
 * 一条绑定指向飞书行的路由装置：真的适配器 + 真的 router + 假 agent。
 *
 * 出站走的是真的 `im.message.create`（假 SDK 的记录），入站走的是真的
 * `EventDispatcher` 注册（`emit` 等于长连接推来一条事件）。
 */
  async function makeFeishuRig({ seeds, workspaceDir } = {}) {
  const state = createBridgeState({})
  state.loadPersisted({
    bindings: [seeds ?? {
      id: 'bind-fs',
      sessionId: SESSION,
      platform: 'feishu',
      appId: APP_ID,
      appSecret: APP_SECRET,
      prompt: '你是值班员。',
    }],
  })
    const agent = {
      id: SESSION,
      session: { header: { title: '巡检会话', ...(workspaceDir === undefined ? {} : { cwd: workspaceDir }) } },
    injected: [],
    followup(message) { this.injected.push(message) },
  }
  /** @type {any} */
  let connection
    const router = createRouter({
      state,
      log: quietLog,
      getBot: () => connection,
      ...(workspaceDir === undefined ? {} : {
        attachmentStore: createAttachmentStore({
          log: quietLog,
          // 与 runtime.js 的下载装配同形：把 attachmentStore 的入参交给这一行的连接。
          download: ({ url, aesKey, kind, name }) => connection.downloadFile(url, aesKey, { kind, name }),
        }),
      }),
      // 与 runtime.js 的装配一致：学到名字就写进绑定表（票表机制没变）。
    onLearnedName: (bindingId, name) => state.learnDisplayName(bindingId, name),
  })
  const { sdk, state: sdkState } = fakeFeishuSdk()
  connection = createFeishuConnection({
    credentials: { appId: APP_ID, appSecret: APP_SECRET },
    log: quietLog,
    sdk,
    hooks: { onMessage: (inbound, ctx) => router.handleInbound('bind-fs', inbound, ctx) },
  })
  await connection.start()
  router.attach('bind-fs', agent)
  return { state, agent, router, connection, sdkState, bindingId: 'bind-fs' }
}

/** 让这一轮跑完：认领 → 一段文本 → turn-stopping。 */
function finishTurn(router, agent, turn = 1) {
  router.handleAgentEvent('agent/inbox/claimed', { agent, message: agent.injected.at(-1), turn })
  router.handleAgentEvent('agent/assistant-stream', {
    agent,
    frame: { type: 'start', attemptId: 'a1', revision: 1, turn, step: 1 },
  })
  router.handleAgentEvent('agent/assistant-stream', {
    agent,
    frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, time: 1, chunk: { type: 'text-delta', index: 0, text: '结论：先清 /tmp。' } },
  })
  router.handleAgentEvent('agent/turn-stopping', { agent, turn, signal: new AbortController().signal })
}

test('a feishu group @ runs a whole turn and answers in the same chat', async () => {
  const rig = await makeFeishuRig()
  rig.sdkState.emit(groupMentionEvent())
  await flush()

  assert.equal(rig.agent.injected.length, 1)
  const text = rig.agent.injected[0].content[0].text
  // 注入文本与企微行同构：平台标识 + 群名 + 发送人 + 正文（占位符已剥）。
  assert.ok(text.includes('下面这条来自飞书群'), text)
  assert.ok(text.includes('磁盘满了怎么办'), text)
  assert.equal(text.includes('@_user_1'), false)
  assert.ok(text.includes('—— 群消息 ——'), text)
  // 名字从 mentions 直接学（AC-1/R1 的票表机制照旧）。
  assert.equal(rig.state.getBinding(rig.bindingId).displayName, '值班机器人')
  // 群格被第一条群消息认领。
  assert.equal(rig.state.getBinding(rig.bindingId).chatId, CHAT_ID)

  // 第一帧就是回执，而且已经发出去了（占住回复窗口，与企微同一个节奏）。
  assert.equal(rig.sdkState.created.length, 1)
  assert.equal(JSON.parse(rig.sdkState.created[0].data.content).text, '已收到，正在处理…')

  finishTurn(rig.router, rig.agent, 7)
  await flush()

  assert.equal(rig.sdkState.created.length, 2)
  const final = rig.sdkState.created.at(-1)
  assert.equal(final.data.receive_id, CHAT_ID, '答复必须回触发消息所在的那个 chat')
  assert.equal(JSON.parse(final.data.content).text, '结论：先清 /tmp。')
  // 去重键落进最近表（跨重启有效的那一份）。
  assert.deepEqual(rig.state.getBinding(rig.bindingId).recentMsgIds, ['om_dc13264520392913993dd051dabc1234'])
  rig.connection.stop()
})

test('a feishu p2p message gets in without any mention', async () => {
  const rig = await makeFeishuRig()
  rig.sdkState.emit(p2pEvent('在吗'))
  await flush()

  assert.equal(rig.agent.injected.length, 1)
  const text = rig.agent.injected[0].content[0].text
  assert.ok(text.includes('下面这条来自飞书这个单聊'), text)
  assert.ok(text.includes('—— 单聊消息 ——'), text)
  // 私聊格与群格分开记：p2p 写的是 senderId。
  assert.equal(rig.state.getBinding(rig.bindingId).senderId, OPEN_ID)
  rig.connection.stop()
})

test('@ a colleague never reaches the session, the chat, the ring or the display name (A)', async () => {
  const rig = await makeFeishuRig()
  // 先让这一行有名字、有群格、有一轮跑完的记录：不然后面的「没被改」看不出是谁的功劳。
  rig.sdkState.emit(groupMentionEvent())
  await flush()
  finishTurn(rig.router, rig.agent, 1)
  await flush()
  assert.equal(rig.state.getBinding(rig.bindingId).displayName, '值班机器人')
  assert.deepEqual(rig.state.getBinding(rig.bindingId).recentMsgIds, ['om_dc13264520392913993dd051dabc1234'])
  const injectedAfterHello = rig.agent.injected.length
  const createdAfterHello = rig.sdkState.created.length

  // A 号复现：群里 @ 了李四，不是机器人。
  rig.sdkState.emit(groupMentionSomeoneElseEvent())
  await flush()

  assert.equal(rig.agent.injected.length, injectedAfterHello, '不进会话')
  assert.equal(rig.sdkState.created.length, createdAfterHello, '不回消息（群里会看见一条莫名其妙的答复）')
  const binding = rig.state.getBinding(rig.bindingId)
  // 机器人名字不许被改成同事的名字（旧代码学成了「李四」）。
  assert.equal(binding.displayName, '值班机器人')
  assert.deepEqual({ ...binding.displayNameSeen }, { 值班机器人: 1 })
  // 台账里没有它：没跑过的消息本来就不该落盘，这里一并钉住。
  assert.deepEqual(binding.recentMsgIds, ['om_dc13264520392913993dd051dabc1234'])

  // 去重环也没被它占位：同一条 msgid 真的 @ 了机器人时必须还能进。
  // （这是「不占环」最直接的证据——环里留着它，这条就会被当成重复丢掉。）
  const sameIdMentioningBot = groupMentionSomeoneElseEvent()
  sameIdMentioningBot.event.message.content = JSON.stringify({ text: '@_user_1 帮我看下' })
  sameIdMentioningBot.event.message.mentions = [
    { key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: '值班机器人' },
  ]
  rig.sdkState.emit(sameIdMentioningBot)
  await flush()
  assert.equal(rig.agent.injected.length, injectedAfterHello + 1, '被过滤掉的那条不能去重环里占位')
  rig.connection.stop()
})

test('@ a colleague together with the bot gets in, and the learned name is the bot own (B)', async () => {
  const rig = await makeFeishuRig()
  rig.sdkState.emit(groupMultiMentionEvent())
  await flush()

  // 机器人确实在里面被 @ 了：这条要进。
  assert.equal(rig.agent.injected.length, 1)
  const text = rig.agent.injected[0].content[0].text
  assert.ok(text.includes('帮我看下这台机'), text)
  // 名字只认我自己那一条：同事排在最前面也不影响（旧代码学到「李四」）。
  assert.equal(rig.state.getBinding(rig.bindingId).displayName, '值班机器人')
  assert.deepEqual({ ...rig.state.getBinding(rig.bindingId).displayNameSeen }, { 值班机器人: 1 })
  rig.connection.stop()
})

test('a feishu group message without a mention never reaches the session, and is not "remembered"', async () => {
  const rig = await makeFeishuRig()
  rig.sdkState.emit(groupChitChatEvent())
  await flush()
  assert.equal(rig.agent.injected.length, 0, '没有 @ 的群消息不许进会话')
  assert.equal(rig.sdkState.created.length, 0, '也不该回话（群里会看见一条莫名其妙的回复）')

  // 去重环没被它占位：同一条 msgid 真的 @ 了我们时，必须还能进来。
  // （想验证「环里有没有」，最快的方式就是让同一条消息再走一遍。）
  const mentioned = groupChitChatEvent()
  mentioned.event.message.content = JSON.stringify({ text: '@_user_1 磁盘满了' })
  mentioned.event.message.mentions = [{ key: '@_user_1', id: { open_id: 'ou_bot_0001' }, name: '值班机器人' }]
  rig.sdkState.emit(mentioned)
  await flush()
  assert.equal(rig.agent.injected.length, 1, '被过滤掉的那条不能去重环里占位')
  rig.connection.stop()
})

  test('a still-unsupported feishu message type (post) is answered instead of silently dropped', async () => {
    const rig = await makeFeishuRig()
    const event = groupMentionEvent()
    event.event.message.message_id = 'om_post_unsupported_0001'
    event.event.message.message_type = 'post'
    event.event.message.content = JSON.stringify({ content: [[{ tag: 'text', text: '富文本' }]] })
    rig.sdkState.emit(event)
    await flush()

    assert.equal(rig.agent.injected.length, 0, 'post 还不处理：不产生轮次')
    assert.equal(rig.sdkState.created.length, 1, '但必须回一句，不许静默丢')
    assert.match(JSON.parse(rig.sdkState.created[0].data.content).text, /目前支持文本、图片、文件和视频消息/)
    rig.connection.stop()
  })

test('a feishu send that fails leaves the reason on the row instead of swallowing it (AC-3)', async () => {
  const rig = await makeFeishuRig()
  rig.sdkState.failWith = new Error('bot is not in the chat')
  rig.sdkState.emit(groupMentionEvent())
  await flush()

  // 消息没有丢：它照常进了会话、照常跑完这一轮。
  assert.equal(rig.agent.injected.length, 1)
  // 但「回不出去」必须看得见：面板那一行带着原因（否则群里没动静、日志没人看）。
  assert.match(String(rig.state.getBinding(rig.bindingId).lastError), /^回复失败：.*bot is not in the chat/)

  finishTurn(rig.router, rig.agent, 3)
  await flush()
  // 最后那句也失败：还是同一行红字，不会被悄悄清掉。
  assert.match(String(rig.state.getBinding(rig.bindingId).lastError), /^回复失败：/)
  rig.connection.stop()
})

test('a hung send lands on the row as a red line, not as silence (P0-2 + AC-3)', async (t) => {
  // 端到端那一步：`send()` 挂住 → 适配器的硬上限让它 reject → `router.reply` 的
  // catch 写 `markReplyFailed`。缺任何一环，群里没答复、面板一条红字都没有。
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const rig = await makeFeishuRig()
  rig.sdkState.createHangs = true
  rig.sdkState.emit(groupMentionEvent())
  await flushNow()
  // 先确认真的是「挂住」：一条消息都没发出去，也没有任何红字。
  assert.equal(rig.sdkState.created.length, 0)
  assert.equal(rig.state.getBinding(rig.bindingId).lastError, null)

  // 60 秒足够越过发送上限；单轮超时是 10 分钟，这条 tick 撞不到它。
  t.mock.timers.tick(60_000)
  await flushNow()
  assert.match(
    String(rig.state.getBinding(rig.bindingId).lastError),
    /^回复失败：发送超时：/,
    `面板要带着原因变红: ${rig.state.getBinding(rig.bindingId).lastError}`,
  )
  rig.connection.stop()
})

  test('a file the model wants to send to a feishu binding goes out as an image message', async () => {
    const rig = await makeFeishuRig()
    rig.sdkState.emit(groupMentionEvent())
    await flush()

    const { resolveWorkspaceFile } = await import('../lib/host/outbound.js')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-outbox-'))
    fs.writeFileSync(path.join(dir, 'chart.png'), 'png')
    try {
      const file = await resolveWorkspaceFile(dir, 'chart.png')
      const result = await rig.router.sendAttachment(rig.bindingId, file)
      assert.equal(result.kind, 'image')
      assert.equal(result.mediaId, 'img_out_1')
      assert.equal(rig.sdkState.imageUploads.length, 1)
      const message = rig.sdkState.created.at(-1)
      assert.equal(message.data.receive_id, CHAT_ID)
      assert.equal(message.data.msg_type, 'image')
      assert.deepEqual(JSON.parse(message.data.content), { image_key: 'img_out_1' })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      rig.connection.stop()
    }
  })

  test('a feishu push without a pending turn uses open_id for the private target, not chat_id', async () => {
    const rig = await makeFeishuRig({
      seeds: {
        id: 'bind-fs',
        sessionId: SESSION,
        platform: 'feishu',
        appId: APP_ID,
        appSecret: APP_SECRET,
        prompt: '你是值班员。',
        chatId: CHAT_ID,
        senderId: OPEN_ID,
      },
    })
    const { resolveWorkspaceFile } = await import('../lib/host/outbound.js')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-push-'))
    fs.writeFileSync(path.join(dir, 'chart.png'), 'png')
    try {
      // 没有任何 pending（例如用户在 DSH Web 直接让模型发文件）：resolvePushTarget
      // 按安全优先级给 senderId（open_id），不是群 chat_id。
      const file = await resolveWorkspaceFile(dir, 'chart.png')
      const result = await rig.router.sendAttachment(rig.bindingId, file)
      assert.equal(result.via, 'push')
      const message = rig.sdkState.created.at(-1)
      assert.equal(message.params.receive_id_type, 'open_id')
      assert.equal(message.data.receive_id, OPEN_ID)
      assert.equal(message.data.msg_type, 'image')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      rig.connection.stop()
    }
  })

  test('a feishu image becomes a workspace attachment and reaches the agent', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-in-att-'))
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n0sAAAAASUVORK5CYII=',
      'base64',
    )
    const rig = await makeFeishuRig({ workspaceDir: dir })
    rig.sdkState.resourceChunks = [png]
    try {
      rig.sdkState.emit(groupImageEvent())
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(rig.sdkState.resources.length, 1)
      assert.deepEqual(rig.sdkState.resources[0], {
        params: { type: 'image' },
        path: { message_id: 'om_image_0001', file_key: 'img_v3_02f0' },
      })
        const savedPath = path.join(dir, 'attachments', 'image-1.png')
      assert.equal(fs.existsSync(savedPath), true)
      assert.equal(fs.readFileSync(savedPath).equals(png), true)
      assert.equal(rig.agent.injected.length, 1)
        assert.match(rig.agent.injected[0].content[0].text, /\[附件已保存：attachments[\\/]image-1\.png\]/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      rig.connection.stop()
    }
  })

  test('a feishu file keeps its file_name when saved into the workspace', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-in-file-'))
    const rig = await makeFeishuRig({ workspaceDir: dir })
    rig.sdkState.resourceChunks = [Buffer.from('%PDF-1.4 feishu file')]
    try {
      rig.sdkState.emit(groupFileEvent())
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(rig.sdkState.resources[0].params.type, 'file')
      assert.deepEqual(rig.sdkState.resources[0].path, { message_id: 'om_file_0001', file_key: 'file_v3_02f0' })
      const savedPath = path.join(dir, 'attachments', '报告.pdf')
      assert.equal(fs.existsSync(savedPath), true)
      assert.equal(fs.readFileSync(savedPath, 'utf8'), '%PDF-1.4 feishu file')
      assert.equal(rig.agent.injected.length, 1)
        assert.match(rig.agent.injected[0].content[0].text, /\[附件已保存：attachments[\\/]报告\.pdf\]/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      rig.connection.stop()
    }
  })

  test('a feishu video is downloaded by file_key as a file resource and saved with its file_name', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-in-video-'))
    const rig = await makeFeishuRig({ workspaceDir: dir })
    const video = Buffer.from('fake feishu mp4 bytes')
    rig.sdkState.resourceChunks = [video]
    try {
      rig.sdkState.emit(groupVideoEvent())
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(rig.sdkState.resources.length, 1)
      assert.equal(rig.sdkState.resourceRequests[0].options.headers.Range, `bytes=0-${FEISHU_RANGE_CHUNK_BYTES - 1}`)
      assert.deepEqual(rig.sdkState.resources[0], {
        params: { type: 'file' },
        path: { message_id: 'om_video_0001', file_key: 'file_v3_video_02f0' },
      })
      const savedPath = path.join(dir, 'attachments', '演示视频.mp4')
      assert.equal(fs.existsSync(savedPath), true)
      assert.equal(fs.readFileSync(savedPath).equals(video), true)
      assert.equal(rig.agent.injected.length, 1)
      assert.match(rig.agent.injected[0].content[0].text, /\[附件已保存：attachments[\\/]演示视频\.mp4\]/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      rig.connection.stop()
    }
  })
