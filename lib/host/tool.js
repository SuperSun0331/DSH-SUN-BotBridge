/**
 * `wecom_send_file` —— 给 agent 的「把文件发回群」工具。
 *
 * 工具面是这次需求的**触发机制**（PRD D1）：模型自己决定发什么、什么时候发，
 * 失败作为工具结果回去，由它决定怎么跟群里解释。桥不解析正文、不嗅探 outbox。
 *
 * 这个模块只做三件事：
 *
 * 1. 把参数 / 结果的形状讲给模型听；
 * 2. 把 `exec.agent.session` 翻成一个 binding（没有绑定就报错，绝不静默丢弃）；
 * 3. 把「能不能发」交给 `outbound.resolveWorkspaceFile` 一次判死，再交给
 *    `router.sendAttachment`。
 *
 * `defineTool` 来自 `@deepseek-ai/dsh-tools`。它**不一定与这个插件同级**——三方
 * 插件是用 tgz 装进 profile 的，宿主的包可能嵌在 `dsh` 自己的安装目录里（同一个
 * 事实 `message.js` 已经踩过一次）。所以这里按同一套写法处理：能拿到真实现就用，
 * 拿不到就退回一个同形状的兜底，**绝不让一个工具声明把入站一起拖死**（PRD R7 /
 * 兼容性 §5：宿主没有 `ctx.tools` 时只 warn 并跳过注册）。
 */
import { resolveWorkspaceFile } from './outbound.js'

/** 工具名。README、测试、模型看到的都是这一个字符串。 */
export const SEND_FILE_TOOL = 'wecom_send_file'

/**
 * 参数 / 结果形状（`defineTool` 的入参）。
 *
 * 抽成纯数据是为了让「形状」本身可以被断言，而不用把注册流程跑一遍。
 */
const PARAMETERS = {
  path: {
    type: 'string',
    required: true,
    description:
      '要发送的文件：会话工作区内的相对路径（例如 attachments/截图.png），或工作区内的绝对路径。'
      + '目录、工作区之外的路径、超过 48 MiB 的文件都会被拒绝。',
  },
}

/** 结果形状：`{ name, kind, bytes, mediaId, via }`（design.md §3）。 */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
      name: { type: 'string', required: true, description: '真正发出的文件名（聊天窗口里显示的就是它）。' },
      kind: { type: 'string', required: true, enum: ['image', 'file'], description: '实际使用的媒体类型。' },
      bytes: { type: 'integer', required: true, description: '发出的字节数。' },
      mediaId: { type: 'string', required: true, description: '平台媒体 key（企微临时素材 id / 飞书 image_key 或 file_key；不要持久化）。' },
      via: {
        type: 'string',
        required: true,
        enum: ['reply', 'push'],
        description: 'reply = 回给本轮触发消息；push = 主动推送到绑定会话（按本回合来源 → 私聊格 → 群格选目标）。',
    },
  },
}

/**
 * 把「作者写法」的值 schema 编译成宿主认的 JSON Schema 子集。
 *
 * 作者写法里 `required: true` 写在**属性**上（`{ path: { type, required: true } }`），
 * 编译之后要变成对象节点上的 `required: [...]` 数组——`ctx.tools.register()` 会拿
 * `assertSupportedJsonSchema` 检查这份 schema，而 `required` 出现在非 object 节点上
 * 是**违规**的（真 `defineTool` 就是干这个编译的）。
 *
 * 只覆盖本插件用到的那一小撮：object / 标量 / enum / array(one level)。
 *
 * @param {any} spec
 * @returns {any}
 */
function compileSchema(spec) {
  if (spec === null || typeof spec !== 'object') return spec
  const node = {}
  for (const [key, value] of Object.entries(spec)) {
    // 只由所在的属性表处理；其余（type / description / enum / additionalProperties…）原样带过去。
    if (key === 'required' || key === 'properties' || key === 'items') continue
    node[key] = value
  }

  if (node.type === 'object' && spec.properties !== undefined && spec.properties !== null) {
    const properties = {}
    const required = []
    for (const [name, child] of Object.entries(spec.properties)) {
      const { required: isRequired, ...rest } = child ?? {}
      properties[name] = compileSchema(rest)
      if (isRequired === true) required.push(name)
    }
    node.properties = properties
    if (required.length > 0) node.required = required
  }
  if (node.type === 'array' && spec.items !== undefined) node.items = compileSchema(spec.items)
  return node
}

/**
 * 兜底版 `defineTool`：把参数 / 结果的长相编译成宿主认的 JSON Schema，其余原样
 * 传下去。
 *
 * 只在真实现解析不到时使用（见文件头）。它刻意**不做**参数校验：`execute` 自己
 * 会把空路径判成一句中文错误，而这里少一层校验不影响「发不出去」这件事。
 *
 * @param {any} options
 * @returns {any} 与 `ctx.tools.register` 兼容的工具定义
 */
function replicaDefineTool(options) {
  return {
    name: options?.name,
    description: options?.description,
    parameters: compileSchema({ type: 'object', properties: options?.parameters ?? {} }),
    output: {
      schema: compileSchema(options?.output?.schema),
      render: options?.output?.render,
    },
    ...(typeof options?.presentCall === 'function' ? { presentCall: options.presentCall } : {}),
    async execute(args, exec) {
      return options.execute(args ?? {}, exec)
    },
  }
}

/** @type {Function | null} 解析一次就够：模块的可用性不会在进程里变。 */
let cachedDefineTool = null

/**
 * 拿 `defineTool`：真实现优先，拿不到就兜底。
 *
 * @returns {Promise<Function>}
 */
async function resolveDefineTool() {
  if (cachedDefineTool !== null) return cachedDefineTool
  try {
    const mod = await import('@deepseek-ai/dsh-tools')
    if (typeof mod?.defineTool === 'function') {
      cachedDefineTool = mod.defineTool
      return cachedDefineTool
    }
  } catch {
    // 预期之内：插件目录旁边没有宿主的包（三方插件的常见形态）。
  }
  cachedDefineTool = replicaDefineTool
  return cachedDefineTool
}

/**
 * 读出宿主的工具注册表（`ctx.tools`）。
 *
 * `tools` **没有**写进 `inject`：声明成依赖就等于「宿主没有工具服务时整个桥不
 * 加载」，入站会跟着一起死。所以这里按三条路探测，任何一条读不到都只是
 * `undefined`，绝不抛：`ctx.tools` 直取 → `ctx.reflect.get(name, false)`（本插件
 * `runtime.js` 的 `readService` 写法）→ `ctx.get(name)`。cordis v4 里前两条返回
 * 同一个对象；老版本可能对没声明的服务直接抛，所以都包了 try。
 *
 * @param {any} ctx
 * @returns {any} 注册表，或 `undefined`
 */
function readTools(ctx) {
  try {
    const direct = ctx?.tools
    if (direct !== undefined && direct !== null) return direct
  } catch {
    // 没声明 `tools` 的宿主可能在这里抛：继续试下一条路。
  }
  try {
    const viaReflect = ctx?.reflect?.get?.('tools', false)
    if (viaReflect !== undefined && viaReflect !== null) return viaReflect
  } catch {
    // 宿主没有 reflect：继续。
  }
  try {
    return (typeof ctx?.get === 'function' ? ctx.get('tools') : undefined) ?? undefined
  } catch {
    return undefined
  }
}

/**
 * 这个工具的定义（`defineTool` 的入参）。
 *
 * 单独拆出来是为了让形状可以被断言、也可以拿去和「真的 `defineTool`」对一遍，
 * 而不用把注册流程跑起来（注册要一个宿主 context）。
 *
 * @param {{ findBindingBySession: (sessionId: string) => any,
 *   sendAttachment: (bindingId: string, file: any) => Promise<any> }} deps -
 *   由 `runtime.js` 装配出来的两个出口
 * @returns {any}
 */
export function buildToolOptions(deps) {
  return {
    name: SEND_FILE_TOOL,
    description:
        '把会话工作区里的一个文件发回这个会话绑定的会话（企业微信或飞书，群或私聊）。一次调用发一个文件；'
      + '.png/.jpg/.jpeg/.gif/.webp 以图片消息发出，其余一律以文件消息发出（pdf、docx、xlsx、zip、log 一样）。'
        + '只接受工作区内的普通文件；企微单文件不超过 48 MiB，飞书图片不超过 10 MB、其它文件不超过 30 MB。发出即不可撤回。',
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      /**
       * 一句人话：发了什么 / 多大 / 走哪条通道。
       *
       * @param {any} _args
       * @param {any} value
       */
      render(_args, value) {
        const label = value?.kind === 'image' ? '图片' : '文件'
        const channel = value?.via === 'push' ? '主动推送' : '回复触发消息'
        return [{
          type: 'text',
            text: `已把${label} ${value?.name}（${value?.bytes} 字节）发到绑定的会话（${channel}）。`,
        }]
      },
    },
    /** 与 `image_generate` 同风格的通用卡片。 */
    presentCall(args) {
      return {
        card: 'generic',
          title: '发送文件到绑定会话',
        kind: 'other',
        rawInput: { path: args?.path ?? null },
      }
    },
    /**
     * @param {{ path?: string }} args
     * @param {{ agent?: any, signal?: AbortSignal }} exec
     */
    async execute(args, exec) {
      const requested = args?.path === undefined || args.path === null ? '' : String(args.path).trim()
      if (requested === '') throw new Error('没有指定要发送的文件路径')

      const session = exec?.agent?.session
      const sessionId = typeof session?.id === 'string' && session.id !== ''
        ? session.id
        : (typeof exec?.agent?.id === 'string' ? exec.agent.id : '')
        if (sessionId === '') throw new Error('这个会话没有绑定 IM 会话（企业微信或飞书）')

        const binding = deps.findBindingBySession(sessionId)
        if (binding === undefined || binding === null) throw new Error('这个会话没有绑定 IM 会话（企业微信或飞书）')

      // 从这里开始才碰文件。越界 / 目录 / 不存在 / 超大都在这一行里判死
      // （PRD R2/R4）：一个字节都不会上传，群里也不会多出半条附件消息。
      const file = await resolveWorkspaceFile(session?.header?.cwd, requested)

      // 取消已经被请求：马上停下来，别开始一次几十秒的上传。注意**上传过程本身
      // 无法取消**——SDK 的 `uploadMedia` 没有取消参数，一旦开始就只能等它跑完。
      if (exec?.signal?.aborted === true) throw new Error('这一轮已经取消了，文件没有发出去')

      return deps.sendAttachment(binding.id, file)
    },
  }
}

/**
 * 注册 `wecom_send_file`。
 *
 * @param {any} ctx - 插件上下文；只用到 `tools`。
 * @param {{ findBindingBySession: (sessionId: string) => any,
 *   sendAttachment: (bindingId: string, file: any) => Promise<any>,
 *   log?: any }} deps - 由 `runtime.js` 装配出来的出口（`log` 可有可无）
 * @returns {Promise<boolean>} 是否真的注册上了（`false` = 宿主没有工具服务）
 */
export async function registerTools(ctx, deps) {
  const tools = readTools(ctx)
  if (tools === undefined || typeof tools.register !== 'function') return false

  const defineTool = await resolveDefineTool()
  // 兜底和真实现**有一处可见差异**：真 `defineTool` 会在 `execute` 之前跑参数
  // 校验（`{ path: 123 }` ⇒ `INVALID_ARGS`），兜底不跑。而这条分支在真宿主里也
  // 很可能命中（三方插件的目录旁边通常没有宿主的包），所以不能静默——出问题时
  // 至少要能从日志里看出「注册的是兜底定义」。
  if (defineTool === replicaDefineTool) {
    try {
      deps?.log?.warn?.(
        'wecom_send_file：没有解析到 @deepseek-ai/dsh-tools，用内置兜底定义注册'
        + '（形状一致，少了宿主侧的参数校验）',
      )
    } catch {
      // 日志不许成为故障点。
    }
  }

  tools.register(defineTool(buildToolOptions(deps)))
  return true
}
