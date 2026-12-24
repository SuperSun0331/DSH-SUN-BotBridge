/**
 * Mail (IMAP + SMTP) platform adapter.
 *
 * A mailbox is a connector just like a bot: one connection polls its INBOX and
 * feeds new messages into the same router; replies go out over SMTP to the
 * sender.  The polling interval is deliberately conservative (60s, configurable
 * per connection through `options.pollMs`) so a repository with dozens of
 * mailboxes does not talk to the mail server continuously.
 */
import { ImapFlow } from 'imapflow'
import { simpleParser } from 'mailparser'
import * as nodemailer from 'nodemailer'
import fs from 'node:fs'
import path from 'node:path'

export const MAIL_POLL_MS = 60_000
export const MAIL_SUBJECT_MAX = 200

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function dayKey(now = Date.now()) {
  const d = new Date(now)
  const pad = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function isTrue(value) {
  return value === true || value === 'true' || value === '1'
}

function parseAddressList(value) {
  if (Array.isArray(value)) return value
  return value && Array.isArray(value.value) ? value.value : []
}

function attachmentContent(att) {
  return Buffer.isBuffer(att?.content) ? att.content : Buffer.from(String(att?.content || ''))
}

/**
 * @param {any} credentials - flat fields derived from a mail asset
 * @param {{ hooks?: any, log?: any, sdk?: any, options?: any }} [env]
 */
export function createMailConnection({ credentials, hooks = {}, log, sdk = {}, options = {} } = {}) {
  const email = text(credentials?.email)
  const password = text(credentials?.password)
  const imapHost = text(credentials?.imapHost) || 'imap.feishu.cn'
  const imapPort = Number(credentials?.imapPort) || 993
  const imapSecurity = text(credentials?.imapSecurity) || 'SSL/TLS'
  const smtpHost = text(credentials?.smtpHost) || 'smtp.feishu.cn'
  const smtpPortSsl = Number(credentials?.smtpPortSsl) || 465
  const smtpPortStarttls = Number(credentials?.smtpPortStarttls) || 587
  const dailySendLimit = Number(credentials?.dailySendLimit) || 100
  const pollMs = Number(options?.pollMs) > 0 ? Number(options.pollMs) : MAIL_POLL_MS
  const quotaFile = typeof options?.quotaFile === 'string' && options.quotaFile !== '' ? options.quotaFile : ''

  const ImapFlowCtor = sdk?.ImapFlow ?? ImapFlow
  const parse = sdk?.simpleParser ?? simpleParser
  const mailer = sdk?.createTransport ? { createTransport: sdk.createTransport } : nodemailer

  let status = 'offline'
  let stopped = false
  let timer = null
  let polling = false
  let baselineUid = null
  let quotaDay = dayKey()
  let quotaSent = 0
  if (quotaFile !== '') {
    try {
      const saved = JSON.parse(fs.readFileSync(quotaFile, 'utf8'))?.[email]
      if (saved && saved.day === quotaDay) quotaSent = Number(saved.sent) || 0
    } catch { /* first send creates the counter file */ }
  }
  const pendingAttachments = new Map()
  let attachmentSeq = 0

  const setStatus = next => {
    if (status === next) return
    status = next
    try { hooks.onStatus?.(next) } catch { /* callback must not break polling */ }
  }

  function errorOf(error) {
    return String(error && error.message || error)
  }

  function saveQuota() {
    if (quotaFile === '') return
    try {
      let all = {}
      try { all = JSON.parse(fs.readFileSync(quotaFile, 'utf8')) || {} } catch { /* new file */ }
      all[email] = { day: quotaDay, sent: quotaSent }
      fs.mkdirSync(path.dirname(quotaFile), { recursive: true })
      fs.writeFileSync(quotaFile, JSON.stringify(all), { encoding: 'utf8', mode: 0o600 })
    } catch (error) {
      log?.warn?.(`mail ${email}: quota persist failed: ${errorOf(error)}`)
    }
  }

  function inboundOf(parsed, uid) {
    const from = parseAddressList(parsed?.from)[0] || {}
    const sender = text(from.address) || text(parsed?.sender?.value?.[0]?.address) || ''
    const subject = text(parsed?.subject) || '(无主题)'
    const rawText = typeof parsed?.text === 'string' ? parsed.text : ''
    const body = rawText.trim() || String(parsed?.html || '').replace(/<[^>]+>/g, ' ').trim()
    const attachments = []
    for (const att of Array.isArray(parsed?.attachments) ? parsed.attachments : []) {
      const token = `mail-att:${uid}:${attachmentSeq++}`
      pendingAttachments.set(token, { buffer: attachmentContent(att), filename: text(att?.filename) || 'attachment' })
      attachments.push({
        kind: String(att?.contentType || '').startsWith('image/') ? 'image' : 'file',
        url: token,
        name: text(att?.filename) || 'attachment',
        size: Number(att?.size) || undefined,
      })
    }
    return {
      msgid: text(parsed?.messageId) || `mail:${uid}`,
      chatId: sender,
      senderId: sender,
      chatType: 'single',
      mentionsBot: true,
      text: `主题：${subject}\n\n${body}`.trim(),
      nameCandidate: '',
      msgtype: 'text',
      quoteText: '',
      attachments,
      chatName: subject.slice(0, MAIL_SUBJECT_MAX),
      mail: {
        uid,
        messageId: text(parsed?.messageId),
        subject,
        references: parsed?.references,
      },
    }
  }

  async function pollOnce() {
    if (polling || stopped) return
    polling = true
    let client
    let lock
    try {
      client = new ImapFlowCtor({
        host: imapHost,
        port: imapPort,
        secure: !/starttls|none/i.test(imapSecurity),
        auth: { user: email, pass: password },
        logger: false,
        socketTimeout: 30_000,
      })
      await client.connect()
      lock = await client.getMailboxLock('INBOX')
      const box = client.mailbox || {}
      if (baselineUid === null) {
        // First successful poll: do not flood a new binding with historical mail.
        baselineUid = Math.max(0, Number(box.uidNext || 1) - 1)
        setStatus('online')
        return
      }
      const start = baselineUid + 1
      const fetchOptions = { uid: true }
      for await (const message of client.fetch(`${start}:*`, { uid: true, source: true }, fetchOptions)) {
        const uid = Number(message?.uid)
        if (!Number.isFinite(uid) || uid <= baselineUid) continue
        baselineUid = Math.max(baselineUid, uid)
        if (stopped) break
        try {
          const parsed = await parse(message.source)
          const inbound = inboundOf(parsed, uid)
          if (inbound.senderId === '') continue
          try {
            hooks.onMessage?.(inbound, {
              channel: 'mail',
              to: inbound.senderId,
              subject: inbound.chatName,
              messageId: inbound.mail.messageId,
              references: inbound.mail.references,
            })
          } catch (error) {
            log?.warn?.(`mail ${email}: inbound handler failed: ${errorOf(error)}`)
          }
        } catch (error) {
          log?.warn?.(`mail ${email}: message ${uid} parse failed: ${errorOf(error)}`)
        }
      }
      setStatus('online')
    } catch (error) {
      setStatus('offline')
      try { hooks.onError?.(error) } catch { /* ditto */ }
      log?.warn?.(`mail ${email}: poll failed: ${errorOf(error)}`)
    } finally {
      try { lock?.release?.() } catch {}
      try { await client?.logout?.() } catch {}
      polling = false
    }
  }

  function schedule() {
    if (stopped) return
    timer = setTimeout(() => { void pollOnce().finally(schedule) }, pollMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  async function send(content, ctx = {}) {
    // The router acknowledges every turn with a non-final text.  That is a chat
    // convention (streaming on WeCom); for mail it would send a second email.
    if (ctx?.finish === false && typeof content === 'string') return { skipped: true }

    const to = text(ctx?.to) || text(ctx?.target) || text(ctx?.replyTo)
    if (to === '') throw new Error('邮件缺少收件人')
    const today = dayKey()
    if (today !== quotaDay) { quotaDay = today; quotaSent = 0 }
    if (quotaSent >= dailySendLimit) throw new Error(`今日发信额度已用完（${dailySendLimit} 封）`)

    const rawSubject = text(ctx?.subject)
    const subject = /^re:/i.test(rawSubject) ? rawSubject : `Re: ${rawSubject || '(无主题)'}`
    const message = {
      from: { name: text(ctx?.fromName) || email, address: email },
      to,
      subject,
      ...(ctx?.messageId ? { inReplyTo: ctx.messageId } : {}),
      ...(ctx?.messageId ? { references: [].concat(ctx.references || [], [ctx.messageId]).filter(Boolean).join(' ') } : {}),
    }
    if (typeof content === 'string') {
      message.text = content
    } else if (content && content.kind === 'file') {
      message.text = ''
      message.attachments = [{ filename: content.name || 'attachment', content: content.buffer }]
    } else {
      message.text = String(content ?? '')
    }
    const port = smtpPortSsl ? smtpPortSsl : smtpPortStarttls
    const transport = mailer.createTransport({
      host: smtpHost,
      port,
      secure: Boolean(smtpPortSsl),
      auth: { user: email, pass: password },
      ...(smtpPortSsl ? {} : { requireTLS: true }),
    })
    try {
      const info = await transport.sendMail(message)
      quotaSent += 1
      saveQuota()
      return { mediaId: text(info?.messageId), via: ctx?.hasFrame || ctx?.to ? 'reply' : 'push' }
    } finally {
      try { transport.close?.() } catch {}
    }
  }

  return {
    platform: 'mail',
    start() {
      if (stopped) return
      void pollOnce().finally(schedule)
    },
    stop() {
      stopped = true
      if (timer !== null) { clearTimeout(timer); timer = null }
    },
    getStatus() { return status },
    send,
    async downloadFile(ref) {
      const found = pendingAttachments.get(String(ref || ''))
      if (found === undefined) throw new Error('邮件附件已过期或不存在')
      return { buffer: found.buffer, filename: found.filename }
    },
    getUsage() { return { day: quotaDay, sent: quotaSent, limit: dailySendLimit } },
  }
}

export { isTrue }
