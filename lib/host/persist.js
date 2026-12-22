/**
 * The durable half of the binding table.
 *
 * `state.js` owns what the panel sees; this module owns what survives a restart.
 * The split matters because the two have different failure rules: a snapshot
 * that throws is a panel bug, but a state file that cannot be written must not
 * take the bridge down — the sockets and the sessions are still worth serving,
 * the user just loses the edit on the next boot.
 *
 * Why a separate file at all (design D19): the panel adds and removes rows at
 * runtime, and rewriting the profile's `cordis.patch.yml` for that would need a
 * host restart to take effect. A file the plugin owns is the only landing spot
 * where "the change is live" and "the change is durable" hold at once.
 *
 * Writing is atomic (temp file + rename) and debounced: a chat-id capture and a
 * queue-depth update arrive in the same tick, and only the durable fields are
 * ever written, so the last write wins without tearing the file. The file holds
 * bot secrets, hence 0600.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Bumped when the on-disk shape changes; readers must tolerate older files. */
export const STATE_VERSION = 1

/** Coalescing window for writes. Long enough to merge a burst, short enough
 * that a `kill -9` right after an edit still usually keeps it. */
const DEBOUNCE_MS = 250

/**
 * Where the state lives.
 *
 * `$DSH_HOME` when the host exports it (the desktop app does), otherwise
 * `~/.dsh`, which is where every DSH deployment we run keeps its profiles —
 * including the systemd unit on the remote box, whose `HOME` is `/home/dsh`.
 *
 * @returns {string}
 */
export function defaultStatePath() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : path.join(os.homedir(), '.dsh')
  return path.join(home, 'wecom-bridge', 'state.json')
}

/**
 * @typedef {{ ok: boolean, error?: string | null, at: number }} WriteResult
 */

/**
 * @param {object} [options]
 * @param {string} [options.file] - override the state file (tests use a tmp dir).
 * @param {(level: 'info' | 'warn', message: string) => void} [options.log]
 * @param {(result: WriteResult) => void} [options.onWrite]
 */
export function createStore({ file = defaultStatePath(), log, onWrite } = {}) {
  const notify = (level, message) => {
    try {
      log?.(level, message)
    } catch {
      // Logging must never be the thing that breaks persistence.
    }
  }
  const report = result => {
    try {
      onWrite?.(result)
    } catch {
      // ditto
    }
  }

  /** @type {any | null} */
  let pending = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null
  /** @type {WriteResult | null} */
  let last = null

  /**
   * Read the file.
   *
   * `found: false` and "found but unusable" are deliberately different answers:
   * a missing file means *this is the first boot, seed from config*, while a
   * corrupt one must not resurrect config bindings the user may have deleted —
   * it is reported and treated as empty.
   *
   * @returns {{ found: boolean, data: any | null, error?: string }}
   */
  function load() {
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return { found: false, data: null }
      return { found: true, data: null, error: String(error && error.message || error) }
    }
    let mtime = 0
    try {
      mtime = fs.statSync(file).mtimeMs
    } catch {
      // A file we just read should stat; if it vanished, the write time is unknown.
    }
    try {
      const data = JSON.parse(text)
      if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        return { found: true, data: null, error: 'state file is not an object', mtime }
      }
      return { found: true, data, mtime }
    } catch (error) {
      return { found: true, data: null, error: `state file is not valid JSON: ${String(error && error.message || error)}`, mtime }
    }
  }

  /**
   * Write one snapshot, atomically.
   *
   * @param {any} payload
   * @returns {WriteResult}
   */
  function writeNow(payload) {
    const at = Date.now()
    try {
      const dir = path.dirname(file)
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const tmp = `${file}.${process.pid}.tmp`
      const text = `${JSON.stringify(payload, null, 2)}\n`
      fs.writeFileSync(tmp, text, { mode: 0o600 })
      try {
        fs.chmodSync(tmp, 0o600)
      } catch {
        // A filesystem without POSIX modes (or a non-owner) keeps the default;
        // the rename below still lands the contents.
      }
      fs.renameSync(tmp, file)
      last = { ok: true, error: null, at }
    } catch (error) {
      const message = String(error && error.message || error)
      last = { ok: false, error: message, at }
      notify('warn', `state file write failed (${file}): ${message}`)
    }
    report(last)
    return last
  }

  /**
   * Queue a snapshot. Repeated calls inside the debounce window collapse into
   * the last one — which is exactly what "the current table" means.
   *
   * @param {any} payload
   */
  function save(payload) {
    pending = payload
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      const next = pending
      pending = null
      if (next !== null) writeNow(next)
    }, DEBOUNCE_MS)
    if (typeof timer.unref === 'function') timer.unref()
  }

  /** Write any queued snapshot immediately (plugin unload, shutdown). */
  function flush() {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    const next = pending
    pending = null
    if (next !== null) return writeNow(next)
    return last
  }

  return {
    file,
    load,
    save,
    flush,
    writeNow,
    /** @returns {WriteResult | null} */
    get lastWrite() {
      return last
    },
  }
}
