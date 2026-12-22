/**
 * Mint the user message the bridge injects into a bound session.
 *
 * The host's own `createUserMessage` lives in `@deepseek-ai/dsh-llm`, which a
 * third-party plugin cannot assume it can resolve: the package is nested under
 * the `dsh` install, not hoisted next to the profile's plugins. So we prefer the
 * real implementation when it is reachable and otherwise fall back to a replica.
 *
 * The replica is not a guess — `dsh-llm`'s `createMessage` is exactly
 * `deepFreeze(structuredClone({ ...input, id: randomUUID() }))`, so a message
 * minted here is byte-for-byte the shape the runtime persists.
 */
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'

const require = createRequire(import.meta.url)

/** @param {unknown} value */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

/** @param {{ content: unknown, source: unknown }} input */
function replicaCreateUserMessage(input) {
  return deepFreeze(structuredClone({ ...input, role: 'user', id: randomUUID() }))
}

let createUserMessage = replicaCreateUserMessage
try {
  const llm = require('@deepseek-ai/dsh-llm')
  if (typeof llm?.createUserMessage === 'function') createUserMessage = llm.createUserMessage
} catch {
  // Expected on an installed profile; the replica below is the documented shape.
}

/**
 * The source tag every message from this bridge carries.
 *
 * `MessageSourceMap` in `dsh-llm` is a merge-extensible sum type: a producer
 * declares its own `kind` and consumers fall through unknown kinds. That is what
 * makes turn attribution exact — `agent/inbox/claimed` hands back the *message*,
 * so a custom `kind` plus the WeCom `msgid` identifies our turn without
 * guessing from timing (PRD D21).
 */
export const SOURCE_KIND = 'wecom-bridge'

/**
 * @param {object} input
 * @param {string} input.text - the composed user-visible text.
 * @param {string} input.bindingId
 * @param {string} input.msgid
 * @param {string} input.chatId
 */
export function buildInjectedMessage({ text, bindingId, msgid, chatId }) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND, bindingId, msgid, chatId },
  })
}

/**
 * Read our own tag back off a message that the runtime claimed.
 *
 * @param {any} message
 * @returns {{ bindingId: string, msgid: string, chatId: string } | null}
 */
export function readBridgeSource(message) {
  const source = message?.source
  if (source === null || typeof source !== 'object') return null
  if (source.kind !== SOURCE_KIND) return null
  if (typeof source.bindingId !== 'string' || typeof source.msgid !== 'string') return null
  return { bindingId: source.bindingId, msgid: source.msgid, chatId: String(source.chatId || '') }
}
