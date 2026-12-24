import { applyWecomBridge } from './host/runtime.js'
import { registerTools } from './host/tool.js'
import { registerBundledSkillProvider } from './host/skills.js'

/**
 * BotBridge (机器人桥): bind your own DSH sessions to WeCom / Feishu bots.
 *
 * The bridge is a switchboard, not a task machine — it never creates sessions.
 */
export const name = 'sun-botbridge'

/**
 * `webServer` carries the panel's polling routes; `agents` is the live-session
 * registry the bridge injects into. `sessionController` is consulted
 * opportunistically (see `runtime.js`) so the plugin still loads without it.
 *
 * `tools` is deliberately **not** listed: declaring it would mean "do not load
 * this plugin until the host serves a tool registry", and a host without one
 * would lose the whole inbound path just because the outbound tool cannot be
 * registered. It is probed instead, and a miss costs one warning (§5 of the
 * design).
 */
export const inject = ['webServer', 'agents']

/**
 * @param {any} ctx
 * @param {object} config - `{ demo?: boolean, defaultPrompt?: string }`
 */
export async function apply(ctx, config = {}) {
  const bridge = await applyWecomBridge(ctx, config ?? {})

  // 给 AI 的用法引导（内置 skill）——注册不上只是没有这份引导，不影响入站。
  try {
    const disposeSkill = registerBundledSkillProvider(ctx)
    if (typeof ctx.effect === 'function') ctx.effect(() => disposeSkill)
  } catch (error) {
    bridge?.log?.warn?.(`botbridge 使用引导 skill 注册失败：${error && error.message || error}`)
  }

  // 出站工具是**附加能力**：注册不上只是没这个工具，入站照常跑。所以放在装配
  // 之后（启动顺序不变），并且没有任何一条路径会因为这里失败而抛给宿主。
  let registered = false
  try {
    registered = await registerTools(ctx, bridge)
  } catch (error) {
    bridge?.log?.warn?.(`wecom_send_file 注册失败：${error && error.message || error}`)
    return
  }
  if (!registered) {
    bridge?.log?.warn?.('宿主没有可用的 tools 服务：wecom_send_file 未注册（入站不受影响）')
    return
  }
  bridge?.log?.info?.('wecom_send_file 已注册：可以把会话工作区里的文件发回群')
}
