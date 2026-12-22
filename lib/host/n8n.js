/**
 * n8n 网口：让 n8n 把一封邮件交给「那个会话」，再把这一轮的答复拿回去。
 *
 * 为什么要单独一个模块：桥的 router 是为「企微入站 → 会话 → 回企微」这条链写的，
 * 它的每一轮都绑在一个企微回调帧上（`replyStream` 要靠 `req_id`）。n8n 这条链
 * 没有帧，答复要顺着 HTTP 响应回去。两条链共用同一个会话和同一套注入方式
 * （`buildInjectedMessage` + `followup`），只是**答复的出口不同**。
 *
 * 所以这里只做三件事：
 *   1. 把 n8n 给的文本注入绑定的那个会话（不是新会话）；
 *   2. 用 `agent/inbox/claimed` 认领这一轮的 turn，收 `text-delta` 直到 `turn-stopping`；
 *   3. 把收齐的文本作为 HTTP 响应还给 n8n。
 *
 * 同一时刻只允许一轮 n8n 判定（n8n 本来就是串行的）；撞了就 429，让它重试，
 * 而不是把两条判定搅在一起。
 */
import { randomUUID } from 'node:crypto'

import { buildInjectedMessage, readBridgeSource } from './message.js'
import { resolvePushTarget } from './state.js'

/** 注入消息的 source.chatId：和企微的 chatid 不会撞，也方便在日志里认出来。 */
const N8N_CHAT_ID = 'n8n'

const DEFAULT_TIMEOUT_MS = 180_000

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', Buffer.byteLength(text))
  res.end(text)
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<any>}
 */
function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > 256 * 1024) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('error', reject)
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(new Error(`invalid JSON body: ${error && error.message || error}`))
      }
    })
  })
}

/** 把 OpenAI 形状的请求拆成「规则」和「正文」两段。 */
function partsFromOpenAiBody(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  let system = ''
  let user = ''
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    const content = message.content
    let text = ''
    if (typeof content === 'string') text = content
    else if (Array.isArray(content)) {
      text = content
        .filter(part => part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
        .map(part => part.text)
        .join('\n')
    }
    if (text === '') continue
    if (message.role === 'system') system = text
    // 只留最后一条 user：n8n 那条链一封邮件一个请求，没有多轮。
    if (message.role === 'user') user = text
  }
  return { system, user }
}

/**
 * 拼成真正投进会话的那段话。
 *
 * 为什么要带上 system：n8n 的 `ai_body` 是 `{messages:[{system: 分诊规则},{user: 邮件}]}`，
 * 而这个网口只把文本投进会话 —— 只取 user 就等于把规则扔了，会话只能凭印象判。
 * 规则跟着每封邮件走一遍，会话是「此刻按这套规则判这一封」，而不是「记得我是分诊助手」。
 */
function composeInjectedText({ system, user }) {
  const mail = String(user || '').trim()
  if (system.trim() === '') return mail
  return `【分诊规则】\n${system.trim()}\n\n【新到的一封邮件】\n${mail}\n\n请只输出 JSON。`
}

/**
 * @param {object} options
 * @param {any} options.ctx - host Context（`on` / `webServer` / `effect`）
 * @param {{ info: Function, warn: Function }} options.log
 * @param {(sessionId: string) => Promise<any>} options.resolveAgent
 * @param {(bindingId: string) => any} options.getBot
 * @param {() => any} options.bindingFor - 返回 n8n 要用的那条绑定
 * @param {() => string} options.readToken - 每次读一次，改 token 不用重启
 */
export function createN8nPort({ ctx, log, resolveAgent, getBot, bindingFor, readToken }) {
  /** 唯一在飞的一轮判定 */
  let current = null

  const info = message => {
    try { log.info(message) } catch { /* 日志不许成为故障点 */ }
  }
  const warn = message => {
    try { log.warn(message) } catch { /* ditto */ }
  }

  /** @param {any} pending */
  function finish(pending, outcome) {
    if (current === pending) current = null
    if (pending.timer !== null) {
      clearTimeout(pending.timer)
      pending.timer = null
    }
    try {
      if (outcome.error !== undefined) pending.reject(outcome.error)
      else pending.resolve(outcome.text)
    } catch {
      // 调用方已经超时走了；resolve/reject 是幂等的，抛不出来也要吞掉。
    }
  }

  /**
   * 一个 agent 事件只用 turn / attemptId 定位到在飞的那一轮。
   *
   * @param {string} name
   * @param {any} payload
   */
  function handleEvent(name, payload) {
    const pending = current
    if (pending === null) return
    const agent = payload?.agent
    if (agent === undefined || agent === null) return

    if (name === 'agent/inbox/claimed') {
      const source = readBridgeSource(payload.message)
      if (source === null || source.msgid !== pending.msgid) return
      pending.turn = payload.turn
      return
    }

    if (name === 'agent/assistant-stream') {
      const frame = payload.frame
      if (frame === null || typeof frame !== 'object') return
      if (frame.type === 'start') {
        if (pending.turn !== null && frame.turn !== pending.turn) return
        pending.attempts.push({ attemptId: frame.attemptId, text: '' })
        return
      }
      if (frame.type === 'chunk') {
        const chunk = frame.chunk
        if (chunk?.type !== 'text-delta' || typeof chunk.text !== 'string') return
        const attempt = pending.attempts.find(item => item.attemptId === frame.attemptId)
        if (attempt === undefined) return
        attempt.text += chunk.text
        return
      }
      return
    }

    if (name === 'agent/turn-stopping') {
      if (pending.turn === null || payload.turn !== pending.turn) return
      // 一轮可能试了多次模型：取最后一次有文字的，和企微回包同一套规则。
      let text = ''
      for (let i = pending.attempts.length - 1; i >= 0; i -= 1) {
        if (pending.attempts[i].text.trim() !== '') {
          text = pending.attempts[i].text
          break
        }
      }
      finish(pending, { text })
      return
    }

    if (name === 'agent/error') {
      if (pending.turn === null || payload.turn !== pending.turn) return
      const error = payload.error
      finish(pending, { error: error instanceof Error ? error : new Error(String(error && error.message || error)) })
      return
    }

    if (name === 'agent/status') {
      if (payload.status !== 'idle' || pending.turn === null) return
      // 兜底：没有 turn-stopping 的轮次不能把 n8n 挂到超时。
      let text = ''
      for (let i = pending.attempts.length - 1; i >= 0; i -= 1) {
        if (pending.attempts[i].text.trim() !== '') {
          text = pending.attempts[i].text
          break
        }
      }
      finish(pending, { text })
    }
  }

  /**
   * 把一段文本交给会话，等它这一轮说完。
   *
   * @param {any} binding
   * @param {string} text
   * @param {number} [timeoutMs]
   * @returns {Promise<string>}
   */
  async function ask(binding, text, timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (current !== null) {
      throw Object.assign(new Error('上一封还没判完，稍后重试'), { status: 429 })
    }

    const agent = await resolveAgent(binding.sessionId)
    if (agent === undefined || agent === null) {
      throw Object.assign(new Error(`会话 ${binding.sessionId} 不可用`), { status: 503 })
    }

    const msgid = `n8n-${randomUUID()}`
    return new Promise((resolve, reject) => {
      const pending = {
        msgid,
        turn: null,
        attempts: [],
        timer: null,
        resolve,
        reject,
        startedAt: Date.now(),
      }
      pending.timer = setTimeout(() => {
        warn(`n8n: ${msgid} 判定超时（${Math.round(timeoutMs / 1000)}s）`)
        finish(pending, { error: Object.assign(new Error('判定超时'), { status: 504 }) })
      }, timeoutMs)
      if (typeof pending.timer.unref === 'function') pending.timer.unref()
      current = pending

      try {
        agent.followup(buildInjectedMessage({
          text,
          bindingId: binding.id,
          msgid,
          chatId: N8N_CHAT_ID,
        }))
        info(`n8n: injected ${msgid} (${text.length} chars)`)
      } catch (error) {
        finish(pending, { error })
      }
    })
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @returns {Promise<string>}
   */
  function tokenOf(req) {
    const header = req.headers.authorization
    if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
      return header.slice(7).trim()
    }
    // n8n 那边已经有 `问答入口 Token`（X-Ask-Token）这个凭据，网口直接认它，
    // 免得再让人去 UI 里新建一个 httpHeaderAuth。
    const ask = req.headers['x-ask-token']
    if (typeof ask === 'string' && ask.trim() !== '') return ask.trim()
    return ''
  }

  const EVENTS = [
    'agent/inbox/claimed',
    'agent/assistant-stream',
    'agent/turn-stopping',
    'agent/error',
    'agent/status',
  ]

  function mount() {
    const disposers = []

    for (const name of EVENTS) {
      disposers.push(ctx.effect(() => {
        const off = ctx.on(name, payload => {
          try {
            handleEvent(name, payload)
          } catch (error) {
            warn(`n8n: ${name} handler failed: ${error && error.message || error}`)
          }
        })
        return typeof off === 'function' ? off : () => {}
      }, `wecom-bridge: n8n ${name}`))
    }

    const guard = (req, body) => {
      const expected = readToken()
      if (expected === '') return '服务端没有配置 token'
      const given = tokenOf(req) || String(body?.token || '')
      if (given === '' || given !== expected) return 'token 不对'
      return ''
    }

    const routes = [
      {
        path: '/api-wecom-bridge/n8n/mail',
        async handle(req, res) {
          const body = await readJson(req)
          const denied = guard(req, body)
          if (denied !== '') {
            sendJson(res, 403, { ok: false, error: denied })
            return
          }
          const binding = bindingFor()
          if (binding === undefined || binding === null) {
            sendJson(res, 503, { ok: false, error: '没有可用的绑定' })
            return
          }
          const parts = partsFromOpenAiBody(body)
          const explicit = typeof body?.text === 'string' && body.text.trim() !== ''
          const text = (explicit ? String(body.text) : composeInjectedText(parts)).trim()
          if (text === '') {
            sendJson(res, 400, { ok: false, error: 'text 为空' })
            return
          }
          const content = await ask(binding, text)
          // 同时带 OpenAI 形状与直白字段：n8n 那边既可按现成节点解析，也可直接取 content。
          sendJson(res, 200, {
            ok: true,
            content,
            choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          })
        },
      },
      {
        path: '/api-wecom-bridge/n8n/push',
        async handle(req, res) {
          const body = await readJson(req)
          const denied = guard(req, body)
          if (denied !== '') {
            sendJson(res, 403, { ok: false, error: denied })
            return
          }
          const binding = bindingFor()
          if (binding === undefined || binding === null) {
            sendJson(res, 503, { ok: false, error: '没有可用的绑定' })
            return
          }
          // 目标链：显式 `body.chatId`（n8n 可以指定收件人）→ **私聊格 → 群格**。
          // 顺序与 router 的主动发文件同源（`resolvePushTarget`），私聊优先：群是
          // 公开场合，把邮件分诊结果推进群不可撤回（2026-12-05 复核 F3）。
            // 这是**生产在跑的路径**（例如 n8n push 到私聊）：老单聊行的
          // `chatId` 迁移后变成 `null`，全靠 `senderId` 兜住，断了就是静默失联。
          // 两格都空才算「还没认人」。
          const chatId = String(body?.chatId || resolvePushTarget(binding, null))
          if (chatId === '') {
            sendJson(res, 409, { ok: false, error: '这个绑定还没认人：先在群里 @ 一次，或给机器人发一条单聊消息' })
            return
          }
          const markdown = String(body?.markdown || body?.text || '')
          if (markdown.trim() === '') {
            sendJson(res, 400, { ok: false, error: 'markdown 为空' })
            return
          }
          const bot = getBot(binding.id)
          if (bot === undefined || bot === null) {
            sendJson(res, 503, { ok: false, error: '机器人连接还没起来' })
            return
          }
          const started = Date.now()
          try {
            const ack = await bot.sendMessage(chatId, { msgtype: 'markdown', markdown: { content: markdown } })
            const ackBody = (ack && ack.body) || {}
            const code = typeof ackBody.errcode === 'number' ? ackBody.errcode : null
            // 企微 aibot 成功的回执是空 body：只有失败才带 errcode。
            const ok = code === null || code === 0
            info(`n8n push -> ${chatId} ${Date.now() - started}ms errcode=${code} ${ok ? '(空回执=成功)' : ackBody.errmsg || ''}`)
            sendJson(res, ok ? 200 : 502, { ok, errcode: code, errmsg: ackBody.errmsg || '' })
          } catch (error) {
            warn(`n8n push 失败：${error && error.message || error}`)
            sendJson(res, 502, { ok: false, error: String(error && error.message || error) })
          }
        },
      },
    ]

    for (const route of routes) {
      disposers.push(ctx.webServer.register({
        kind: 'exact',
        // DSH 0.3 缺省要求宿主登录凭据；这两条口由外部 n8n 用
        // Authorization Bearer / X-Ask-Token 调，下面的 guard 自己校验，
        // 必须显式匿名，否则请求到不了 handler。
        auth: 'anonymous',
        path: route.path,
        handler: (req, res) => {
          void (async () => {
            try {
              if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST') {
                sendJson(res, 405, { ok: false, error: 'method not allowed' })
                return
              }
              if (req.method === 'GET' || req.method === 'HEAD') {
                sendJson(res, 405, { ok: false, error: 'use POST' })
                return
              }
              await route.handle(req, res)
            } catch (error) {
              const status = Number.isInteger(error && error.status) ? error.status : 500
              sendJson(res, status, { ok: false, error: String(error && error.message || error) })
            }
          })()
        },
      }))
    }

    return () => {
      for (const dispose of disposers.reverse()) {
        try { dispose() } catch { /* 卸载不许抛 */ }
      }
      if (current !== null) {
        finish(current, { error: new Error('网口已卸载') })
      }
    }
  }

  return { mount, ask, handleEvent, busy: () => current !== null }
}
