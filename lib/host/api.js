/**
 * The plugin's browser-facing HTTP surface.
 *
 * DSH has no generic host→client push channel (research Q4), so the panel polls
 * these routes. Every route is registered on the host Web server and owns its
 * full response lifecycle.
 *
 * Read-only routes answer with the payload itself; mutating routes answer
 * `{ ok, ... }` so a form can tell success from a refusal without inspecting
 * status codes (it still gets the code too).
 */

const STATE_PATH = '/api-wecom-bridge/state'
const SESSIONS_PATH = '/api-wecom-bridge/sessions'
const BIND_PATH = '/api-wecom-bridge/bind'
const UNBIND_PATH = '/api-wecom-bridge/unbind'
const UPDATE_PATH = '/api-wecom-bridge/update'
const SETTINGS_PATH = '/api-wecom-bridge/settings'
const PROBE_INBOUND_PATH = '/api-wecom-bridge/_probe/inbound'
const ASSETS_PATH = '/api-wecom-bridge/assets'
const ASSETS_IMPORT_PATH = '/api-wecom-bridge/assets/import'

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
 * A deliberately small CSRF fence: a browser-initiated cross-origin call always
 * carries an `Origin`, so refusing a mismatch blocks the interesting case.
 *
 * Requests without `Origin` (curl, and DSH Desktop's own Host forwarding) are
 * allowed — the read-only routes have nothing to forge. For *mutating* routes
 * an `Origin` that IS present must still match: browsers send it on
 * cross-site POSTs, while DSH Desktop's main process first verifies its own
 * app origin and then strips `Origin` before forwarding the authenticated
 * request. Requiring the header here rejects every Desktop mutation.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
function originAllowed(req) {
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin === '') return true
  const host = req.headers.host
  if (typeof host !== 'string' || host === '') return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/**
 * The guard for routes that change something: when an `Origin` is present it
 * must match the host the request arrived on. A cross-site form post always
 * carries the attacker's origin; a same-origin `fetch` carries ours. A missing
 * `Origin` is not cross-site in a browser, and DSH Desktop strips it after its
 * own origin check — reject only a mismatched value.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
function originStrict(req) {
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin === '') return true
  return originAllowed(req)
}

/**
 * Register one JSON route. The handler receives the parsed body (mutations) and
 * may throw `BridgeError` to pick the status the panel sees.
 *
 * @param {any[]} disposers
 * @param {any} ctx
 * @param {string} path
 * @param {{ method?: string, mutation?: boolean, handler: (body: any, req: any) => any }} spec
 */
function mountJson(disposers, ctx, path, { method = 'GET', mutation = false, handler }) {
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path,
    // DSH 0.3 起路由缺省 auth='required'。面板由同源浏览器带宿主 Cookie 调用，
    // 保持宿主准入并显式声明（Dsh 0.2 宿主忽略该字段）。
    auth: 'required',
    handler: (req, res) => {
      void (async () => {
        try {
          const allowed = mutation ? req.method === method : (req.method === 'GET' || req.method === 'HEAD')
          if (!allowed) {
            sendJson(res, 405, { ok: false, error: 'method not allowed' })
            return
          }
          if (mutation ? !originStrict(req) : !originAllowed(req)) {
            sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' })
            return
          }
          const body = mutation ? await readJson(req) : undefined
          const result = await handler(body, req)
          if (mutation) sendJson(res, 200, { ok: true, ...(result === undefined ? {} : result) })
          else sendJson(res, 200, result)
        } catch (error) {
          // A handler that throws would surface as an unhandled rejection in the
          // host; answer with JSON instead so the panel shows the reason rather
          // than an empty table (PRD R6).
          const status = Number.isInteger(error && error.status) ? error.status : 500
          sendJson(res, status, { ok: false, error: String(error && error.message || error) })
        }
      })()
    },
  }))
}

/**
 * Register the bridge's routes.
 *
 * @param {any} ctx - the injected host Context carrying `webServer`.
 * @param {ReturnType<import('./state.js').createBridgeState>} state
 * @param {{
 *   onBeforeState?: () => void,
 *   listSessions?: () => any[] | Promise<any[]>,
 *   bind?: (input: any) => any,
 *   unbind?: (id: string) => any,
 *   update?: (id: string, patch: any) => any,
 *   setSettings?: (patch: any) => any,
 *   onProbeInbound?: (request: any) => Promise<any>,
 *   listAssets?: () => any,
 *   importAssets?: (body: any) => any,
 * }} [hooks]
 * @returns {() => void} disposer
 */
export function registerApi(ctx, state, hooks = {}) {
  const disposers = []

  mountJson(disposers, ctx, STATE_PATH, {
    handler: () => {
      // Let the host refresh anything it derives from live sockets before the
      // snapshot is serialized, so the panel never shows a stale status.
      hooks.onBeforeState?.()
      return state.snapshot()
    },
  })

  if (typeof hooks.listSessions === 'function') {
    mountJson(disposers, ctx, SESSIONS_PATH, {
      handler: async () => ({ sessions: await hooks.listSessions() }),
    })
  }

  if (typeof hooks.bind === 'function') {
    mountJson(disposers, ctx, BIND_PATH, {
      method: 'POST',
      mutation: true,
      handler: body => hooks.bind(body),
    })
  }

  if (typeof hooks.unbind === 'function') {
    mountJson(disposers, ctx, UNBIND_PATH, {
      method: 'POST',
      mutation: true,
      handler: body => {
        const id = typeof body?.id === 'string' ? body.id : ''
        if (id === '') throw Object.assign(new Error('缺少 id'), { status: 400 })
        return hooks.unbind(id)
      },
    })
  }

  if (typeof hooks.update === 'function') {
    mountJson(disposers, ctx, UPDATE_PATH, {
      method: 'POST',
      mutation: true,
      handler: body => {
        const id = typeof body?.id === 'string' ? body.id : ''
        if (id === '') throw Object.assign(new Error('缺少 id'), { status: 400 })
        const patch = {}
        if (typeof body?.prompt === 'string') patch.prompt = body.prompt
        if (typeof body?.secret === 'string') patch.secret = body.secret
        // 飞书的密钥走同一个「换密钥」通道（哪一把有意义由那一行的平台决定）。
        // 这里只判类型：空串的含义是「没改」，由 `runtime.update` 决定收不收。
        if (typeof body?.appSecret === 'string') patch.appSecret = body.appSecret
        // 名字是单独的一栏，而且**空串有含义**（清空并恢复自动学习，PRD R4），
        // 所以这里只判类型，不像 prompt 那样把空串当「没改」。
        if (typeof body?.displayName === 'string') patch.displayName = body.displayName
        return hooks.update(id, patch)
      },
    })
  }

  if (typeof hooks.setSettings === 'function') {
    mountJson(disposers, ctx, SETTINGS_PATH, {
      method: 'POST',
      mutation: true,
      handler: body => hooks.setSettings(body ?? {}),
    })
  }

  if (typeof hooks.listAssets === 'function') {
    mountJson(disposers, ctx, ASSETS_PATH, {
      handler: () => hooks.listAssets(),
    })
  }

  if (typeof hooks.importAssets === 'function') {
    mountJson(disposers, ctx, ASSETS_IMPORT_PATH, {
      method: 'POST',
      mutation: true,
      handler: body => hooks.importAssets(body ?? {}),
    })
  }

  // Test seam: feed one synthetic inbound message through the real router.
  //
  // The bot API has no way to *start* a conversation — a bot can only answer a
  // frame from WeCom — so end-to-end coverage without a human typing in a real
  // group needs a way in. This route runs the identical ingest path and reports
  // what the router did; only the outbound WeCom call fails, because a synthetic
  // frame carries no reply token.
  if (typeof hooks.onProbeInbound === 'function') {
    mountJson(disposers, ctx, PROBE_INBOUND_PATH, {
      method: 'POST',
      mutation: true,
      handler: body => hooks.onProbeInbound(body),
    })
  }

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // Disposal must not throw during unload.
      }
    }
  }
}

/**
 * Read a bounded JSON body.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<any>}
 */
function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > 64 * 1024) {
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

export {
  STATE_PATH, SESSIONS_PATH, BIND_PATH, UNBIND_PATH, UPDATE_PATH, SETTINGS_PATH,
  PROBE_INBOUND_PATH, ASSETS_PATH, ASSETS_IMPORT_PATH,
}
