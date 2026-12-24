import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import { createBridgeState } from '../lib/host/state.js'
import { createRouter } from '../lib/host/router.js'

const WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), 'wecom-bridge-mail-whitelist-'))
after(() => fs.rmSync(WORKSPACE, { recursive: true, force: true }))

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

function mailBinding(id, email, sessionId) {
  return { id, sessionId, platform: 'mail', email, password: 'pw', prompt: 'p' }
}

function mailInbound(overrides = {}) {
  return {
    msgid: '<m1@example.test>',
    chatId: 'sender@example.test',
    senderId: 'sender@example.test',
    chatType: 'single',
    mentionsBot: true,
    text: '主题：测试\n\n请处理这个任务',
    nameCandidate: '',
    msgtype: 'text',
    quoteText: '',
    attachments: [],
    chatName: '测试',
    ...overrides,
  }
}

function makeRig(bindings) {
  const state = createBridgeState({ bindings })
  const warnings = []
  const replies = []
  const router = createRouter({
    state,
    log: { info() {}, warn(message) { warnings.push(String(message)) } },
    getBot: () => ({ send: async (content, ctx) => { replies.push({ content, ctx }); return {} } }),
  })
  const agents = new Map()
  for (const binding of state.listBindings()) {
    if (binding.platform !== 'mail') continue
    const agent = {
      id: binding.sessionId,
      session: { header: { cwd: WORKSPACE, title: binding.sessionId } },
      injected: [],
      followup(message) { this.injected.push(message) },
    }
    agents.set(binding.id, agent)
    router.attach(binding.id, agent)
  }
  return { state, router, agents, warnings, replies }
}

test('mail whitelist: a sender that is a currently bound mail asset can reach the session', async () => {
  const rig = makeRig([
    mailBinding('bind-inbox', 'inbox@example.test', 's-inbox'),
    mailBinding('bind-peer', 'peer@example.test', 's-peer'),
  ])
  try {
    rig.router.handleInbound('bind-inbox', mailInbound({ senderId: '  PEER@Example.Test  ' }), {})
    await flush()
    assert.equal(rig.agents.get('bind-inbox').injected.length, 1)
    assert.equal(rig.state.getBinding('bind-inbox').state, 'active')
  } finally {
    rig.router.dispose()
  }
})

test('mail whitelist: an address that is not a currently bound mail asset is dropped without a reply', async () => {
  const rig = makeRig([mailBinding('bind-inbox', 'inbox@example.test', 's-inbox')])
  try {
    rig.router.handleInbound('bind-inbox', mailInbound({ msgid: '<m1@example.test>', senderId: 'stranger@example.test' }), {})
    rig.router.handleInbound('bind-inbox', mailInbound({ msgid: '<m2@example.test>', senderId: 'inbox@example.test.evil.test' }), {})
    rig.router.handleInbound('bind-inbox', mailInbound({ msgid: '<m3@example.test>', senderId: '' }), {})
    await flush()
    assert.equal(rig.agents.get('bind-inbox').injected.length, 0)
    assert.equal(rig.replies.length, 0)
    assert.equal(rig.state.getBinding('bind-inbox').state, 'awaiting_chat')
    assert.equal(rig.warnings.filter(line => line.includes('mail sender') && line.includes('dropped')).length, 3)
  } finally {
    rig.router.dispose()
  }
})

test('mail whitelist: a blocked message does not consume its dedupe key', async () => {
  const rig = makeRig([mailBinding('bind-inbox', 'inbox@example.test', 's-inbox')])
  try {
    rig.router.handleInbound('bind-inbox', mailInbound({ senderId: 'peer@example.test' }), {})
    await flush()
    assert.equal(rig.agents.get('bind-inbox').injected.length, 0)

    rig.state.addBinding(mailBinding('bind-peer', 'peer@example.test', 's-peer'))
    rig.router.handleInbound('bind-inbox', mailInbound({ senderId: 'peer@example.test' }), {})
    await flush()
    assert.equal(rig.agents.get('bind-inbox').injected.length, 1)
  } finally {
    rig.router.dispose()
  }
})

test('mail whitelist: unbinding an asset revokes its address immediately', async () => {
  const rig = makeRig([
    mailBinding('bind-inbox', 'inbox@example.test', 's-inbox'),
    mailBinding('bind-peer', 'peer@example.test', 's-peer'),
  ])
  try {
    rig.router.handleInbound('bind-inbox', mailInbound({ msgid: '<m1@example.test>', senderId: 'peer@example.test' }), {})
    await flush()
    assert.equal(rig.agents.get('bind-inbox').injected.length, 1)

    rig.state.removeBinding('bind-peer')
    rig.router.handleInbound('bind-inbox', mailInbound({ msgid: '<m2@example.test>', senderId: 'peer@example.test' }), {})
    await flush()
    assert.equal(rig.agents.get('bind-inbox').injected.length, 1)
    assert.ok(rig.warnings.some(line => line.includes('mail sender') && line.includes('dropped')))

    // Settle the first turn so a re-bound sender would really reach injection.
    const agent = rig.agents.get('bind-inbox')
    rig.router.handleAgentEvent('agent/inbox/claimed', { agent, message: agent.injected[0], turn: 1 })
    rig.router.handleAgentEvent('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal })
    await flush()

    rig.state.addBinding(mailBinding('bind-peer', 'peer@example.test', 's-peer'))
    rig.router.handleInbound('bind-inbox', mailInbound({ msgid: '<m3@example.test>', senderId: 'peer@example.test' }), {})
    await flush()
    assert.equal(agent.injected.length, 2)
  } finally {
    rig.router.dispose()
  }
})
