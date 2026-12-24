import assert from 'node:assert/strict'
import test from 'node:test'

import { createMailConnection } from '../lib/host/platform/mail.js'

function fakeMailSdk({ messages = [], parsed = {} } = {}) {
  const state = { sessions: 0, fetchCalls: 0, transports: [] }
  class FakeImapFlow {
    constructor() { this.mailbox = { uidNext: 1 }; this.messages = messages }
    async connect() { state.sessions += 1 }
    async getMailboxLock() { return { release() {} } }
    async *fetch(range, query, options) {
      state.fetchCalls += 1
      for (const m of this.messages) yield m
    }
    async logout() {}
  }
  const simpleParser = async source => ({ ...parsed, ...JSON.parse(String(source || '{}')) })
  const createTransport = options => {
    const calls = []
    const transport = { options, calls, async sendMail(message) { calls.push(message); return { messageId: '<sent@example.test>' } }, close() {} }
    state.transports.push(transport)
    return transport
  }
  return { sdk: { ImapFlow: FakeImapFlow, simpleParser, createTransport }, state }
}

test('mail connection: start exposes status, sends text and enforces daily send limit', async () => {
  const { sdk, state } = fakeMailSdk()
  const conn = createMailConnection({
    credentials: { email: 'me@example.test', password: 'pw', dailySendLimit: 2 },
    sdk,
    options: { pollMs: 10_000 },
  })
  assert.equal(conn.getStatus(), 'offline')
  conn.start()
  await new Promise(r => setTimeout(r, 20))
  assert.equal(conn.getStatus(), 'online')
  assert.equal(state.sessions >= 1, true)

  const sent = await conn.send('hello reply', { to: 'you@example.test', subject: 'Re: Hi', messageId: '<m1@example.test>' })
  assert.equal(sent.via, 'reply')
  assert.equal(state.transports.length, 1)
  assert.equal(state.transports[0].calls[0].to, 'you@example.test')
  assert.match(state.transports[0].calls[0].subject, /^Re: /)
  assert.equal(state.transports[0].calls[0].text, 'hello reply')

  await conn.send('second', { to: 'you@example.test', subject: 'x' })
  await assert.rejects(() => conn.send('third', { to: 'you@example.test', subject: 'x' }), /今日发信额度已用完/)
  conn.stop()
})

test('mail connection: an inbound mail becomes the normal router inbound shape with attachments', async () => {
  const messages = [{ uid: 1, source: '' }]
  const { sdk } = fakeMailSdk({ messages, parsed: {
    messageId: '<in-1@example.test>', subject: 'Question', text: 'body text',
    from: { value: [{ address: 'from@example.test' }] },
    attachments: [{ filename: 'a.txt', contentType: 'text/plain', content: Buffer.from('abc') }],
  } })
  const got = []
  const conn = createMailConnection({
    credentials: { email: 'me@example.test', password: 'pw' },
    sdk,
    hooks: { onMessage: (inbound, ctx) => got.push({ inbound, ctx }) },
    options: { pollMs: 10 },
  })
  conn.start()
  await new Promise(r => setTimeout(r, 50))
  assert.equal(got.length, 1)
  const { inbound, ctx } = got[0]
  assert.equal(inbound.msgid, '<in-1@example.test>')
  assert.equal(inbound.senderId, 'from@example.test')
  assert.equal(inbound.chatType, 'single')
  assert.equal(inbound.mentionsBot, true)
  assert.match(inbound.text, /Question/)
  assert.equal(inbound.attachments.length, 1)
  assert.equal(inbound.attachments[0].name, 'a.txt')
  assert.equal(ctx.to, 'from@example.test')
  const file = await conn.downloadFile(inbound.attachments[0].url)
  assert.equal(file.buffer.toString(), 'abc')
  conn.stop()
})

test('mail connection: non-final router ACK is not turned into an email', async () => {
  const { sdk, state } = fakeMailSdk()
  const conn = createMailConnection({ credentials: { email: 'me@example.test', password: 'pw' }, sdk })
  const result = await conn.send('已收到，正在处理…', { to: 'you@example.test', subject: 'x', finish: false })
  assert.equal(result.skipped, true)
  assert.equal(state.transports.length, 0)
})
