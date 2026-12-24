import assert from 'node:assert/strict'
import test from 'node:test'

import {
  SKILL_NAME,
  createSkillProvider,
  readBundledSkill,
  registerBundledSkillProvider,
} from '../lib/host/skills.js'

test('bundled bridge guide skill parses and covers the asset/mail usage', () => {
  const skill = readBundledSkill()
  assert.equal(skill.name, SKILL_NAME)
  assert.match(skill.description, /机器人桥/)
  assert.match(skill.content, /从仓库绑定/)
  assert.match(skill.content, /mail/i)
  assert.match(skill.content, /dailySendLimit/)
})

test('skill provider lists and loads the bundled guide', async () => {
  const provider = createSkillProvider()
  const listed = await provider.list()
  assert.equal(listed.complete, true)
  assert.equal(listed.candidates.length, 1)
  assert.equal(listed.candidates[0].name, SKILL_NAME)
  const loaded = await provider.get(listed.candidates[0])
  assert.equal(loaded.name, SKILL_NAME)
  assert.match(loaded.content, /机器人桥/)
})

test('registerBundledSkillProvider uses the optional skills service via reflect', () => {
  let captured = null
  let disposed = false
  const ctx = {
    reflect: {
      get: name => (name === 'skills'
        ? { registerProvider: factory => { captured = factory(); return () => { disposed = true } } }
        : undefined),
    },
  }
  const dispose = registerBundledSkillProvider(ctx)
  assert.equal(typeof dispose, 'function')
  assert.equal(typeof captured.list, 'function')
  assert.equal(typeof captured.get, 'function')
  dispose()
  assert.equal(disposed, true)
})

test('registerBundledSkillProvider is a no-op on a host without skills', () => {
  const dispose = registerBundledSkillProvider({ reflect: { get: () => undefined } })
  assert.equal(typeof dispose, 'function')
  dispose()
})
