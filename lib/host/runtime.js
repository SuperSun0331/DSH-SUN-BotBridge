/**
 * Host-side assembly: build the state container, start its heartbeat, open one
 * platform connection per binding, attach each binding to a live session, mount
 * the HTTP surface.
 *
 * Kept separate from `index.js` so the entry point stays a pure declaration of
 * `name` / `inject` / `apply` (the shape DSH's loader wants).
 *
 * 平台是**逐行**的事实（`binding.platform`），不是进程级的开关：同一张表里企微
 * 行与飞书行并存，各自建各自的连。所以这里只有一处 `createConnection(...)`，
 * 而「哪一家」由那一行自己说——一行坏了（平台名不认识 / 凭据不全 / 连不上）
 * 只让那一行变红，别的行照跑（AC-5）。
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createBridgeState, platformErrorOf } from './state.js'
import { createAssetStore, defaultAssetsPath, publicAsset, bindingFieldsFromAsset, importHandoffDir } from './assets.js'
import { registerApi } from './api.js'
import { createRouter } from './router.js'
import {
  accountIdOf,
  accountKeyOf,
  createConnection,
  credentialsFor,
  isKnownPlatform,
  normalizePlatform,
  platformLabel,
  unknownPlatformText,
} from './platform/index.js'
import { createN8nPort } from './n8n.js'
import { createAttachmentStore } from './attachment.js'
import { createStore, defaultStatePath, STATE_VERSION } from './persist.js'
import { BridgeError } from './errors.js'

/**
 * The agent lifecycle events the reply attribution depends on.
 *
 * `agent/inbox/claimed` is the one that carries the *message*, which is how we
 * learn which turn our injected message joined (PRD D21). The rest supply the
 * text and the boundaries.
 */
const AGENT_EVENTS = [
  'agent/inbox/claimed',
  'agent/assistant-stream',
  'agent/turn-stopping',
  'agent/error',
  'agent/status',
]

/**
 * @param {any} ctx - host Context with `webServer` and `agents` injected.
 * @param {object} config - the plugin's `config` section.
 */
export async function applyWecomBridge(ctx, config = {}) {
  const state = createBridgeState(config)

  // The host's logger is not guaranteed to have a visible sink on every
  // deployment (a bare `dsh web` writes plugin records nowhere), so the last
  // few lines are also kept in memory and published through the state route.
  // Without this a bring-up failure reads as "nothing happened".
  const recent = []
  const record = (level, args) => {
    const text = args
      .map(arg => (typeof arg === 'string' ? arg : String(arg && arg.message || arg)))
      .join(' ')
    recent.push(`${new Date().toISOString()} ${level} ${text}`.slice(0, 300))
    if (recent.length > 80) recent.shift()
  }
  // console 是**永远的第二条通道**：`ctx.logger` 在 `dsh web` 下不落任何可见的
  // sink（2026-11-23 在云主机实测：启动期明明写了 bot 状态，`journalctl -u dsh-web
  // | grep -c wecom-bridge` = 0，`$DSH_HOME` 下也没有日志目录），而 systemd 直接收
  // console。没有这一路，「工具注册上没有」「绑定为什么没起」这类问题在线上只能靠猜。
  const consoleSink = {
    info: (...args) => {
      try { console.log('[wecom-bridge]', ...args) } catch { /* 日志不许成为故障点 */ }
    },
    warn: (...args) => {
      try { console.warn('[wecom-bridge]', ...args) } catch { /* 同上 */ }
    },
  }
  const hostSink = typeof ctx.logger === 'function' ? ctx.logger('wecom-bridge') : null
  const sink = hostSink === null
    ? consoleSink
    : {
        info: (...args) => {
          try { hostSink.info(...args) } catch { /* 同上 */ }
          consoleSink.info(...args)
        },
        warn: (...args) => {
          try { hostSink.warn(...args) } catch { /* 同上 */ }
          consoleSink.warn(...args)
        },
      }
  const log = {
    info: (...args) => { record('info', args); sink.info(...args) },
    warn: (...args) => { record('warn', args); sink.warn(...args) },
    recent,
  }

  // ── connector asset repository (仓库) ─────────────────────────────
  // Assets live beside the existing bridge state under DSH_HOME.  The file
  // contains credentials (same trust boundary as state.json), so it is 0600
  // and only the redacted `publicAsset` view ever reaches the browser.
  const assetsFile = typeof config.assetsPath === 'string' && config.assetsPath.trim() !== ''
    ? config.assetsPath.trim()
    : defaultAssetsPath()
  const assetStore = createAssetStore({
    file: assetsFile,
    log: (level, message) => (level === 'warn' ? log.warn(message) : log.info(message)),
  })
  const assetLoaded = assetStore.load()
  if (assetLoaded.found) {
    log.info(`assets file ${assetsFile}: ${assetLoaded.assets} asset(s)`)
  } else {
    log.info(`assets file ${assetsFile}: missing (use scripts/import-assets.mjs --dir <交接目录> to seed)`)
    if (typeof config.assetImportDir === 'string' && config.assetImportDir.trim() !== '') {
      try {
        const added = importHandoffDir(assetStore, config.assetImportDir.trim())
        log.info(`assets file ${assetsFile}: imported ${added} asset(s) from ${config.assetImportDir}`)
      } catch (error) {
        log.warn(`assets import from ${config.assetImportDir} failed: ${error && error.message || error}`)
      }
    }
  }

  // ── the durable half (P5) ─────────────────────────────────────────
  // Where the table lives between restarts. `statePath` is an escape hatch for
  // tests and odd deployments; the default follows `$DSH_HOME`, which is the only
  // directory this plugin may write to on a stock host.
  const stateFile = typeof config.statePath === 'string' && config.statePath.trim() !== ''
    ? config.statePath.trim()
    : defaultStatePath()

  const store = createStore({
    file: stateFile,
    log: (level, message) => (level === 'warn' ? log.warn(message) : log.info(message)),
    onWrite: result => state.setPersistence({
      path: stateFile,
      savedAt: result.at,
      error: result.ok ? null : (result.error || 'write failed'),
    }),
  })

  // Publish where the file is before the first write, so the panel can say
  // "保存在 …" from the very first snapshot instead of showing nothing.
  state.setPersistence({ path: stateFile, savedAt: 0, error: null })

  /**
   * Persist the current table. Debounced inside the store, so calling it from a
   * message handler costs nothing; callers never wait for the disk.
   */
  function persist() {
    if (config.demo === true) return
    store.save({
      version: STATE_VERSION,
      savedAt: Date.now(),
      bindings: state.toPersisted(),
      settings: {
        defaultPrompt: state.settings.defaultPrompt,
        promptByBotId: { ...state.settings.promptByBotId },
      },
    })
  }

  /** @type {Map<string, any>} bindingId → platform connection */
  const bots = new Map()
  /**
   * 建一条平台连接。
   *
   * `config.platformFactory` 是**测试缝**：生产的 config 里永远没有它（与 `probe`
   * 同一个理由）。「换代之后，老连接的迟到回调还能不能写这一行」只有真的跑一遍
   * `ensureBot → update(换密钥) → ensureBot` 才看得见，而真适配器的 `start()` 在
   * 测试里会去拨号（runtime.test.mjs 顶部那条约定）。
   */
  const connectPlatform = typeof config.platformFactory === 'function'
    ? config.platformFactory
    : createConnection
  /**
   * `平台:账号` → bindingId（一个机器人/应用，一行）。
   *
   * 必须按平台分开算：企微的 `botId` 与飞书的 `appId` 各自成域，混在一起会让
   * 「13 位数字的 botId」和某个 appId 撞车。两个 socket 抢同一批入站帧是灾难，
   * 所以这道唯一性检查不能省。
   *
   * @type {Map<string, string>}
   */
  const bindingByAccount = new Map()

  // ── attachments (P6) ──────────────────────────────────────────────
  // 落点不在桥这边：每一次投递都写进**目标会话的工作区**（`<cwd>/attachments/`），
  // 由 router 从 `agent.session.header.cwd` 现算。桥只提供下载器，不持有目录
  // （2026-11-18 拍板：附件是会话的资产，不是桥接器的资产）。
  const attachments = createAttachmentStore({
    log,
    // 用这条绑定自己的连接去下载：下载要 access token，而 token 是按那一行的
    // secret / appSecret 换的。拿别的连接去下这个文件只会失败。
    download: async ({ bindingId, url, aesKey, kind, name, maxBytes }) => {
      const connection = bots.get(bindingId)
      if (connection === undefined) throw new Error('这个机器人当前没有连接')
      if (typeof connection.downloadFile !== 'function') {
        throw new Error(`${platformLabel(state.getBinding(bindingId)?.platform)}的绑定暂不支持下载附件`)
      }
      // 企微适配器用 (url, aesKey)；飞书适配器还要 kind（resource type）与
      // 文件名（file 消息的 file_name）。第三个参数对企微是多余但被忽略。
      return connection.downloadFile(url, aesKey, { kind, name, maxBytes })
    },
  })

  /**
   * 名字在日志里怎么念。这条日志是给人看的，`null` 不是人话。
   *
   * @param {string | null} name
   * @returns {string}
   */
  function describeName(name) {
    return name === null || name === '' ? '（无）' : `"${name}"`
  }

  const router = createRouter({
    state,
    log,
    getBot: bindingId => bots.get(bindingId),
    attachmentStore: attachments,
    // Learning the group id is the one inbound write worth keeping; everything
    // else the router writes is a verdict about this process, not a fact.
    onCaptured: () => persist(),
    // 一条消息「已经跑完」也是外部事实（D26）：落盘之后重启才不会重复回答。
    onCommitted: () => persist(),
    // 名字是标签，不是身份（R7）：这条回调只写绑定表的一列，不碰路由与凭证。
    // 生效值一变就写一条 info——**这就是 A5 要的「改名记录」**——随后落盘，
    // 于是 `systemctl restart` 之后标签还在（R1）。
    onLearnedName: (bindingId, name) => {
      const result = state.learnDisplayName(bindingId, name)
      // 手填 / 空名 / 未知绑定：一票没记，也就没有可写的状态。
      if (!result.ok) return
      const binding = state.getBinding(bindingId)
      const votes = result.to === null ? 0 : Number(binding?.displayNameSeen?.[result.to]) || 0
      if (result.changed) {
        log.info(
          `binding ${bindingId}: display name ${describeName(result.from)} → ${describeName(result.to)}`
          + `（@ 消息投票，${votes} 票）`,
        )
      } else if (result.to !== null && name !== result.to) {
        // 票投给了别的名字但还没翻盘（改名初期必然如此，票数是累计的）：写一条
        // 候选日志。否则「@ 了新名字、标签却没动」在日志里完全看不见，A5 的排查
        // 就只剩「猜是不是没收到消息」。
        const candidateVotes = Number(binding?.displayNameSeen?.[name]) || 0
        log.info(
          `binding ${bindingId}: display name candidate ${describeName(name)}`
          + `（${candidateVotes}/${votes} 票，生效值仍是 ${describeName(result.to)}）`,
        )
      }
      // 一票也是一次写：票数不落盘的话，重启后自愈表会往回退（`state.json` 是表）。
      persist()
    },
  })

  /**
   * 会话 id → 绑定行。
   *
   * 工具面靠它对上「我在哪个会话、该发给哪个群」：`exec.agent.session.id` 来自
   * 宿主，绑定表是唯一知道「这个会话绑了哪个群」的地方。查不到就是没有群可发
   * （A6），不猜、也不退到别的行。
   *
   * @param {unknown} sessionId
   * @returns {any} 绑定行，或 `undefined`
   */
  function findBindingBySession(sessionId) {
    const id = typeof sessionId === 'string' ? sessionId : ''
    if (id === '') return undefined
    const rows = state.listBindings().filter(binding => binding.sessionId === id)
    if (rows.length === 0) return undefined
    // 2026-12-21 本地改动（个人 agent 双入口）：一个会话可能同时挂着企微行与飞书行，
    // 这时「这个会话的绑定」不再唯一。优先取**这一轮正在跑**的那一行：出站工具是按
    // 会话找目标的，取错了就会把飞书里产出的文件推到企微群（串台）。
    // 排队中的行也被标成 running，所以先按 router 的「已 claimed 的 turn」选；
    // 没有 claimed 记录（例如宿主侧用户直接开的轮次）时再退回 running / 第一行。
    const claimedId = router.claimedBindingIdForSession?.(id)
    const claimed = claimedId === undefined ? undefined : rows.find(binding => binding.id === claimedId)
    if (claimed !== undefined) return claimed
    return rows.find(binding => binding.turn === 'running') ?? rows[0]
  }

  /**
   * Read a service without declaring it in `inject`.
   *
   * `ctx.someService` and `ctx.reflect.get()` both throw / miss on a service
   * that is not part of this plugin's dependency declaration, so the only safe
   * probe is a guarded call: a host that does not serve `name` must read as
   * "absent", never as a plugin failure.
   *
   * @param {string} serviceName
   * @returns {any}
   */
  function readService(serviceName) {
    try {
      return ctx.reflect.get(serviceName, false)
    } catch {
      return undefined
    }
  }

  /**
   * Make one session live.
   *
   * There is no host-side `sessionController` service: `sessionController` is
   * the *browser* half of the Session API (the panel's remote proxy), so a host
   * plugin cannot call `resolveAgent` through it. What the host does expose is
   * the pair the controller itself uses internally:
   *
   * - `agents.get()` for an already-live agent, and
   * - `agents.resume()` to load the persisted session and start an agent on it.
   *
   * A resumed agent composes its own scoped world from a *setup* callback, so
   * the preset has to be mounted here or the agent would run without its tools.
   * The mount is deliberately done after `resume` resolves: mounting appends
   * events, and a Session refuses appends until its `session/created`
   * announcement completes.
   *
   * `agentPreset`/model are read through guarded probes, so a host serving
   * neither still resumes a bare chat agent instead of failing the binding.
   *
   * @param {string} sessionId
   * @returns {Promise<any>}
   */
  async function resolveAgent(sessionId) {
    const live = ctx.agents.get(sessionId)
    if (live !== undefined && live !== null) return live

    const presets = readService('agentPresets')
    const defaultModel = readService('agentDefaultModel')
    const selection = typeof defaultModel?.currentSelection === 'function'
      ? defaultModel.currentSelection()
      : undefined

    // Resume through the HOST root context, not this plugin's ctx: AgentHandle
    // lifetime is attached to the owner context, and ctx.agents.resume() would
    // auto-dispose the agent when this plugin reloads — even while a Web GUI
    // client is driving its turn. Root ownership keeps it alive to host exit.
    const handle = await resumeWithRetry(sessionId, selection)

    const agentCtx = handle?.agent?.ctx
    if (agentCtx !== undefined && typeof presets?.mount === 'function') {
      try {
        const preset = await presets.resolve(undefined)
        if (preset !== undefined && preset !== null) await presets.mount(agentCtx, preset.id)
      } catch (error) {
        // A failed mount costs the agent its tools but not the binding.
        log.warn(`session ${sessionId}: preset mount failed: ${error && error.message || error}`)
      }
    }

    return handle.agent
  }

  /**
   * The Agent a new binding attaches to: the live one, or the session resumed
   * from persistence. The picker lists every visible session (cold ones
   * included), so binding a cold session has to make it live first — the same
   * `resolveAgent` path the boot loop uses for every configured binding.
   *
   * @param {string} sessionId
   * @returns {Promise<any>}
   */
  async function liveAgentForBinding(sessionId) {
    try {
      const live = await resolveAgent(sessionId)
      if (live !== undefined && live !== null) return live
    } catch (error) {
      const reason = String(error && error.message || error)
      throw new BridgeError(409, `这个会话打不开：${reason}`)
    }
    throw new BridgeError(409, '这个会话当前没在运行，先在左侧把它打开再绑')
  }

  /**
   * Resume with a short backoff.
   *
   * Resuming publishes `session/created`, and anything that appends during that
   * publication is rejected. On a host with listeners that touch sessions as
   * they appear (compaction, governance, notifications) that window is
   * occasionally hit — for one session at boot, or for two of them when several
   * are resumed back to back. Retrying is safe: a resume that failed to publish
   * leaves nothing behind.
   *
   * @param {string} sessionId
   * @param {any} selection
   * @returns {Promise<any>}
   */
  async function resumeWithRetry(sessionId, selection) {
    let lastError
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        // The ownerCtx is taken from whichever context reaches agents.resume()
        // (Cordis traces the caller). Root is deliberate: the host owns the
        // lifetime, so plugin unload/reload must not cancel other clients' turns.
        return await ctx.root.agents.resume({
          resumeSessionId: sessionId,
          ...(selection && selection.provider
            ? { agentOptions: { provider: selection.provider, model: selection.model } }
            : {}),
        })
      } catch (error) {
        lastError = error
        const message = String(error && error.message || error)
        if (!message.includes('before session/created completes')) throw error
        log.warn(`session ${sessionId}: resume attempt ${attempt} lost the publication race, retrying`)
        await new Promise(resolve => setTimeout(resolve, 600 * attempt))
      }
    }
    throw lastError
  }

  /**
   * 日志里怎么念这一行的账号。凭据（secret / appSecret）永远不进日志——只有
   * 账号 id，而飞书的 appId 连尾号都不截（它是 `cli_` 开头的公开标识，不是密钥）。
   *
   * @param {any} binding
   * @returns {string}
   */
  function describeAccount(binding) {
    const platform = normalizePlatform(binding?.platform)
    if (platform === 'feishu') return `feishu ${binding?.appId || '(无 appId)'}`
    if (platform === 'mail') return `mail ${binding?.email || '(无邮箱)'}`
    return `bot ${binding?.botId || '(无 botId)'}`
  }

  /**
   * Open (and remember) the platform connection for one binding.
   *
   * 一行建不起连**不影响别的行**：平台名不认识、凭据不全、SDK 没装、构造抛异常，
   * 全部落成「这一行红字 + 不建连」，然后继续下一行（AC-5）。
   *
   * @param {any} binding
   * @returns {any} 连接对象，或 `undefined`（这一行没有连上）
   */
  function ensureBot(binding) {
    const existing = bots.get(binding.id)
    if (existing !== undefined) return existing

    const platform = normalizePlatform(binding.platform)
    // 平台名不认识、或者凭据不全：**标红、不建连**，然后继续下一行（AC-5 /
    // design §5）。两件事都由 `platformErrorOf` 定性（它是纯函数，面板那一行
    // 也会现算同一句话），这样日志、面板、工厂三处的说法永远不会分叉。
    const problem = platformErrorOf(binding)
    if (problem !== null) {
      log.warn(`binding ${binding.id}: ${problem}（不建连）`)
      // 只写 botState：原因由 `state.toRow()` 每次快照现算 `platformErrorOf(binding)`
      // 合进 `lastError`。这里再镜像一份就成为第二份真相——凭据补上之后那句
      // 「缺少…」不会自己消失，除非连接恰好报一次 online（AC-3 变成陈旧红字）。
      state.patchBinding(binding.id, { botState: 'offline' })
      return undefined
    }

    const accountKey = accountKeyOf(binding)
    const owner = bindingByAccount.get(accountKey)
    if (owner !== undefined && owner !== binding.id) {
      log.warn(`${accountKey}: already bound to ${owner}, skipping ${binding.id}`)
      state.patchBinding(binding.id, { botState: 'offline', lastError: `该机器人已绑定到 ${owner}` })
      return undefined
    }
    bindingByAccount.set(accountKey, binding.id)

    let connection
    /**
     * 这一行的连接是不是**当前**这一个。
     *
     * 为什么必须问（复审 2026-12-14 的 P1-5）：hooks 只闭包了 `binding.id`，而
     * 换密钥是 `stop()` → `bots.delete()` → `ensureBot()` 三步。老连接的迟到回调
     * （一次挂了很久的取身份、一条正在飞的消息）在换代之后仍会落到**同一行**上：
     * 把新连接已经报的 `online` 改回 `offline`、把一条过期的错误留在 `lastError`
     * 上。`refreshBotStates` 每次快照都会重算 `botState`，但那条过期红字不会自己
     * 消失——于是面板一直挂着上一把密钥的错误。
     *
     * 判据是**活体**而不是「平台/账号相等」：同一个账号换代前后长相一样，只有
     * `bots` 里那一条记录能区分新旧。
     */
    const isCurrent = () => connection !== undefined && bots.get(binding.id) === connection
    try {
      const connectionOptions = {
        ...(Number(config.mailPollMs) > 0 ? { pollMs: Number(config.mailPollMs) } : {}),
        ...(platform === 'mail' ? { quotaFile: path.join(path.dirname(assetsFile), 'mail-usage.json') } : {}),
      }
      connection = connectPlatform({
        platform,
        credentials: credentialsFor(platform, binding),
        log,
        options: connectionOptions,
        hooks: {
          onStatus: (status) => {
            // 老连接关掉时自己也会报一次 `offline`（`stop()` 里就调了），所以这条
            // 分支只丢不记日志：那不是异常，是换代。
            if (!isCurrent()) return
            log.info(`${describeAccount(binding)}: ${status}`)
            state.patchBinding(binding.id, { botState: status === 'online' ? 'online' : 'offline' })
            if (status === 'online') state.patchBinding(binding.id, { lastError: null })
          },
          onError: (error) => {
            const reason = String(error && error.message || error)
            if (!isCurrent()) {
              // 过期红字**不许**写进这一行（那正是 P1-5 的洞），但日志里留一句：
              // 否则「面板怎么没红」在排查时就只剩猜。
              log.info(`${describeAccount(binding)}: 丢弃过期连接的错误（${reason}）`)
              return
            }
            log.warn(`${describeAccount(binding)}: ${reason}`)
            // 连不上的原因要能落到面板那一行（AC-3 的「带原因」）：只在日志里，
            // 线上没人看得见。
            state.patchBinding(binding.id, { botState: 'offline', lastError: reason })
          },
          onMessage: (inbound, ctx) => {
            // 死连接送来的消息不许进会话：它会认领群格、往会话里注入一条没人问过
            // 的消息，而答复会走**新**连接发给那个旧会话。
            if (!isCurrent()) {
              log.info(`${describeAccount(binding)}: 丢弃过期连接的消息（${inbound?.msgid ?? '?'}）`)
              return
            }
            try {
              router.handleInbound(binding.id, inbound, ctx)
            } catch (error) {
              // 适配器在 socket 回调里调我们，这里抛就是宿主崩（PRD R6）。
              log.warn(`binding ${binding.id}: inbound handling failed: ${error && error.message || error}`)
            }
          },
        },
      })
    } catch (error) {
      const reason = String(error && error.message || error)
      log.warn(`binding ${binding.id}: ${reason}`)
      state.patchBinding(binding.id, { botState: 'offline', lastError: reason })
      if (bindingByAccount.get(accountKey) === binding.id) bindingByAccount.delete(accountKey)
      return undefined
    }

    bots.set(binding.id, connection)
    // `start()` 的契约是「绝不抛、绝不 reject」；这里仍包一层，因为插件的生命
    // 周期不该由某一家的 SDK 决定。
    try {
      const started = connection.start()
      if (started !== null && typeof started?.catch === 'function') {
        started.catch((error) => {
          log.warn(`${describeAccount(binding)}: start failed: ${error && error.message || error}`)
        })
      }
    } catch (error) {
      log.warn(`${describeAccount(binding)}: start failed: ${error && error.message || error}`)
    }
    return connection
  }

  /**
   * The session's display name, when the host can name it.
   *
   * `session.header` has no `title` field (the header is storage metadata), so
   * the name is read from the `sessionTitle` projection service. Guarded: a
   * host without that service simply yields no title.
   *
   * @param {any} agent
   * @returns {string} empty when unnamed
   */
  function sessionTitleOf(agent) {
    const titles = readService('sessionTitle')
    if (titles === undefined || titles === null || typeof titles.get !== 'function') return ''
    try {
      const value = String(titles.get(agent?.session)?.title || '')
      return value.trim()
    } catch {
      return ''
    }
  }

  /**
   * A cold session's title from the session projection cache (zero I/O — the
   * Session list row reads the same cached `title` value). A cache miss is
   * fine: the caller falls back to the id.
   *
   * @param {any} header
   * @returns {string}
   */
  function cachedSessionTitleOf(header) {
    const projections = readService('sessionProjections')
    if (projections === undefined || projections === null || typeof projections.getProjectionsFromCache !== 'function') return ''
    try {
      const value = projections.getProjectionsFromCache(header, ['title'])?.values?.title
      return typeof value === 'string' ? value.trim() : ''
    } catch (error) {
      log.warn(`session title cache failed: ${error && error.message || error}`)
      return ''
    }
  }

  /**
   * The Session list for the 从仓库绑定 form.
   *
   * `ctx.agents.list()` only contains *live* agents — on a fresh host that is
   * just the session the user currently has open, so the old implementation
   * showed exactly one option. The host's own Session list is `sessionQuery`:
   * it covers both live sessions and persisted (cold) ones without activating
   * any Agent. We keep the same visible set as the sidebar: skip archived,
   * subagent and side sessions; a cold session needs a workspace path (its
   * header cwd). If the query service is absent we fall back to the live
   * registry so a bare headless host still works.
   *
   * @returns {Promise<Array<{ id: string, title: string, workspace: string | null }> | null>}
   */
  async function listSessionsFromQuery() {
    const query = readService('sessionQuery')
    if (query === undefined || query === null || typeof query.listSessions !== 'function') return null
    let records
    try {
      records = await query.listSessions()
    } catch (error) {
      log.warn(`sessionQuery.listSessions failed: ${error && error.message || error}`)
      return null
    }
    if (!Array.isArray(records)) return null

    let archived = new Set()
    let workspaceIds = null
    try {
      const registry = readService('workspaceRegistry')
      if (registry !== undefined && registry !== null) {
        if (Array.isArray(registry.archivedSessionIds)) archived = new Set(registry.archivedSessionIds.map(String))
        if (typeof registry.list === 'function') {
          const visibleIds = new Set()
          for (const workspace of registry.list() || []) {
            for (const id of (workspace && workspace.sessionIds) || []) visibleIds.add(String(id))
          }
          if (visibleIds.size > 0) workspaceIds = visibleIds
        }
      }
    } catch (error) {
      log.warn(`workspaceRegistry read failed: ${error && error.message || error}`)
    }

    const known = new Map()
    for (const binding of state.listBindings()) {
      if (typeof binding.sessionTitle === 'string' && binding.sessionTitle.trim() !== '') {
        known.set(binding.sessionId, binding.sessionTitle)
      }
    }

    const sessions = []
    for (const record of records) {
      const header = record && record.header
      const id = header && typeof header.id === 'string' ? header.id : ''
      if (id === '' || archived.has(id)) continue
      if (header.origin === 'subagent' || header.origin === 'side') continue
      if (record.live !== true) {
        if (typeof header.cwd !== 'string' || header.cwd === '') continue
        if (workspaceIds !== null && !workspaceIds.has(id)) continue
      }
      const liveAgent = typeof ctx.agents?.get === 'function' ? ctx.agents.get(id) : undefined
      const title = (liveAgent ? sessionTitleOf(liveAgent) : '') || cachedSessionTitleOf(header) || String(known.get(id) || '')
      const cwd = typeof header.cwd === 'string' && header.cwd !== '' ? header.cwd : null
      sessions.push({
        id,
        title: title.trim() !== '' ? title.trim() : `会话 ${id.replace(/^session-/, '').slice(0, 8)}`,
        workspace: cwd,
      })
    }
    return sessions.length > 0 ? sessions : null
  }

  /**
   * Sessions the panel may offer in the "新增绑定" form.
   *
   * Prefer the host's Session list (all visible sessions, live or persisted);
   * only fall back to the live agent registry when `sessionQuery` is absent.
   *
   * @returns {Promise<Array<{ id: string, title: string }>>}
   */
  async function listSessions() {
    const fromQuery = await listSessionsFromQuery()
    if (fromQuery !== null) return fromQuery

    const registry = ctx.agents
    if (registry === undefined || registry === null || typeof registry.list !== 'function') return []
    let agents
    try {
      agents = registry.list()
    } catch (error) {
      log.warn(`agents.list failed: ${error && error.message || error}`)
      return []
    }

    /** @type {Map<string, string>} sessionId → the name the table already shows */
    const known = new Map()
    for (const binding of state.listBindings()) {
      if (typeof binding.sessionTitle === 'string' && binding.sessionTitle.trim() !== '') {
        known.set(binding.sessionId, binding.sessionTitle)
      }
    }

    const seen = new Set()
    const sessions = []
    for (const agent of Array.isArray(agents) ? agents : []) {
      const id = typeof agent?.id === 'string' ? agent.id : ''
      if (id === '' || seen.has(id)) continue
      seen.add(id)
      const title = sessionTitleOf(agent) || String(known.get(id) || '')
      const cwd = typeof agent?.session?.header?.cwd === 'string' && agent.session.header.cwd !== ''
        ? agent.session.header.cwd
        : null
      sessions.push({
        id,
        title: title.trim() !== '' ? title.trim() : `会话 ${id.replace(/^session-/, '').slice(0, 8)}`,
        workspace: cwd,
      })
    }
    sessions.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'))
    return sessions
  }

  /**
   * Redacted asset repository view for the 仓库 panel. No password or bot
   * secret crosses this boundary; only an asset's public identity and whether
   * a binding currently points at it.
   */
  function assetView() {
    const byAsset = new Map()
    for (const binding of state.listBindings()) {
      if (typeof binding.assetId === 'string' && binding.assetId !== '') byAsset.set(binding.assetId, binding)
    }
    const assets = assetStore.list().map(asset => {
      const bound = byAsset.get(asset.id)
      return {
        ...publicAsset(asset),
        bound: bound === undefined
          ? null
          : {
              bindingId: bound.id,
              sessionId: bound.sessionId,
              sessionTitle: bound.sessionTitle || '',
              sessionState: bound.state || 'active',
              botState: bound.botState === 'online' ? 'online' : 'offline',
            },
      }
    })
    return { machine: os.hostname(), generatedAt: Date.now(), assets, summary: assetStore.summary() }
  }

  /** Create a binding from one repository asset (the two-layer path). */
  async function bindFromAsset(input) {
    const assetId = typeof input?.assetId === 'string' ? input.assetId.trim() : ''
    if (assetId === '') throw new BridgeError(400, '请选择要绑定的资产')
    const asset = assetStore.get(assetId)
    if (asset === undefined) throw new BridgeError(404, '找不到这个资产，可能已被移除')
    const sessionId = typeof input?.sessionId === 'string' ? input.sessionId.trim() : ''
    if (sessionId === '') throw new BridgeError(400, '请选择要绑定的会话')

    const existing = state.listBindings().find(binding => binding.assetId === assetId)
    if (existing !== undefined) {
      throw new BridgeError(409, `这个资产已经绑定到 ${existing.sessionId}，先解绑原来的那条`)
    }
    const fields = bindingFieldsFromAsset(asset)
    const missing = platformErrorOf(fields)
    if (missing !== null) throw new BridgeError(400, missing)

    const live = await liveAgentForBinding(sessionId)
    const prompt = typeof input?.prompt === 'string' && input.prompt.trim() !== ''
      ? input.prompt
      : state.settings.defaultPrompt
    const knownTitle = state.listBindings().find(binding => binding.sessionId === sessionId)
    const binding = {
      id: `bind-${randomUUID().slice(0, 8)}`,
      assetId,
      sessionId,
      sessionTitle: sessionTitleOf(live) || String(knownTitle?.sessionTitle || ''),
      ...fields,
      chatId: null,
      chatName: asset.kind === 'mail' ? asset.displayName : null,
      senderId: null,
      members: [],
      prompt,
      displayName: asset.name || null,
      displayNameSource: asset.name ? 'manual' : null,
      displayNameSeen: {},
      displayNameLastSeen: null,
      displayNameUpdatedAt: asset.name ? Date.now() : null,
      state: asset.kind === 'mail' ? 'active' : 'awaiting_chat',
      turn: 'idle',
      queueDepth: 0,
      botState: 'offline',
      lastError: null,
      createdAt: Date.now(),
    }
    state.addBinding(binding)
    state.rememberPrompt(accountIdOf(binding), prompt)
    ensureBot(binding)
    try { router.attach(binding.id, live) } catch (error) {
      log.warn(`binding ${binding.id}: attach failed: ${error && error.message || error}`)
    }
    persist()
    log.info(`binding ${binding.id}: created from asset ${assetId} session ${sessionId}`)
    return { id: binding.id, platform: binding.platform, assetId }
  }

  /**
   * Add one binding from the panel.
   *
   * Rejections are deliberate and loud: the same account twice would mean two
   * sockets racing for one inbound frame, and the same session twice would make
   * `bySession` ambiguous, so both are refused rather than merged.
   *
   * 平台由表单选（缺省企业微信）：企微要 `botId`+`secret`，飞书要
   * `appId`+`appSecret`。校验文案说「去填哪个字段」，而不是「参数不合法」——
   * 这一段是面板唯一能对用户解释清楚的地方。
   *
   * @param {{ platform?: string, sessionId?: string, botId?: string, secret?: string,
   *   appId?: string, appSecret?: string, prompt?: string }} input
   * @returns {{ id: string, platform: string }}
   */
  async function bind(input) {
    if (typeof input?.assetId === 'string' && input.assetId.trim() !== '') return await bindFromAsset(input)
    const platform = normalizePlatform(input?.platform)
    if (!isKnownPlatform(platform)) {
      throw new BridgeError(400, unknownPlatformText(input?.platform))
    }
    const sessionId = typeof input?.sessionId === 'string' ? input.sessionId.trim() : ''
    if (sessionId === '') throw new BridgeError(400, '请选择要绑定的会话')

    const credentials = credentialsFor(platform, input ?? {})
    if (platform === 'feishu') {
      if (credentials.appId === '') throw new BridgeError(400, '请填写应用 ID')
      if (credentials.appSecret === '') throw new BridgeError(400, '请填写应用密钥')
    } else {
      if (credentials.botId === '') throw new BridgeError(400, '请填写机器人 ID')
      if (credentials.secret === '') throw new BridgeError(400, '请填写机器人密钥')
    }
    const account = platform === 'feishu' ? credentials.appId : credentials.botId

    const existing = state.listBindings()
    if (existing.some(binding => accountKeyOf(binding) === accountKeyOf({ platform, ...credentials }))) {
      throw new BridgeError(409, `机器人 ${account} 已经绑过了，先解绑原来的那条`)
    }
    // 2026-12-21 本地改动（个人 agent 双入口）：
    // 同一个会话允许挂**不同平台**的多条入口（企微 + 飞书各一行），因为那正是
    // 「一个 agent、两处都能找到它」。同一个平台仍然只许一行——否则同一侧会有
    // 两条连接、两个去重环抢同一批消息，`wecom_send_file` 也无从判断发哪边。
    if (existing.some(binding => binding.sessionId === sessionId && normalizePlatform(binding.platform) === platform)) {
      throw new BridgeError(409, '这个会话在这个平台已经有一条绑定了')
    }

    const live = await liveAgentForBinding(sessionId)

    const prompt = typeof input?.prompt === 'string' && input.prompt.trim() !== ''
      ? input.prompt
      : state.settings.defaultPrompt
    const knownTitle = state.listBindings().find(binding => binding.sessionId === sessionId)
    /** @type {any} */
    const binding = {
      id: `bind-${randomUUID().slice(0, 8)}`,
      sessionId,
      sessionTitle: sessionTitleOf(live) || String(knownTitle?.sessionTitle || ''),
      platform,
      // 两对凭据都写进那一行（另一对是空串）：`state.json` 是给人看的文件，
      // 「这一行为什么没有 botId」不该需要读者去翻代码才知道是飞书行。
      botId: platform === 'wecom' ? credentials.botId : '',
      secret: platform === 'wecom' ? credentials.secret : '',
      appId: platform === 'feishu' ? credentials.appId : '',
      appSecret: platform === 'feishu' ? credentials.appSecret : '',
      // 两格地址都还是空的：群格等第一次 @，私聊格等第一条被准入的私聊。
      chatId: null,
      chatName: null,
      senderId: null,
      members: [],
      prompt,
      // 新行还没有名字：第一次被 @ 才学到（R1），在那之前面板按群状态兜底（R3）。
      displayName: null,
      displayNameSource: null,
      displayNameSeen: {},
      displayNameLastSeen: null,
      displayNameUpdatedAt: null,
      state: 'awaiting_chat',
      turn: 'idle',
      queueDepth: 0,
      botState: 'offline',
      lastError: null,
      createdAt: Date.now(),
    }

    state.addBinding(binding)
    state.rememberPrompt(account, prompt)
    ensureBot(binding)
    try {
      router.attach(binding.id, live)
    } catch (error) {
      log.warn(`binding ${binding.id}: attach failed: ${error && error.message || error}`)
    }
    persist()
    log.info(`binding ${binding.id}: created session ${sessionId} ⇄ ${platformLabel(platform)} ${account}`)
    return { id: binding.id, platform }
  }

  /**
   * Drop one binding. Stops routing and closes its socket; the session's
   * history is untouched (D16 — unbinding is not deleting).
   *
   * @param {string} id
   * @returns {{ id: string }}
   */
  function unbind(id) {
    const binding = state.getBinding(id)
    if (binding === undefined) throw new BridgeError(404, '找不到这条绑定，可能已经被删掉了')

    try {
      router.detach(id)
    } catch (error) {
      log.warn(`binding ${id}: detach failed: ${error && error.message || error}`)
    }
    const connection = bots.get(id)
    if (connection !== undefined) {
      try {
        connection.stop()
      } catch {
        // A connection that refuses to die must not keep the row alive.
      }
      bots.delete(id)
    }
    const accountKey = accountKeyOf(binding)
    if (bindingByAccount.get(accountKey) === id) bindingByAccount.delete(accountKey)

    state.removeBinding(id)
    persist()
    log.info(`binding ${id}: removed (${describeAccount(binding)}); session history kept`)
    return { id }
  }

  /**
   * Edit the parts of a row that are ours: the display name, the prompt and the
   * secret. The session a row points at is fixed — changing it is a different
   * binding.
   *
   * The display name rides the same route but not the same channel: it is a
   * label, so it never touches the socket and never restarts a connection.
   * `displayName: ''` means "forget it and learn again" (PRD R4).
   *
   * @param {string} id
   * @param {{ prompt?: string, secret?: string, appSecret?: string,
   *   displayName?: string }} patch
   * @returns {{ id: string, restarted: boolean, renamed: boolean }}
   */
  function update(id, patch) {
    const binding = state.getBinding(id)
    if (binding === undefined) throw new BridgeError(404, '找不到这条绑定，可能已经被删掉了')

    /** @type {Record<string, unknown>} */
    const next = {}
    if (typeof patch?.prompt === 'string') next.prompt = patch.prompt

    let restart = false
    // 换密钥就是换身份：企微的 `secret`、飞书的 `appSecret`，谁变都得重连一次。
    // 只收这一行**自己平台**的那一把：另一家的字段写进来就是脏数据（面板一张表单
    // 也只会提交当前平台那一栏），还会误触发一次无意义的重连。
    const credentialKey = normalizePlatform(binding.platform) === 'feishu' ? 'appSecret' : 'secret'
    if (typeof patch?.[credentialKey] === 'string') {
      const value = patch[credentialKey].trim()
      if (value !== '' && value !== binding[credentialKey]) {
        next[credentialKey] = value
        restart = true
      }
    }

    // 名字走两字段签名再比：手填一个和当前学到的一模一样的名字，字符串没变但
    // 来源从 learned 变成 manual，那也是真的改了（从此不再跟着 @ 更新）。
    let renamed = false
    // 名字一旦被这层调用过，内存里的 `displayNameUpdatedAt` 就已经动了：哪怕最终
    // 值没变，也得落盘，否则文件与内存从这一刻开始各说各话。
    let nameDirty = false
    if (typeof patch?.displayName === 'string') {
      const before = `${binding.displayName || ''}\u0000${binding.displayNameSource || ''}`
      const result = state.setDisplayName(id, patch.displayName)
      nameDirty = result.ok
      renamed = result.ok && `${binding.displayName || ''}\u0000${binding.displayNameSource || ''}` !== before
      if (renamed) {
        log.info(
          `binding ${id}: display name → ${describeName(binding.displayName)}`
          + `（${binding.displayNameSource === 'manual' ? '手填，@ 消息不再改它' : '已清空，恢复自动学习'}）`,
        )
      }
    }

    if (Object.keys(next).length === 0 && !renamed && !nameDirty) return { id, restarted: false, renamed: false }

    state.patchBinding(id, next)
    if (typeof patch?.prompt === 'string' && patch.prompt.trim() !== '') {
      state.rememberPrompt(accountIdOf(binding), patch.prompt)
    }
    if (restart) {
      // A secret change is only real once the connection reconnects with it.
      const connection = bots.get(id)
      if (connection !== undefined) {
        try {
          connection.stop()
        } catch {
          // ditto
        }
        bots.delete(id)
      }
      if (bindingByAccount.get(accountKeyOf(binding)) === id) bindingByAccount.delete(accountKeyOf(binding))
      ensureBot(state.getBinding(id))
    }
    persist()
    return { id, restarted: restart, renamed }
  }

  /**
   * @param {{ defaultPrompt?: string }} patch
   * @returns {{ defaultPrompt: string }}
   */
  function setSettings(patch) {
    if (typeof patch?.defaultPrompt === 'string' && !state.setDefaultPrompt(patch.defaultPrompt)) {
      throw new BridgeError(400, '默认提示词不能是空的')
    }
    persist()
    return { defaultPrompt: state.settings.defaultPrompt }
  }

  function importAssets(body) {
    const dir = typeof body?.dir === 'string' && body.dir.trim() !== ''
      ? body.dir.trim()
      : (typeof config.assetImportDir === 'string' ? config.assetImportDir.trim() : '')
    if (dir === '') throw new BridgeError(400, '请提供交接目录（dir）')
    let added = 0
    try { added = importHandoffDir(assetStore, dir) } catch (error) {
      throw new BridgeError(400, `导入失败：${error && error.message || error}`)
    }
    log.info(`assets: imported ${added} new asset(s) from ${dir}`)
    return { added, total: assetStore.summary().total, summary: assetStore.summary() }
  }

  // ── boot: once the file exists it owns the table ───────────────────
  // A missing file is first boot, so the YAML bindings are seeded into it. A
  // present file — even one carrying an empty list — wins: otherwise deleting
  // the last row would resurrect the config's rows on the next restart.
  if (config.demo === true) {
    log.info('demo mode: state file neither read nor written')
  } else {
    const loaded = store.load()
    if (loaded.found && loaded.data !== null) {
      const count = state.loadPersisted(loaded.data)
      // Report the file's own timestamp: this process has not written yet, but
      // the table the panel shows *is* that file's table.
      state.setPersistence({ path: stateFile, savedAt: Number(loaded.mtime) || 0, error: null })
      log.info(`state file ${stateFile}: ${count} binding(s), mtime ${new Date(Number(loaded.mtime) || 0).toISOString()}`)
    } else {
      if (loaded.error) log.warn(`state file ${stateFile} unusable (${loaded.error}); keeping config bindings`)
      else log.info(`state file ${stateFile}: seeded ${state.listBindings().length} binding(s) from config`)
      persist()
    }
  }

  // One listener per agent event, filtered inside the router by session id.
  for (const name of AGENT_EVENTS) {
    ctx.effect(() => {
      const off = ctx.on(name, payload => {
        try {
          router.handleAgentEvent(name, payload)
        } catch (error) {
          log.warn(`${name} handler failed: ${error && error.message || error}`)
        }
      })
      return typeof off === 'function' ? off : () => {}
    }, `wecom-bridge: ${name}`)
  }

  // Heartbeat: refreshed once a second. The panel decides staleness on its own
  // clock, so a stalled plugin reads as "桥掉线" without the host having to
  // report anything (PRD D14).
  ctx.effect(() => state.start(), 'wecom-bridge: heartbeat')

  // Attach every configured binding. A binding that cannot reach its session is
  // left visible in the table as an error row instead of failing the plugin.
  // Attachment is staggered: each resume publishes a session, and two
  // publications in flight at once are what makes listeners collide with the
  // announcement window.
  let first = true
  for (const binding of state.listBindings()) {
    ensureBot(binding)
    if (!first) await new Promise(resolve => setTimeout(resolve, 400))
    first = false
    try {
      const agent = await resolveAgent(binding.sessionId)
      state.patchBinding(binding.id, {
        sessionTitle: sessionTitleOf(agent) || binding.sessionTitle || agent.session?.header?.title || '',
        // 任一格有地址就算认过了（群或私聊）；两格都空才是 `awaiting_chat`，
        // 等第一条真实帧来认领。
        state: binding.chatId || binding.senderId ? 'active' : 'awaiting_chat',
        // 2026-12-21 本地改动（个人 agent 双入口）：刚启动，上一进程的轮次不可能
        // 还活着，把 `running` 归位。否则文件里残留的一行会永远显示「运行中」——
        // 10 分钟超时计时器随进程一起没了，没有别的路径能把它改回来。
        turn: 'idle',
        // **这里刻意不写 `lastError: null`**（2026-12-14 复审发现）。这个进程刚起来，
        // 内存里不可能有上一轮留下的错误，所以那一刻的 `lastError` 只可能是
        // `ensureBot` 刚刚写的真事（凭据不全 / 平台名不对 / 适配器报的连接错误）。
        // 会话接上并不能证明机器人连上了——两条链是分开的。清掉它，面板就变成
        // 「离线、无原因」，而这正是评审 P2 抱怨的那一格。
      })
      router.attach(binding.id, agent)
    } catch (error) {
      const reason = String(error && error.message || error)
      log.warn(`binding ${binding.id}: session ${binding.sessionId} unavailable: ${reason}`)
      router.markSessionLost(binding.id, reason)
    }
  }

  // HTTP surface for the panel, plus the inbound test seam when the deployment
  // opts in. The seam goes through `router.handleInbound`, so what it exercises
  // is the production path; only the outbound call cannot succeed without a live
  // connection.
  //
  // 每次都问连接**自己**的状态，而不是信最后一次回调：SDK 内部一个监听器抛异常
  // 就能吞掉一次状态回调，而面板不能因此显示与事实相反的颜色。平台适配器的
  // `getStatus()` 就是为此存在的（飞书那边它还会去问 SDK）。
  const refreshBotStates = () => {
    for (const [bindingId, connection] of bots) {
      const live = connection?.getStatus?.() === 'online' ? 'online' : 'offline'
      const binding = state.getBinding(bindingId)
      if (binding !== undefined && binding.botState !== live) {
        state.patchBinding(bindingId, { botState: live })
      }
    }
  }

  // 名字是会变的：`/rename` 改标题、自动起名把首句占位符换掉、在侧边栏重命名，
  // 每一种都会产生一条新的 `session/title`。面板只认这张表，所以**每次出快照都
  // 重读一次实时标题**——否则表里说「桥测-A」、侧边栏说「BOT10」，人就以为是两个
  // 会话（2026-11-18 实测：rename 成功，表里不动，因为这一列只是绑定时抓的副本）。
  //
  // 读不到就留旧值：会话没在跑、宿主没有 `sessionTitle` 服务时都读不到，宁可旧名
  // 也不要空名（空名会让面板显示「未命名会话」，比旧名更难认）。
  const refreshSessionTitles = () => {
    let changed = false
    for (const binding of state.listBindings()) {
      const live = typeof ctx.agents?.get === 'function' ? ctx.agents.get(binding.sessionId) : undefined
      if (live === undefined || live === null) continue
      const title = sessionTitleOf(live)
      if (title === '' || title === binding.sessionTitle) continue
      if (state.patchBinding(binding.id, { sessionTitle: title })) changed = true
    }
    // 标题是外部事实（会话真的叫这个），不是本进程的判断，所以值得落盘；
    // 只有真变了才写，比心跳还稀。
    if (changed) persist()
  }

  const hooks = {
    onBeforeState: () => {
      refreshBotStates()
      refreshSessionTitles()
    },
    // The mutating surface (P5). These throw `BridgeError`; `api.js` turns the
    // status into an HTTP code and the message into the form's error line.
    listSessions,
    bind,
    unbind,
    update,
    setSettings,
    listAssets: () => assetView(),
    importAssets,
    ...(config.probe === true
      ? {
          onProbeInbound: async request => {
            const bindingId = String(request?.bindingId || '')
            const binding = state.getBinding(bindingId)
            if (binding === undefined) return { ok: false, error: `unknown binding ${bindingId}` }
            const msgid = String(request?.msgid || `probe-${Date.now()}`)
            const chatId = String(request?.chatId || `probe-chat-${bindingId}`)
            // 这个网口是**测试缝**，不是第二条生产入口：它造一条归一化后的入站消息，
            // 走的是与适配器完全相同的 `router.handleInbound`。归一化本身在适配器里
            // （企微 ingest / 飞书 feishu-normalize），各自的测试覆盖。
            const inbound = {
              msgid,
              chatId,
              senderId: 'probe-user',
              chatType: request?.chatType === 'single' ? 'single' : 'group',
              text: String(request?.text || ''),
              // 企微的群消息只会在被 @ 时到达，所以这个缝也照企微的事实填。
              mentionsBot: true,
              nameCandidate: '',
              msgtype: 'text',
              quoteText: '',
              attachments: [],
            }
            const frame = { body: { msgid }, headers: {}, probe: true }
            router.handleInbound(bindingId, inbound, {
              frame,
              streamId: `str_${msgid}`,
              msgid,
              chatId,
              chatType: inbound.chatType,
            })
            return { ok: true, bindingId, msgid, state: state.getBinding(bindingId)?.state ?? null }
          },
        }
      : {}),
  }

  // >>> n8n 网口（2026-12-04）
  // n8n 把一封邮件投进这条绑定的会话，拿回这一轮的判定文本；推送另走 /n8n/push。
  const readN8nToken = () => {
    const home = String(process.env.DSH_HOME || '/home/dsh/.dsh')
    try {
      return readFileSync(path.join(home, 'wecom-bridge', 'n8n-token'), 'utf8').trim()
    } catch {
      return ''
    }
  }
  const resolveN8nBinding = () => {
    const wanted = String(config.n8nBindingId || '')
    if (wanted !== '') return state.getBinding(wanted)
    const botId = String(config.n8nBotId || '')
    if (botId !== '') return state.listBindings().find(binding => binding.botId === botId)
    return state.listBindings()[0]
  }
  /**
   * n8n 网口要的「机器人句柄」：`n8n.js` 只用一个方法（`sendMessage(chatId, body)`），
   * 而那是**企微专属**的主动推送（markdown）。平台层没有对应物，所以这里做最小
   * 适配——`n8n.js` 一个字没改：
   *
   * - 企微行：原样给出连接对象（行为与改造前完全一致）；
   * - 飞书行 / 未知平台：给一个「会说人话」的替身。不这么做，n8n 收到的会是
   *   `bot.sendMessage is not a function`——一条查不出所以然的 500。
   *
   * @param {string} bindingId
   * @returns {any}
   */
  function n8nBotHandle(bindingId) {
    const connection = bots.get(bindingId)
    if (connection === undefined) return undefined
    if (typeof connection.sendMessage === 'function') return connection
    const label = platformLabel(state.getBinding(bindingId)?.platform)
    return {
      async sendMessage() {
        throw new Error(`${label}的绑定不支持 n8n 主动推送（这条通道只对企业微信可用）`)
      },
    }
  }

  const n8nPort = createN8nPort({
    ctx,
    log,
    resolveAgent: sessionId => resolveAgent(sessionId),
    getBot: n8nBotHandle,
    bindingFor: resolveN8nBinding,
    readToken: readN8nToken,
  })
  ctx.effect(() => n8nPort.mount(), 'wecom-bridge: n8n port')
  // <<< n8n 网口

  ctx.effect(() => registerApi(ctx, state, hooks), 'wecom-bridge: http api')

  // Teardown: sockets and timers must go with the plugin.
  ctx.effect(() => () => {
    router.dispose()
    // The store debounces, so a row added seconds before unload is still only
    // queued; write it out rather than lose the user's edit to a restart.
    try {
      store.flush()
    } catch {
      // Shutdown must not throw.
    }
    for (const connection of bots.values()) {
      try {
        connection.stop()
      } catch {
        // Disposal must not throw during unload.
      }
    }
    bots.clear()
    bindingByAccount.clear()
    // Agents resumed by this plugin were resumed through ctx.root and belong
    // to host lifetime. Do NOT dispose them here: another client may still own
    // an open session / running turn, and plugin reload must not abort it.
  }, 'wecom-bridge: sockets')

  const snapshot = state.snapshot()
  log.info(
    `ready: ${snapshot.rows.length} binding(s)${snapshot.demo ? ' (demo data)' : ''}, `
    + `${bots.size} connection(s), heartbeat ${snapshot.bridge.heartbeatMs}ms`,
  )

  // 出站工具的装配面（design §2）。`index.js` 拿这两个出口去注册 `wecom_send_file`；
  // 工具注册放在 `index.js`，是因为「宿主有没有 `ctx.tools`」是加载期的事实，
  // 而这个函数在 demo / 无工具宿主里都该照常跑完。
  return {
    log,
    findBindingBySession,
    sendAttachment: (bindingId, file) => router.sendAttachment(bindingId, file),
  }
}
