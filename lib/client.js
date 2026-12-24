window.__ModuleLoader__.load({
  id: "dsh-sun-botbridge",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
/**
 * WeCom bridge — client half.
 *
 * Three registrations, one `id` (the tab type's id is also the key both keyed
 * seats dispatch on):
 *
 *   1. `ctx.sidebarRightTabs.register({ id, kind, title, guide })` — what the
 *      tab type *is*. The `guide` entry is the card the right sidebar's "开始"
 *      list renders, which is how the bridge is reached before any tab exists.
 *   2. `ctx.slots.register({ name: 'sidebar.right.pane.tab', key: id }, Body)`
 *      — the body.
 *   3. `ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: id },
 *      Title)` — the chip.
 *
 * The body is lazily mounted and deliberately has **no** `keepMounted`: an
 * unvisited tab never renders, so it never polls. Once mounted it polls the
 * host every 3s. Everything below is resolved at call time, never at
 * file-evaluation time, because `scripts/build-client.mjs` concatenates this
 * script into the bundle's single factory scope.
 *
 * Presentation: the view is a table with three columns — 会话 · 企微桥 · 机器人 —
 * and a header line that names each one. Only three islands carry those names:
 * the left column header is a button, the right column header is a button, and
 * the bridge is **one** island that runs from the top of the table to its
 * bottom, unbroken, no matter how many bindings there are. The bindings are the
 * rows it passes: a session circle on the left, a bot circle on the right, and
 * the pillar standing between them the whole way down.
 *
 * That is the bridge: one span, many crossings. Pressing any island opens its
 * detail under the table.
 */

// The module loader hands each factory a `require` bound to the host's shared
// module graph; `react` is declared in this package's `dsh.client.external`, so
// it resolves to the same React instance the rest of the shell renders with.
// There are no React globals in the factory scope — referring to bare `React`
// or a bare hook throws a ReferenceError the moment a slot entry mounts.
const React = require("react")
const { useEffect, useMemo, useState } = React

/** The tab type's id and kind. One value, so the three stages cannot drift. */
const BRIDGE_TAB_ID = "sun-botbridge"
const BRIDGE_TAB_KIND = "sun-botbridge"
const BRIDGE_TAB_TITLE = "机器人桥"
const BRIDGE_TAB_DESCRIPTION = "会话 ⇄ 企微机器人 / 飞书机器人 / 邮箱"

/** Where the panel reads its state. Must match `lib/host/api.js`. */
const STATE_PATH = "/api-wecom-bridge/state"
const SESSIONS_PATH = "/api-wecom-bridge/sessions"
const BIND_PATH = "/api-wecom-bridge/bind"
const UNBIND_PATH = "/api-wecom-bridge/unbind"
const UPDATE_PATH = "/api-wecom-bridge/update"
const ASSETS_PATH = "/api-wecom-bridge/assets"
const ASSETS_IMPORT_PATH = "/api-wecom-bridge/assets/import"

/** Panel poll period. The host heartbeat is 1s; 3s is plenty for a dashboard. */
const POLL_MS = 3000

/** A bridge heartbeat older than this reads as offline (PRD D14). */
const BRIDGE_STALE_MS = 5000

/**
 * POST one JSON body and unwrap the host's `{ ok, error }` envelope.
 *
 * The bridge answers a refusal with a status *and* a message meant for a human,
 * so the thrown error is what the form shows verbatim — there is no translation
 * layer between the host's reason and the user.
 */
async function postJson(path, body) {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body || {}),
  })
  let payload = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (!response.ok || (payload !== null && payload.ok === false)) {
    throw new Error((payload && payload.error) || `HTTP ${response.status}`)
  }
  return payload || {}
}

const COLORS = {
  running: "#d29922",
  waiting: "#2da44e",
  error: "#f85149",
  unknown: "#8b949e",
  online: "#2da44e",
  offline: "#f85149",
  dim: "#8b949e",
}

const SESSION_TEXT = { running: "运行中", waiting: "等待中", error: "异常", unknown: "未知" }
const BOT_TEXT = { online: "在线", offline: "掉线" }

function arrayOf(value) {
  return Array.isArray(value) ? value : []
}

function textOf(value, fallback) {
  return typeof value === "string" && value !== "" ? value : (fallback || "")
}

function sessionColor(state) {
  return COLORS[state] || COLORS.unknown
}

/**
 * A short id worth showing.
 *
 * Session ids are `session-<uuid>`; the first eight characters are the constant
 * prefix, so slicing the raw id renders "session-" for every row and the column
 * carries no information at all.
 */
function shortSessionId(id) {
  const text = String(id || "")
  return (text.startsWith("session-") ? text.slice(8) : text).slice(0, 8)
}

/** `aibDEMO000000...` → `aibDEMO…`: the bot id is long and only its head is useful. */
function shortBotId(id) {
  const text = String(id || "")
  return text.length > 14 ? `${text.slice(0, 8)}…${text.slice(-4)}` : text
}

/** `aibDEMO000000…e3f9` → `e3f9`: the tail is what tells two same-named bots apart (R2). */
function tailBotId(id) {
  const text = String(id || "")
  return text.length > 4 ? text.slice(-4) : text
}

/** `wrDEMO0000…demoGrp` → `demoGrp`: 群 id 的尾 6 位，够人对上群，又不用把整串铺在副行里。 */
function tailChatId(id) {
  const text = String(id || "")
  return text.length > 6 ? text.slice(-6) : text
}

/**
 * 平台：面板只显示宿主已经给出的结论，不自己推导业务。
 *
 * `platform` / `platformLabel` / `appIdTail` 都是 `/state` 那一行上的字段；面板做
 * 的事只有两件——把平台的名字挂成角标，把尾号换成那一行真正有意义的那个。一行是
 * 企微还是飞书由那一行的凭据决定，不由面板猜。
 */
/* 原型链为 null：`platform` 是宿主原样保留的字符串（未知值也不吞掉），
   `constructor` / `toString` 这类值在普通对象上会查到继承函数，面板就会把
   一个函数当文本渲染。无原型表让「查不到就用原值」这条兜底真的成立。 */
const PLATFORM_TEXT = Object.assign(Object.create(null), { wecom: "企业微信", feishu: "飞书", mail: "邮箱" })

/**
 * 平台的中文名：表里有就用表里的，未知值**原样**显示（宿主也是这么做的：把用户
 * 填的 `telegram` 换成「未知」反而让人看不出自己填错了什么）。
 */
function platformName(platform) {
  const key = typeof platform === "string" ? platform.trim().toLowerCase() : ""
  return PLATFORM_TEXT[key] || key || PLATFORM_TEXT.wecom
}

/** 表单里的平台顺序：企业微信在前——它是缺省值，缺省值就该是第一项。 */
const PLATFORM_OPTIONS = ["wecom", "feishu"]

/**
 * 一行的平台。**老快照没有这个字段**（升级瞬间的第一次轮询、浏览器里还挂着的旧
 * 响应），而这一列在接飞书之前只有企微，所以缺省不是「未知」，是企业微信——空白
 * 才是错（AC-1）。
 */
function platformOf(row) {
  const raw = typeof (row && row.platform) === "string" ? row.platform.trim().toLowerCase() : ""
  if (raw !== "") return raw
  /* 老快照/手改文件可能只有 `platformLabel`：分类器（尾号、凭据栏、data-platform）
     必须跟着同一个判定走，不能角标说飞书、其余几处还当企微。 */
  const label = textOf(row && row.platformLabel, "").trim()
  if (label !== "") {
    const lower = label.toLowerCase()
  for (const key of Object.keys(PLATFORM_TEXT)) {
      if (lower === key || label === PLATFORM_TEXT[key]) return key
    }
    return lower
  }
  return "wecom"
}

/** 飞书行 = 应用 id + 应用密钥；那一行的 `botId` 是空的。 */
function isFeishuRow(row) {
  return platformOf(row) === "feishu"
}

/** 角标文案：与 `platformOf` 同一个判定，所以角标与 `data-platform` 永远一致。 */
function platformText(row) {
  return platformName(platformOf(row))
}

/**
 * 主标签后面那个尾号（节点文本，所以不带分隔符）。
 *
 * 企微是 `botId` 尾 4 位（R2：三台同名机器人靠它区分）；飞书一行 = 一个自建应用，
 * `botId` 在飞书行是**空的**，照抄尾 4 位只会得到空白，所以换成宿主给的
 * `appIdTail`（6 位）。没有尾号时返回空串——宁可少一个节点，也不显示 `…undefined`。
 */
function rowTailText(row) {
  if (!isFeishuRow(row)) return tailBotId(row && row.botId)
  const tail = textOf(row && row.appIdTail, "")
  return tail === "" ? "" : `…${tail}`
}

/** 应用 ID 的只读尾号（详情与编辑表单共用）：没有尾号落在破折号，不留 `…undefined`。 */
function appIdTailText(row) {
  const tail = textOf(row && row.appIdTail, "")
  return tail === "" ? "—" : `…${tail}`
}

/** 详情面板「群」那一格的兜底：有群格但平台不回传群名时，说清是谁不回传。 */
function chatFallbackText(row) {
  if (!row || textOf(row.chatId, "") === "") return "未绑定群"
  return isFeishuRow(row) ? "已入群（飞书事件不带群名）" : "已入群（WeCom 不回传群名）"
}

/**
 * 「这一行是哪个账号」的短号：详情面板的标题、解绑确认框用。
 *
 * 企微是机器人 id（`aibDEMO…e3f9`）；飞书只有尾号可用——整串 `appId` 不出网
 * （与 AC-7 同一条口径：面板只显示尾号）。
 */
function shortAccountOf(row) {
  if (platformOf(row) === "mail") return textOf(row && row.email, "邮箱")
  if (!isFeishuRow(row)) return shortBotId(row && row.botId)
  const tail = textOf(row && row.appIdTail, "")
  return tail === "" ? platformText(row) : `${platformText(row)} …${tail}`
}

/**
 * The name shown for one bot row: the learned/manual label when there is one,
 * the group state when there is not, and the bot id's tail-4 always (PRD R2/R3).
 *
 * The tail is not decoration: three bots can all be called 值班助手, and the
 * tail is the only thing on this row that maps a label back to one robot.
 */
function botRowName(row) {
  const name = textOf(row && row.displayName, "")
  if (name !== "") return name
  return row && row.chatName
    ? row.chatName
    : (row && row.chatId
      ? "已入群"
      : (row && row.senderId
        ? "私聊"
        : (row && row.bindingState === "awaiting_chat" ? "待认领" : "未绑定")))
}

/**
 * 副行里那一段「地址」：这一行的两格各认了谁。
 *
 * 一行绑定最多两个地址（群 id + 一个私聊的人），所以副行说的是「两格各认了谁」，
 * 不再是「这一行是什么类型」。两格都能空——群格要等第一次 @，私聊格要等第一条
 * 被准入的私聊——所以必须说得清**还在等哪一个**：一行只认了群却收不到私聊，原因
 * 和「两格都空」完全不同，而这正是「我在私聊里问它为什么不回」唯一能自查的地方
 * （PRD §6）。两格都认了就都写出来，否则「私聊那一格有没有人」在面板上又消失了。
 *
 * 群格沿用原来的群文案：企微不回传群名时，用群 id 尾 6 位辨认。
 */
function addressText(row) {
  const parts = []
  const chatId = textOf(row && row.chatId, "")
  if (chatId !== "") parts.push(`群 ${textOf(row && row.chatName, `…${tailChatId(chatId)}`)}`)
  const senderId = textOf(row && row.senderId, "")
  if (senderId !== "") parts.push(`私聊 ${senderId}`)
  return parts.length === 0 ? "待第一次 @ 或私聊" : parts.join(" · ")
}

/** 会话没了：这一句必须留住，否则「两格都认了却不回话」会看起来像桥坏了。 */
function lostText(row) {
  return row && row.bindingState === "session_lost" ? " · 会话已丢失" : ""
}

/** 副行：机器人的活状态 + 两格地址（+ 会话丢失）。 */
function botSubText(row) {
  if (platformOf(row) === "mail") {
    return `${BOT_TEXT[row.botState] || textOf(row.botState, "未知")} · ${textOf(row.email, "邮箱")}`
  }
  return `${BOT_TEXT[row.botState] || textOf(row.botState, "未知")} · ${addressText(row)}${lostText(row)}`
}

/**
 * Whole label as one string, for `title` and `aria-label` only.
 *
 * The row does **not** render this: the tail is a separate node so that a narrow
 * pane ellipsizes the name instead of the discriminator (see the `.wb-name-tail`
 * rule). Rendering the joined string clipped "· e3f9" first, which is precisely
 * the part three same-named bots cannot lose.
 */
function botRowLabel(row) {
  const base = botRowName(row)
  const tail = rowTailText(row)
  return tail === "" ? base : `${base} · ${tail}`
}

/** 「学到」/「手填」: where the label came from, so a human can judge it (Q3). */
const NAME_SOURCE_TEXT = { learned: "学到", manual: "手填" }

function nameSourceOf(row) {
  const source = row && row.displayNameSource
  return source === "manual" || source === "learned" ? source : ""
}

function timeAgo(at) {
  if (typeof at !== "number" || at <= 0) return ""
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (seconds < 60) return `${seconds} 秒前`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.round(hours / 24)} 天前`
}

function uptimeOf(ms) {
  if (typeof ms !== "number" || ms <= 0) return ""
  const minutes = Math.round(ms / 60000)
  if (minutes < 60) return `${Math.max(1, minutes)} 分钟`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours} 小时`
  return `${Math.round(hours / 24)} 天`
}

/** One `<style>` for the whole view, injected once on first mount. */
function ensureStyles() {
  if (typeof document === "undefined") return
  const ID = "wecom-bridge-styles"
  if (document.getElementById(ID)) return
  const style = document.createElement("style")
  style.id = ID
  style.textContent = `
.wb-root,.wb-card{
  --wb-ink:CanvasText;
  --wb-surface:color-mix(in srgb, CanvasText 6%, Canvas);
  --wb-surface-2:color-mix(in srgb, CanvasText 10%, Canvas);
  --wb-hair:color-mix(in srgb, CanvasText 12%, transparent);
  --wb-hair-soft:color-mix(in srgb, CanvasText 8%, transparent);
  --wb-dim:color-mix(in srgb, CanvasText 55%, transparent);
  --wb-ease:cubic-bezier(.22,1,.36,1);
  /* the island's own shadow: an inset top highlight plus a long, soft drop */
  --wb-lift:inset 0 1px 0 color-mix(in srgb, CanvasText 10%, transparent),
            0 1px 2px color-mix(in srgb, CanvasText 8%, transparent),
            0 12px 22px -16px color-mix(in srgb, CanvasText 45%, transparent);
  /* The shell's skin applies corner-shape: superellipse(1.5) globally, which
     turns every circle into a squircle. The two shores are circles by design,
     so this subtree opts back out. */
  corner-shape:round;
}
.wb-root *{corner-shape:round}
.wb-root{
  padding:12px;font-size:13px;line-height:1.45;color:var(--wb-ink);
  -webkit-font-smoothing:antialiased;user-select:none;container-type:inline-size;
  /* 根只做视口滚动，不再兼任 flex 排版容器：受 max-height 约束的 flex column
     会把 .wb-drawer 当成可收缩子项，配合抽屉的 overflow:hidden 直接把绑定行
     挤没。这里用普通块流，子块按自然高度排列，溢出时由根出唯一一根滚动条。 */
  flex:1 1 auto;min-height:0;max-height:100%;overflow-y:auto;overscroll-behavior:contain;
  scrollbar-width:thin;scrollbar-color:var(--wb-hair) transparent;
}
.wb-root > * + *{margin-top:10px}
.wb-root *,.wb-card *{box-sizing:border-box}

/* ── index card, the way into the tab from "开始" ────────────────── */
.wb-card{display:flex;align-items:center;gap:12px;width:100%;padding:12px 16px;border-radius:20px;
  background:var(--wb-surface);border:1px solid transparent;color:inherit;font:inherit;text-align:left;
  cursor:pointer;transition:transform .25s var(--wb-ease),background .25s var(--wb-ease),border-color .25s var(--wb-ease)}
.wb-card:hover{background:var(--wb-surface-2);border-color:var(--wb-hair);transform:translateY(-1px)}
.wb-card:focus-visible{outline:2px solid color-mix(in srgb,${COLORS.waiting} 55%,transparent);outline-offset:1px}
.wb-card-badge{position:relative;display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;flex:0 0 auto;
  border-radius:12px;background:color-mix(in srgb,CanvasText 8%,Canvas);color:var(--wb-dim);
  transition:color .25s var(--wb-ease),background .25s var(--wb-ease)}
.wb-card:hover .wb-card-badge{color:var(--wb-ink);background:color-mix(in srgb,CanvasText 12%,Canvas)}
.wb-card-titleRow{display:flex;align-items:center;gap:7px}
.wb-card-titleRow .wb-dot{width:6px;height:6px}
.wb-card-body{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 auto}
.wb-card-title{font-weight:600}
.wb-card-desc{font-size:11.5px;color:var(--wb-dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wb-card-go{font-size:16px;line-height:1;color:var(--wb-dim);transition:transform .25s var(--wb-ease)}
.wb-card:hover .wb-card-go{transform:translateX(3px)}

/* ── the table ──────────────────────────────────────────────────────
   Three columns of shapes and no header band over them. The left column
   is one button per binding (a session), the right column is one button
   per binding (a bot), and the middle column is a single button running
   from the table's top edge to its bottom edge: the bridge is one object,
   not one per row. Nothing is written inside a shape that names a column —
   the shapes carry content, the columns are told apart by their glyphs.
   The rows are the crossings the bridge carries. */
.wb-table{
  display:grid;
  /* the middle column is a column, not a hairline — but it only ever holds
     state, so it stays narrower than the plates it carries. Any wider and it
     reads as an empty amber card with three lines floating in it. */
  grid-template-columns:minmax(0,1fr) minmax(88px,0.44fr) minmax(0,1fr);
  grid-auto-rows:minmax(var(--wb-row-h),auto);
  gap:var(--wb-gap);
  --wb-gap:8px;
  --wb-ring:28px;
  --wb-row-h:56px;
  position:relative;isolation:isolate;
}
.wb-cell{position:relative;display:flex;min-width:0}
/* the span: a hairline crossing the gap, so a row reads as docked into the
   bridge rather than as three unrelated slabs standing side by side */
.wb-cell::after{content:"";position:absolute;top:calc(50% - .5px);height:1px;z-index:0;
  width:calc(var(--wb-gap) + 2px);pointer-events:none;
  transition:background .3s var(--wb-ease)}
.wb-cell[data-side="session"]::after{right:calc(-1px - var(--wb-gap));
  background:linear-gradient(90deg,color-mix(in srgb,var(--tone) 30%,transparent),color-mix(in srgb,var(--tone) 58%,transparent))}
.wb-cell[data-side="bot"]::after{left:calc(-1px - var(--wb-gap));
  background:linear-gradient(270deg,color-mix(in srgb,var(--tone) 30%,transparent),color-mix(in srgb,var(--tone) 58%,transparent))}
.wb-cell:hover::after{background:linear-gradient(90deg,color-mix(in srgb,var(--tone) 62%,transparent),color-mix(in srgb,var(--tone) 76%,transparent))}
.wb-cell[data-side="bot"]:hover::after{background:linear-gradient(270deg,color-mix(in srgb,var(--tone) 62%,transparent),color-mix(in srgb,var(--tone) 76%,transparent))}

/* ── an island: one row's shore ────────────────────────────────────
   A slab with the same floating treatment as the bridge: a hairline edge,
   a lit top edge, and a shadow only its own tone can cast. The glyph takes
   the outside edge on both sides, the words stay facing the bridge. */
.wb-node{position:relative;z-index:1;flex:1 1 auto;min-width:0;height:100%;
  display:flex;align-items:center;gap:7px;padding:6px 9px;border-radius:16px;
  border:1px solid var(--wb-hair);
  background:linear-gradient(180deg,color-mix(in srgb,CanvasText 5%,Canvas),color-mix(in srgb,CanvasText 2%,Canvas));
  color:inherit;font:inherit;text-align:left;cursor:pointer;
  user-select:none;-webkit-tap-highlight-color:transparent;
  box-shadow:inset 0 1px 0 color-mix(in srgb,CanvasText 12%,transparent),
    0 1px 2px color-mix(in srgb,CanvasText 8%,transparent),
    0 9px 18px -14px color-mix(in srgb,CanvasText 30%,transparent);
  transition:transform .3s var(--wb-ease),box-shadow .3s var(--wb-ease),
    border-color .3s var(--wb-ease),background .3s var(--wb-ease)}
.wb-node[data-side="bot"]{flex-direction:row-reverse}
/* the shadow stays neutral: a tone-tinted drop at this size reads as a
   coloured light under the slab, not as a shadow */
.wb-node:hover{transform:translateY(-2px);
  border-color:color-mix(in srgb,var(--tone) 46%,transparent);
  background:linear-gradient(180deg,color-mix(in srgb,CanvasText 8%,Canvas),color-mix(in srgb,CanvasText 4%,Canvas));
  box-shadow:inset 0 1px 0 color-mix(in srgb,CanvasText 16%,transparent),
    0 2px 5px color-mix(in srgb,CanvasText 10%,transparent),
    0 16px 26px -18px color-mix(in srgb,CanvasText 40%,transparent)}
.wb-node:focus-visible{outline:none;border-color:color-mix(in srgb,var(--tone) 68%,transparent);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--tone) 18%,transparent)}
.wb-node[data-active="true"]{border-color:color-mix(in srgb,var(--tone) 62%,transparent);
  background:linear-gradient(180deg,color-mix(in srgb,var(--tone) 11%,Canvas),color-mix(in srgb,var(--tone) 3%,Canvas))}

.wb-ring{position:relative;flex:0 0 auto;display:grid;place-items:center;
  width:var(--wb-ring);height:var(--wb-ring);border-radius:50%;
  background:linear-gradient(180deg,color-mix(in srgb,CanvasText 11%,Canvas),color-mix(in srgb,CanvasText 6%,Canvas));
  border:1.5px solid color-mix(in srgb,var(--tone) 50%,transparent);
  box-shadow:inset 0 1px 0 color-mix(in srgb,CanvasText 12%,transparent),
    0 8px 14px -12px color-mix(in srgb,var(--tone) 90%,transparent);
  transition:border-color .3s var(--wb-ease),background .3s var(--wb-ease)}
.wb-node:hover .wb-ring,.wb-node[data-active="true"] .wb-ring{
  border-color:color-mix(in srgb,var(--tone) 80%,transparent);
  background:linear-gradient(180deg,color-mix(in srgb,CanvasText 15%,Canvas),color-mix(in srgb,CanvasText 9%,Canvas))}
.wb-initial{font-size:13px;font-weight:600;line-height:1;color:color-mix(in srgb,CanvasText 88%,Canvas)}
.wb-botglyph{color:color-mix(in srgb,var(--tone) 84%,Canvas);display:block}
.wb-node-t{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1 1 auto}
/* the name and its source badge share the top line: the name ellipsizes, the
   badge never does — "学到/手填" is short and losing it would silently answer
   a different question than the one it was added for (Q3) */
.wb-node-nameRow{display:flex;align-items:center;gap:4px;min-width:0}
.wb-node-name{font-size:11.5px;font-weight:600;line-height:1.25;color:var(--wb-ink);
  min-width:0;flex:1 1 auto;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
/* the bot id's tail-4 is a separate, non-shrinking node: it is the only thing on
   this row that tells three same-named bots apart, so the name ellipsizes first */
.wb-name-tail{flex:0 0 auto;font-size:10px;line-height:1.35;font-variant-numeric:tabular-nums;
  letter-spacing:.02em;white-space:nowrap;color:var(--wb-dim)}
.wb-name-badge{flex:0 0 auto;padding:0 4px;border-radius:5px;font-size:8.5px;font-weight:600;
  line-height:1.55;letter-spacing:.02em;white-space:nowrap;color:var(--wb-dim);
  border:1px solid color-mix(in srgb,CanvasText 14%,transparent)}
.wb-name-badge[data-src="learned"]{color:color-mix(in srgb,${COLORS.waiting} 66%,CanvasText);
  border-color:color-mix(in srgb,${COLORS.waiting} 34%,transparent)}
.wb-name-badge[data-src="manual"]{color:color-mix(in srgb,${COLORS.running} 72%,CanvasText);
  border-color:color-mix(in srgb,${COLORS.running} 36%,transparent)}
/* the platform chip: this table can hold WeCom rows and Feishu rows at once, so
   "which IM is this" is a per-row fact, not a column header. Neutral on purpose —
   every colour on this row already means health (online / offline), and a tinted
   chip here would read as a second verdict on the same binding. */
.wb-name-plat{flex:0 0 auto;padding:0 3px;border-radius:4px;font-size:8px;font-weight:600;
  line-height:1.6;letter-spacing:.02em;white-space:nowrap;color:var(--wb-dim);
  border:1px solid color-mix(in srgb,CanvasText 13%,transparent)}
.wb-node-sub{font-size:10px;line-height:1.2;color:var(--wb-dim);font-variant-numeric:tabular-nums;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  transition:color .3s var(--wb-ease)}
.wb-node:hover .wb-node-sub,.wb-node[data-active="true"] .wb-node-sub{color:color-mix(in srgb,CanvasText 72%,Canvas)}
/* presence: a cut-out dot on the rim, breathing only while alive */
.wb-presence{position:absolute;right:-1px;bottom:-1px;width:9px;height:9px;border-radius:50%;
  border:2px solid Canvas;background:var(--tone);color:var(--tone)}
.wb-presence[data-live="true"]{animation:wb-breathe 2.4s ease-in-out infinite}

/* ── the pillar: one island, the full height of the table ───────────
   This is the bridge and it is a single button: it starts at the first
   row and ends at the last one, so the middle column is one object
   instead of one object per binding. Its content is state, not a title. */
.wb-hub{position:relative;z-index:2;grid-column:2;align-self:stretch;isolation:isolate;
  display:flex;flex-direction:column;align-items:center;justify-content:center;
  gap:9px;padding:10px 7px;border-radius:24px;
  border:1px solid color-mix(in srgb,var(--tone) 26%,var(--wb-hair));
  background:linear-gradient(180deg,
    color-mix(in srgb,var(--tone) 10%,Canvas),
    color-mix(in srgb,var(--tone) 3%,Canvas) 46%,
    color-mix(in srgb,var(--tone) 7%,Canvas));
  color:var(--wb-ink);font:inherit;cursor:pointer;user-select:none;-webkit-tap-highlight-color:transparent;
  box-shadow:inset 0 1px 0 color-mix(in srgb,CanvasText 14%,transparent),
    0 2px 4px color-mix(in srgb,CanvasText 9%,transparent),
    0 18px 30px -22px color-mix(in srgb,var(--tone) 95%,transparent);
  transition:transform .34s var(--wb-ease),box-shadow .34s var(--wb-ease),
    border-color .3s var(--wb-ease),background .3s var(--wb-ease)}
/* the aura the island floats in */
.wb-hub::after{content:"";position:absolute;inset:-14px -11px;z-index:-1;border-radius:32px;pointer-events:none;
  background:radial-gradient(56% 32% at 50% 22%,color-mix(in srgb,var(--tone) 24%,transparent),transparent 72%);
  filter:blur(15px);opacity:.5;transition:opacity .34s var(--wb-ease)}
.wb-hub:hover{transform:translateY(-2px);
  border-color:color-mix(in srgb,var(--tone) 52%,transparent);
  box-shadow:inset 0 1px 0 color-mix(in srgb,CanvasText 18%,transparent),
    0 3px 6px color-mix(in srgb,CanvasText 12%,transparent),
    0 26px 44px -24px color-mix(in srgb,var(--tone) 100%,transparent)}
.wb-hub:hover::after{opacity:.85}
.wb-hub:focus-visible{outline:none;border-color:color-mix(in srgb,var(--tone) 70%,transparent);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--tone) 20%,transparent)}
.wb-hub[data-active="true"]{border-color:color-mix(in srgb,var(--tone) 66%,transparent);
  background:linear-gradient(180deg,color-mix(in srgb,var(--tone) 15%,Canvas),color-mix(in srgb,var(--tone) 5%,Canvas))}
.wb-hub-dot{width:12px;height:12px;border-radius:50%;background:var(--tone);color:var(--tone);flex:0 0 auto;
  box-shadow:0 0 0 4px color-mix(in srgb,var(--tone) 16%,transparent)}
.wb-hub-dot[data-live="true"]{animation:wb-breathe 2.4s ease-in-out infinite}
.wb-hub-state{font-size:11.5px;font-weight:600;line-height:1.2;text-align:center;white-space:nowrap;
  color:color-mix(in srgb,var(--tone) 72%,CanvasText)}
.wb-hub-meta{font-size:10px;line-height:1.25;text-align:center;color:var(--wb-dim);
  font-variant-numeric:tabular-nums;white-space:nowrap}

/* status dot, breathing only while the thing it reports is actually alive */
.wb-dot{width:7px;height:7px;border-radius:50%;flex:0 0 auto;background:currentColor}
.wb-dot[data-live="true"]{animation:wb-breathe 2.4s ease-in-out infinite}
@keyframes wb-breathe{
  0%,100%{box-shadow:0 0 0 0 color-mix(in srgb,currentColor 55%,transparent)}
  55%{box-shadow:0 0 0 5px color-mix(in srgb,currentColor 0%,transparent)}
}

/* ── the detail panel, under the table, one island ────────────────── */
.wb-panel{display:flex;flex-direction:column;gap:8px;padding:11px 12px;border-radius:18px;
  border:1px solid color-mix(in srgb,var(--tone,var(--wb-ink)) 22%,var(--wb-hair));
  background:linear-gradient(180deg,color-mix(in srgb,var(--tone,CanvasText) 8%,Canvas),color-mix(in srgb,CanvasText 4%,Canvas));
  box-shadow:inset 0 1px 0 color-mix(in srgb,CanvasText 12%,transparent),
    0 2px 4px color-mix(in srgb,CanvasText 8%,transparent),
    0 16px 28px -24px color-mix(in srgb,CanvasText 55%,transparent);
  animation:wb-rise .34s var(--wb-ease)}
@keyframes wb-rise{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}
.wb-panel-h{display:flex;align-items:center;gap:7px;
  font-size:9.5px;font-weight:600;letter-spacing:.16em;color:var(--wb-dim)}
.wb-panel-h .wb-dot{width:6px;height:6px}
.wb-panel-x{margin-left:auto;display:grid;place-items:center;width:18px;height:18px;padding:0;
  border-radius:50%;border:1px solid transparent;background:transparent;color:var(--wb-dim);
  font:inherit;font-size:13px;line-height:1;cursor:pointer;
  transition:background .25s var(--wb-ease),color .25s var(--wb-ease)}
.wb-panel-x:hover{background:color-mix(in srgb,CanvasText 10%,transparent);color:var(--wb-ink)}
.wb-facts{display:grid;grid-template-columns:auto minmax(0,1fr);gap:3px 10px;font-size:11.5px}
.wb-fact-k{color:var(--wb-dim);white-space:nowrap}
.wb-fact-v{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;
  overflow:hidden;text-overflow:ellipsis}
.wb-fact-v[data-mono="false"]{font-family:inherit}
/* a wide panel has room for two fact columns; stacking five rows into the
   left third of it wastes the width the pane already paid for */
@container (min-width:520px){
  .wb-facts{grid-template-columns:auto minmax(0,1fr) auto minmax(0,1fr)}
}
.wb-list{display:flex;flex-direction:column;gap:2px}
.wb-item{display:flex;align-items:center;gap:7px;padding:5px 7px;border-radius:10px;
  border:1px solid transparent;background:transparent;color:inherit;font:inherit;text-align:left;
  font-size:11.5px;cursor:pointer;min-width:0;
  transition:background .25s var(--wb-ease),border-color .25s var(--wb-ease)}
.wb-item:hover{background:color-mix(in srgb,CanvasText 7%,transparent)}
.wb-item[data-active="true"]{background:color-mix(in srgb,CanvasText 11%,transparent);border-color:var(--wb-hair)}
.wb-item-t{flex:1 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wb-item-s{font-size:10.5px;color:var(--wb-dim);white-space:nowrap;font-variant-numeric:tabular-nums}
.wb-item-go{font-size:13px;line-height:1;color:var(--wb-dim)}
.wb-alert{margin:0;padding:7px 10px;border-radius:10px;font-size:11.5px;
  background:color-mix(in srgb,${COLORS.error} 14%,transparent);color:${COLORS.error};word-break:break-word}

/* ── the one place the panel writes: the add form and the row editor ─
   Same island language as the detail panel, because this *is* a detail
   panel: it is the row you opened, extended downward with the two fields
   that belong to it. Fields are quiet until focused — the table above is
   the thing being read, not this. */
.wb-form{gap:7px}
.wb-panel-note{font-weight:400;letter-spacing:0;font-size:10px;text-transform:none;opacity:.85}
.wb-field{display:flex;flex-direction:column;gap:3px;min-width:0}
.wb-field-k{font-size:10px;letter-spacing:.04em;color:var(--wb-dim)}
.wb-input,.wb-area{width:100%;padding:6px 9px;border-radius:10px;font:inherit;font-size:11.5px;
  color:var(--wb-ink);background:color-mix(in srgb,CanvasText 4%,Canvas);
  border:1px solid var(--wb-hair);outline:none;user-select:text;-webkit-user-select:text;
  transition:border-color .2s var(--wb-ease),background .2s var(--wb-ease),box-shadow .2s var(--wb-ease)}
.wb-area{resize:vertical;min-height:50px;line-height:1.5;font-family:inherit}
.wb-input:focus,.wb-area:focus{border-color:color-mix(in srgb,var(--tone,CanvasText) 52%,var(--wb-hair));
  background:color-mix(in srgb,CanvasText 7%,Canvas);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--tone,CanvasText) 14%,transparent)}
.wb-input::placeholder,.wb-area::placeholder{color:color-mix(in srgb,CanvasText 36%,transparent)}
select.wb-input{cursor:pointer}
.wb-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.wb-spacer{flex:1 1 auto}
.wb-primary,.wb-ghost{margin:0;padding:5px 12px;border-radius:9px;font:inherit;font-size:11.5px;
  border:1px solid transparent;cursor:pointer;
  transition:background .2s var(--wb-ease),color .2s var(--wb-ease),border-color .2s var(--wb-ease),opacity .2s var(--wb-ease)}
.wb-primary{background:color-mix(in srgb,CanvasText 86%,Canvas);color:Canvas;font-weight:600}
.wb-primary:hover:not(:disabled){background:CanvasText}
.wb-primary:disabled{opacity:.45;cursor:default}
.wb-ghost{background:transparent;border-color:var(--wb-hair);color:var(--wb-dim)}
.wb-ghost:hover:not(:disabled){color:var(--wb-ink);background:color-mix(in srgb,CanvasText 7%,transparent)}
.wb-ghost-danger:hover:not(:disabled){color:${COLORS.error};
  border-color:color-mix(in srgb,${COLORS.error} 45%,transparent);
  background:color-mix(in srgb,${COLORS.error} 12%,transparent)}
.wb-ok{font-size:10.5px;color:${COLORS.online}}
.wb-note{font-size:10.5px;line-height:1.45;color:var(--wb-dim);font-weight:400;letter-spacing:0}
.wb-edit{display:flex;flex-direction:column;gap:6px;margin-top:2px}
.wb-foot-add{color:color-mix(in srgb,CanvasText 74%,Canvas);border-color:var(--wb-hair-soft)}
.wb-empty .wb-primary{margin-top:5px}

/* ── empty + error ───────────────────────────────────────────────── */
.wb-empty{padding:22px 16px;border-radius:18px;border:1px dashed var(--wb-hair);text-align:center;
  font-size:12.5px;color:var(--wb-dim);display:flex;flex-direction:column;gap:6px;align-items:center}
.wb-empty strong{font-weight:600;color:var(--wb-ink);font-size:13px}
.wb-err{padding:8px 12px;border-radius:12px;font-size:11.5px;word-break:break-word;
  background:color-mix(in srgb,${COLORS.error} 14%,transparent);color:${COLORS.error}}
/* the foot carries the only column-level entry left: press a count to list
   that whole column, which is where the header buttons used to lead */
.wb-foot{display:flex;align-items:center;justify-content:center;gap:5px;flex-wrap:wrap;
  font-size:10.5px;color:var(--wb-dim);padding:0 4px}
.wb-foot-go{margin:0;padding:2px 6px;border-radius:7px;border:1px solid transparent;background:transparent;
  color:inherit;font:inherit;cursor:pointer;
  transition:background .25s var(--wb-ease),color .25s var(--wb-ease),border-color .25s var(--wb-ease)}
.wb-foot-go:hover{background:color-mix(in srgb,CanvasText 8%,transparent);color:var(--wb-ink);
  border-color:var(--wb-hair)}
.wb-foot-go[data-active="true"]{background:color-mix(in srgb,CanvasText 11%,transparent);color:var(--wb-ink)}
.wb-foot-sep{opacity:.45}
.wb-foot-hint{opacity:.75}

/* a narrow pane shrinks the pillar first: it is the widest fixed thing here */
@container (max-width:400px){
  .wb-table{--wb-gap:6px;--wb-ring:24px;--wb-row-h:52px}
  .wb-node{padding:5px 7px;gap:6px}
  .wb-node-sub{font-size:9.5px}
  .wb-hub-state{font-size:10.5px}
}
@container (min-width:560px){
  .wb-table{--wb-gap:10px;--wb-ring:32px;--wb-row-h:62px}
  .wb-node{padding:8px 11px;gap:9px}
  .wb-node-name{font-size:12px}
}

/* ── drawers: one tab, three collapsible blocks ───────────────────── */
.wb-drawer{border:1px solid var(--wb-hair);border-radius:18px;overflow:hidden;
  background:linear-gradient(180deg,color-mix(in srgb,CanvasText 5%,Canvas),color-mix(in srgb,CanvasText 2%,Canvas));
  transition:border-color .25s var(--wb-ease),background .25s var(--wb-ease)}
.wb-drawer[data-open="true"]{border-color:color-mix(in srgb,CanvasText 18%,transparent)}
.wb-drawer-head{display:flex;align-items:center;gap:8px;width:100%;margin:0;padding:10px 12px;border:0;
  background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.wb-drawer-head:hover{background:color-mix(in srgb,CanvasText 5%,transparent)}
.wb-drawer-head:focus-visible{outline:2px solid color-mix(in srgb,${COLORS.waiting} 55%,transparent);outline-offset:-2px}
.wb-drawer-caret{flex:0 0 auto;width:12px;text-align:center;font-size:10px;line-height:1;color:var(--wb-dim)}
.wb-drawer-title{font-size:12.5px;font-weight:600;letter-spacing:.02em}
.wb-drawer-meta{margin-left:auto;min-width:0;font-size:10px;font-weight:400;color:var(--wb-dim);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}
.wb-drawer-body{display:flex;flex-direction:column;gap:9px;padding:0 10px 10px;border-top:1px solid var(--wb-hair-soft)}
/* 绑定表横向出血到抽屉边框（原版是 496px 满宽；这里只抵消 body 的 10px 侧留白） */
.wb-drawer-body>.wb-table{margin:0 -10px}
.wb-empty-sm{padding:10px;border-radius:12px;font-size:11px}
.wb-repo{display:flex;flex-direction:column;gap:8px;padding-top:8px}
.wb-repo-top{display:flex;align-items:center;gap:6px}
.wb-repo-top .wb-input{flex:1 1 auto;width:auto;min-width:0}
.wb-repo-top .wb-primary{flex:0 0 auto}
.wb-repo-list{display:flex;flex-direction:column;gap:6px}

@media (prefers-reduced-motion: reduce){
  .wb-hub,.wb-node,.wb-ring,.wb-panel,.wb-card,.wb-dot,.wb-hub-dot,.wb-presence{
    transition:none!important;animation:none!important}
}
`
  document.head.append(style)
}

/**
 * Poll the host snapshot.
 *
 * @param {boolean} active - when false the hook does not even start a timer.
 */
function useSnapshot(active) {
  const [snapshot, setSnapshot] = useState(null)
  const [error, setError] = useState(null)
  // Bumping the nonce restarts the effect, which reloads immediately instead of
  // waiting out the poll interval — that is what makes a just-saved row appear.
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    if (!active) return undefined
    let alive = true
    let timer = null

    const load = async () => {
      try {
        const response = await fetch(STATE_PATH, { credentials: "same-origin", headers: { accept: "application/json" } })
        if (!response.ok) throw new Error(`state HTTP ${response.status}`)
        const body = await response.json()
        if (alive) {
          setSnapshot(body)
          setError(null)
        }
      } catch (caught) {
        if (alive) setError(String((caught && caught.message) || caught))
      }
    }

    load()
    timer = setInterval(load, POLL_MS)
    return () => {
      alive = false
      if (timer !== null) clearInterval(timer)
    }
  }, [active, nonce])

  return { snapshot, error, reload: () => setNonce(current => current + 1) }
}

/**
 * Judge the bridge's liveness from the *panel's* clock. A heartbeat that stopped
 * advancing means the plugin's scheduling stalled — the panel must be able to
 * see that without the stuck process reporting it.
 */
function bridgeIsOnline(snapshot) {
  if (snapshot === null) return false
  const beatAt = snapshot.bridge && snapshot.bridge.beatAt
  if (typeof beatAt !== "number") return false
  return Date.now() - beatAt < BRIDGE_STALE_MS
}

function Dot({ color, live }) {
  return React.createElement("span", {
    className: "wb-dot",
    style: { color },
    "data-live": live === true ? "true" : "false",
  })
}

/**
 * The four tones a shape or a panel can take. Each caller picks the tone of the
 * thing it draws — a row's session circle is the session's colour, its bot
 * circle is the bot's — so this map is a name → colour table, not a verdict.
 */
const TONE_COLOR = { ok: COLORS.online, warn: COLORS.running, bad: COLORS.error, none: COLORS.unknown }

/** The pillar's tone, which is the whole table's: the bridge outranks a row. */
function bridgeTone(rows, online) {
  if (!online) return "bad"
  if (rows.some(row => row.sessionState === "error")) return "bad"
  // A binding that is only waiting for its group is the normal state before
  // the first message — it must not amber the bridge, or the island would be
  // warning-coloured while it says 已连通. The count line carries it instead.
  if (rows.some(row => row.botState !== "online")) return "warn"
  if (rows.some(row => (Number(row.queueDepth) || 0) > 0)) return "warn"
  return "ok"
}

/**
 * The character on the session's ring.
 *
 * Three sessions titled 桥测-A / 桥测-B / 桥测-C all start with the same
 * character, so the first character of the title would fill the column with
 * three identical rings. The tail after a separator is the part that actually
 * tells sessions apart; everything else falls back to the first character.
 */
function initialOf(title) {
  const text = String(title || "").trim()
  if (text === "") return "会"
  const tail = text.match(/[\s\-·/|—:：]\s*(\S{1,3})$/)
  const pick = tail ? tail[1] : text
  const first = Array.from(pick)[0]
  return /[a-z]/.test(first) ? first.toUpperCase() : first
}

function FactGrid({ facts }) {
  return React.createElement(
    "div",
    { className: "wb-facts" },
    facts.map(([key, value]) => React.createElement(
      "div",
      { key, style: { display: "contents" } },
      React.createElement("span", { className: "wb-fact-k" }, key),
      React.createElement("span", { className: "wb-fact-v", "data-mono": "false", title: String(value) }, String(value)),
    )),
  )
}

/**
 * The pillar — the bridge itself, and the only island in the middle column.
 *
 * One button for the whole table whatever the binding count: this is the thing
 * the sessions and the bots are both attached to, so a per-row copy would be
 * three claims about one object. It runs the table's full height; the count of
 * crossings is what changes, not the bridge.
 *
 * Nothing in it names a column. What it says is state — 已连通 / 排队 n /
 * n 组异常 / 桥掉线 — plus the count it carries, which is the one thing a
 * bridge can honestly report about itself.
 */
function BridgePillar({ online, tone, stateText, meta, active, onPress, span }) {
  return React.createElement(
    "button",
    {
      className: "wb-hub",
      type: "button",
      style: { "--tone": TONE_COLOR[tone], gridRow: `1 / span ${span}` },
      "data-active": active ? "true" : "false",
      "aria-expanded": active ? "true" : "false",
      "aria-label": `机器人桥 ${stateText}，${meta}`,
      onClick: onPress,
    },
    React.createElement("span", {
      className: "wb-hub-dot",
      "aria-hidden": "true",
      "data-live": online ? "true" : "false",
    }),
    React.createElement("span", { className: "wb-hub-state" }, stateText),
    React.createElement("span", { className: "wb-hub-meta" }, meta),
  )
}

/**
 * A shore: one row's slab on the session side, or on the bot side.
 *
 * The slab is the button and the button holds what the row is — glyph on the
 * outer edge, title and state facing the bridge — so no column has to be named
 * anywhere: the left side carries session initials, the right side carries the
 * bot glyph. Duplicating the name on a header on top would be a second claim
 * about the same column.
 */
function Shore({ side, row, gridRow, gridColumn, active, onPress }) {
  const isSession = side === "session"
  const tone = isSession
    ? sessionColor(String(row.sessionState || "unknown"))
    : (row.botState === "online" ? COLORS.online : COLORS.offline)
  const depth = Number(row.queueDepth) || 0
  /* The bot's own name (learned from the `@` prefix of a group message, or
     typed by hand) takes the main label; it is the one thing this row could
     never say before. When it is unknown the label keeps saying what the row
     already said — the group's state — so no row goes blank (R3). Either way
     the label ends with the bot id's last four characters, because three bots
     can share one name and the tail is what maps a row to a robot (R2). */
  /* The badge is keyed on a name actually existing, not on the source field
     alone: a row carrying a source but no name would otherwise wear 学到 beside
     a group-state fallback and claim a name nobody has (Q3). */
  const hasName = textOf(row.displayName, "") !== ""
  const nameSource = isSession || !hasName ? "" : nameSourceOf(row)
  /* Rendered as its own non-shrinking node — see `.wb-name-tail`. */
  const tail = isSession ? "" : rowTailText(row)
  /* Which IM this row is bound to. The table can hold both kinds at once, so the
     platform is a per-row fact, not a column: it rides at the head of the label
     where the eye starts, and it never shrinks — losing it would turn "why
     doesn't this row answer" into a hunt through state.json. */
  const platform = isSession ? "" : platformText(row)
  const label = isSession
    ? textOf(row.sessionTitle, "未命名会话")
    : botRowLabel(row)
  const stateText = isSession
    ? (SESSION_TEXT[row.sessionState] || textOf(row.sessionState, "未知"))
    : (BOT_TEXT[row.botState] || textOf(row.botState, "未知"))
  /* R8: the sub line stays the bot's live state plus where this binding can be
     reached — one row now has two cells (group + one private peer), so the sub
     line says which of them is claimed and which is still empty. The bot id is
     not repeated here any more: the label already carries its tail. */
  const sub = isSession
    ? `${stateText}${depth > 0 ? ` · 排队 ${depth}` : ""}`
    : botSubText(row)

  return React.createElement(
    "div",
    {
      className: "wb-cell",
      style: { gridRow, gridColumn, "--tone": tone },
      "data-side": side,
    },
    React.createElement(
      "button",
      {
        className: "wb-node",
        type: "button",
        style: { "--tone": tone },
        "data-side": side,
        "data-active": active ? "true" : "false",
        "aria-expanded": active ? "true" : "false",
        "aria-label": `${isSession ? "会话" : `机器人（${platform}）`} ${label}，${sub}${nameSource === "" ? "" : `，名字${NAME_SOURCE_TEXT[nameSource]}`}`,
        onClick: onPress,
      },
      React.createElement(
        "span",
        { className: "wb-ring" },
        isSession
          ? React.createElement("span", { className: "wb-initial" }, initialOf(row.sessionTitle))
          : React.createElement(
            "svg",
            {
              className: "wb-botglyph",
              width: 15,
              height: 15,
              viewBox: "0 0 20 20",
              fill: "none",
              stroke: "currentColor",
              strokeWidth: 1.6,
              strokeLinecap: "round",
              strokeLinejoin: "round",
              "aria-hidden": "true",
            },
            React.createElement("rect", { x: 3.4, y: 6.6, width: 13.2, height: 9.4, rx: 3.2 }),
            React.createElement("path", { d: "M10 6.6V4.2" }),
            React.createElement("circle", { cx: 10, cy: 3.2, r: 1.1 }),
            React.createElement("path", { d: "M7.5 10.6v1.2" }),
            React.createElement("path", { d: "M12.5 10.6v1.2" }),
          ),
        React.createElement("span", {
          className: "wb-presence",
          "aria-hidden": "true",
          "data-live": isSession ? (row.sessionState === "running" ? "true" : "false") : (row.botState === "online" ? "true" : "false"),
        }),
      ),
      React.createElement(
        "span",
        { className: "wb-node-t" },
        React.createElement(
          "span",
          { className: "wb-node-nameRow" },
          /* 平台角标：这张表里可能同时有企微行与飞书行，所以平台是**逐行**的事实，
             不是一个列标题能表达的。它放在标签的最前面（行首/名字旁），并且不参与
             收缩——丢了它，「这一行为什么不回话」就得去翻 state.json。 */
          platform === ""
            ? null
            : React.createElement("span", {
              className: "wb-name-plat",
              "data-platform": platformOf(row),
              title: `平台：${platform}`,
            }, platform),
          React.createElement("span", { className: "wb-node-name", title: label }, isSession ? label : botRowName(row)),
          /* The tail is its own node so the name ellipsizes first (R2): in a
             narrow pane the joined string used to lose "· e3f9" before anything
             else, and that is the one part that maps a row to a robot. */
          tail === ""
            ? null
            : React.createElement("span", { className: "wb-name-tail", title: label }, ` · ${tail}`),
          /* Q3: a small badge beside the name — 学到 / 手填 — so a human can
             tell a vote-driven label from one somebody typed. Only shown when
             there is a name: a badge on a group-state fallback would claim a
             name that does not exist. */
          nameSource === ""
            ? null
            : React.createElement("span", {
              className: "wb-name-badge",
              "data-src": nameSource,
              title: nameSource === "manual" ? "手填的名字，@ 消息不会改它" : "从群 @ 消息里学到的名字",
            }, NAME_SOURCE_TEXT[nameSource]),
        ),
        React.createElement("span", { className: "wb-node-sub", title: sub }, sub),
      ),
    ),
  )
}
const SIDE_TITLE = { session: "会话", bot: "机器人", bridge: "机器人桥" }

/**
 * The detail under the table: one island for whatever was last pressed.
 *
 * A column header selects without a specific row, and then the panel lists that
 * column — the click-through from column to row. A circle or the pillar opens
 * straight at one subject.
 */
/**
 * Editable half of one bot row: its display name, the prompt it injects, its
 * secret, and the way out. All writes are POSTs that answer with the host's own
 * words on refusal, which is what the line under the buttons shows.
 */
function BindingEditor({ row, onMutate, onDelete }) {
  const [prompt, setPrompt] = useState(textOf(row.prompt, ""))
  const [secret, setSecret] = useState("")
  // 飞书的密钥是另一把（`appSecret`），状态也单独放：一张表单只提交**这一行**的
  // 平台上有意义的那一栏（宿主的 `update` 也只收这一行平台的那一把）。
  const [appSecret, setAppSecret] = useState("")
  /* The name field is not like the prompt: it is only submitted when a human
     actually touched it. Otherwise "I only changed the prompt" would silently
     promote a learned name to a manual one, and the @ votes would stop landing
     (PRD R4). */
  const [name, setName] = useState(textOf(row.displayName, ""))
  const [nameTouched, setNameTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [saved, setSaved] = useState(false)

  const nameSource = nameSourceOf(row)
  /* 这一行接的是哪家：`binding.platform` 缺省 = wecom（老 state.json），所以老行
     照旧走企微那一套，一个字都不变。 */
  const feishu = isFeishuRow(row)
  const mail = platformOf(row) === "mail"

  // Follow the row when the panel is reused for another binding, but never
  // overwrite what the user is typing on the 3s refresh of the same row.
  useEffect(() => {
    setPrompt(textOf(row.prompt, ""))
    setSecret("")
    setAppSecret("")
    setName(textOf(row.displayName, ""))
    setNameTouched(false)
    setError(null)
    setSaved(false)
  }, [row.id])

  const save = async () => {
    setBusy(true)
    setError(null)
    setSaved(false)
    try {
      const body = { id: String(row.id), prompt }
      if (feishu) {
        if (appSecret.trim() !== "") body.appSecret = appSecret.trim()
      } else if (!mail && secret.trim() !== "") body.secret = secret.trim()
      // An empty string is a real instruction to the host (clear the name and
      // resume learning), so it is only ever sent because someone touched it.
      if (nameTouched) body.displayName = name.trim()
      await postJson(UPDATE_PATH, body)
      setSecret("")
      setAppSecret("")
      setNameTouched(false)
      setSaved(true)
      onMutate()
    } catch (caught) {
      setError(String((caught && caught.message) || caught))
    } finally {
      setBusy(false)
    }
  }

  /** Drop the name and go back to learning it from @ messages (PRD R4). */
  const resumeAuto = async () => {
    setBusy(true)
    setError(null)
    setSaved(false)
    try {
      await postJson(UPDATE_PATH, { id: String(row.id), displayName: "" })
      setName("")
      setNameTouched(false)
      setSaved(true)
      onMutate()
    } catch (caught) {
      setError(String((caught && caught.message) || caught))
    } finally {
      setBusy(false)
    }
  }

  const remove = async () => {
    const label = textOf(row.displayName, textOf(row.chatName, shortAccountOf(row)))
    if (typeof window !== "undefined" && typeof window.confirm === "function") {
      const ok = window.confirm(`解绑「${label}」？\n会话历史会留着，只是不再收发群消息。`)
      if (!ok) return
    }
    setBusy(true)
    setError(null)
    try {
      await postJson(UNBIND_PATH, { id: String(row.id) })
      onDelete()
    } catch (caught) {
      setError(String((caught && caught.message) || caught))
      setBusy(false)
    }
  }

  return React.createElement(
    "div",
    { className: "wb-edit" },
    React.createElement(
      "label",
      { className: "wb-field" },
      React.createElement("span", { className: "wb-field-k" }, "名字"),
      React.createElement("input", {
        className: "wb-input",
        value: name,
        spellCheck: false,
        placeholder: "留空 = 从群里 @ 我 的消息学；填了就是手填，@ 不会改它",
        onChange: event => {
          setName(event.target.value)
          setNameTouched(true)
          setSaved(false)
        },
      }),
      React.createElement(
        "span",
        { className: "wb-note" },
        textOf(row.displayName, "") === ""
          ? "还没有名字：在群里 @ 一次这台机器人，它就会把名字记下来。"
          : (nameSource === "manual"
            ? "当前是手填的名字。清空后保存、或点「恢复自动」，才会重新跟着 @ 更新。"
            : "当前是从 @ 消息学到的名字。改过再保存就变成手填。"),
      ),
    ),
    React.createElement(
      "label",
      { className: "wb-field" },
      React.createElement("span", { className: "wb-field-k" }, "机器人提示词"),
      React.createElement("textarea", {
        className: "wb-area",
        rows: 3,
        value: prompt,
        spellCheck: false,
        placeholder: "这一段会拼在固定说明之后注入会话，支持 {群名} / {发送人}",
        onChange: event => {
          setPrompt(event.target.value)
          setSaved(false)
        },
      }),
    ),
    /* 凭据那一栏跟着这一行的平台走：企微是「密钥」（`secret`），飞书是「应用密钥」
       （`appSecret`）。飞书行的应用 id 不出网，所以这里只能**只读**显示尾号 ——
       换应用是另一行的事（解绑重建），换密钥才是这一栏能做的事。 */
    feishu
      ? React.createElement(
        "label",
        { className: "wb-field" },
        React.createElement("span", { className: "wb-field-k" }, "应用 ID"),
        React.createElement("input", {
          className: "wb-input",
          value: appIdTailText(row),
          readOnly: true,
          spellCheck: false,
          title: "应用 ID 决定这一行是哪个飞书应用；换应用 = 解绑后重建这一行",
          onChange: () => {},
        }),
        React.createElement(
          "span",
          { className: "wb-note" },
          "只读：应用 ID 决定这一行是哪个飞书应用，换应用请解绑后重建。",
        ),
      )
      : null,
    mail
      ? null
      : React.createElement(
        "label",
        { className: "wb-field" },
        React.createElement("span", { className: "wb-field-k" }, feishu ? "应用密钥" : "密钥"),
        feishu
          ? React.createElement("input", {
            className: "wb-input",
            type: "password",
            value: appSecret,
            spellCheck: false,
            placeholder: "换密钥：填新的，不改就留空",
            onChange: event => setAppSecret(event.target.value),
          })
          : React.createElement("input", {
            className: "wb-input",
            type: "password",
            value: secret,
            spellCheck: false,
            placeholder: "不改就留空",
            onChange: event => setSecret(event.target.value),
          }),
      ),
    error === null ? null : React.createElement("div", { className: "wb-alert" }, error),
    React.createElement(
      "div",
      { className: "wb-actions" },
      React.createElement("button", {
        className: "wb-ghost wb-ghost-danger",
        type: "button",
        disabled: busy,
        onClick: remove,
      }, "解绑"),
      saved && error === null ? React.createElement("span", { className: "wb-ok" }, "已保存") : null,
      React.createElement("span", { className: "wb-spacer" }),
      React.createElement("button", {
        className: "wb-ghost",
        type: "button",
        disabled: busy || textOf(row.displayName, "") === "",
        title: "清掉这个名字，之后跟着群 @ 消息重新学",
        onClick: resumeAuto,
      }, "恢复自动"),
      React.createElement("button", {
        className: "wb-primary",
        type: "button",
        disabled: busy,
        onClick: save,
      }, busy ? "保存中…" : "保存"),
    ),
  )
}

/**
 * The "新增绑定" form.
 *
 * The session list comes from the host on open rather than from the table: the
 * table only knows what is *bound*, and the point of the form is the sessions
 * that are not.
 */
function BindForm({ sessions, error: loadError, onCancel, onDone }) {
  const ready = Array.isArray(sessions)
  const [sessionId, setSessionId] = useState("")
  /* 平台是这个表单的**第一个**决定：两个平台要的字段完全不同，先选平台再填字，
     比「一张表两套字段」少一次猜（PRD AC-6）。缺省企业微信——老用户打开表单看到
     的东西与改动前一模一样。 */
  const [platform, setPlatform] = useState("wecom")
  const [botId, setBotId] = useState("")
  const [secret, setSecret] = useState("")
  const [appId, setAppId] = useState("")
  const [appSecret, setAppSecret] = useState("")
  const [prompt, setPrompt] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const feishu = platform === "feishu"

  /**
   * 换平台就清掉**另一家**的字段。
   *
   * 不清的后果不是「多发了两个字段」：带企微的 `botId` 去建飞书行，宿主会拒成
   * 「飞书的绑定缺少 应用密钥」，而人刚填的分明是机器人 ID——拒绝的理由跟眼前的
   * 表单对不上，最难自查。所以切换 = 另一家的输入真的消失。
   */
  const switchPlatform = next => {
    const value = next === "feishu" ? "feishu" : "wecom"
    if (value === platform) return
    setPlatform(value)
    if (value === "feishu") {
      setBotId("")
      setSecret("")
    } else {
      setAppId("")
      setAppSecret("")
    }
    setError(null)
  }

  const submit = async () => {
    setBusy(true)
    setError(null)
    try {
      // 只发当前平台的两把凭据：另一家的字段在请求体里**不存在**，宿主的
      // `credentialsFor` 也就没有机会把两套字段混着读。
      const body = { sessionId, platform, prompt }
      if (feishu) {
        body.appId = appId.trim()
        body.appSecret = appSecret.trim()
      } else {
        body.botId = botId.trim()
        body.secret = secret.trim()
      }
      await postJson(BIND_PATH, body)
      onDone()
    } catch (caught) {
      setError(String((caught && caught.message) || caught))
      setBusy(false)
    }
  }

  // No pre-selected session on purpose: the first entry in the list is an
  // arbitrary one (the unnamed fork), and binding the wrong session by accident
  // costs an unbind. An empty value keeps the action disabled until chosen.
  const missingCredentials = feishu
    ? appId.trim() === "" || appSecret.trim() === ""
    : botId.trim() === "" || secret.trim() === ""
  const blocked = !ready || sessions.length === 0 || sessionId === "" || missingCredentials

  /* 这一栏是这张表单的心脏：选企微 ⇒ 机器人 ID + 密钥（与改动前逐字相同），
     选飞书 ⇒ 应用 ID + 应用密钥。两套字段永不同时在场。 */
  const credentials = feishu
    ? [
      React.createElement(
        "label",
        { key: "appId", className: "wb-field" },
        React.createElement("span", { className: "wb-field-k" }, "应用 ID"),
        React.createElement("input", {
          className: "wb-input",
          value: appId,
          spellCheck: false,
          placeholder: "cli_ 开头：飞书开放平台 → 自建应用 → 凭证与基础信息里的 App ID",
          onChange: event => setAppId(event.target.value),
        }),
      ),
      React.createElement(
        "label",
        { key: "appSecret", className: "wb-field" },
        React.createElement("span", { className: "wb-field-k" }, "应用密钥"),
        React.createElement("input", {
          className: "wb-input",
          type: "password",
          value: appSecret,
          spellCheck: false,
          placeholder: "同一页的 App Secret：只保存在宿主本地，不回传面板",
          onChange: event => setAppSecret(event.target.value),
        }),
      ),
    ]
    : [
      React.createElement(
        "label",
        { key: "botId", className: "wb-field" },
        React.createElement("span", { className: "wb-field-k" }, "机器人 ID"),
        React.createElement("input", {
          className: "wb-input",
          value: botId,
          spellCheck: false,
          placeholder: "企微智能机器人的 aibotid",
          onChange: event => setBotId(event.target.value),
        }),
      ),
      React.createElement(
        "label",
        { key: "secret", className: "wb-field" },
        React.createElement("span", { className: "wb-field-k" }, "密钥"),
        React.createElement("input", {
          className: "wb-input",
          type: "password",
          value: secret,
          spellCheck: false,
          placeholder: "只保存在宿主本地，不回传面板",
          onChange: event => setSecret(event.target.value),
        }),
      ),
    ]

  return React.createElement(
    "div",
    { className: "wb-panel wb-form" },
    React.createElement(
      "div",
      { className: "wb-panel-h" },
      React.createElement("span", null, "新增绑定"),
      React.createElement("span", { className: "wb-panel-note" }, "一个会话 ⇄ 一个机器人 ⇄ 一个群、一个人"),
      React.createElement("button", { className: "wb-panel-x", type: "button", "aria-label": "收起", onClick: onCancel }, "×"),
    ),
    React.createElement(
      "label",
      { className: "wb-field" },
      React.createElement("span", { className: "wb-field-k" }, "平台"),
      React.createElement(
        "select",
        { className: "wb-input", value: platform, onChange: event => switchPlatform(event.target.value) },
        PLATFORM_OPTIONS.map(value => React.createElement("option", { key: value, value }, platformName(value))),
      ),
      React.createElement(
        "span",
        { className: "wb-note" },
        feishu
          ? "飞书：一行 = 一个自建应用（长连接收事件），凭据是应用 ID + 应用密钥。"
          : "企业微信：一行 = 一个智能机器人，凭据是机器人 ID + 密钥。",
      ),
    ),
    ready === false
      ? React.createElement("div", { className: "wb-note" }, loadError === null ? "正在读取会话…" : `读取会话失败：${loadError}`)
      : sessions.length === 0
        ? React.createElement("div", { className: "wb-note" }, "没有正在运行的会话。先在左侧打开一个会话，再回来绑定。")
        : React.createElement(
          "label",
          { className: "wb-field" },
          React.createElement("span", { className: "wb-field-k" }, "会话"),
          React.createElement(
            "select",
            {
              className: "wb-input",
              value: sessionId,
              onChange: event => setSessionId(event.target.value),
            },
            [
              React.createElement("option", { key: "", value: "", disabled: true }, "选择会话…"),
              ...sessions.map(item => {
                const label = textOf(item.title, "未命名会话")
                const short = shortSessionId(item.id)
                return React.createElement(
                  "option",
                  { key: String(item.id), value: String(item.id) },
                  label.includes(short) ? label : `${label} · ${short}`,
                )
              }),
            ],
          ),
        ),
    ...credentials,
    React.createElement(
      "label",
      { className: "wb-field" },
      React.createElement("span", { className: "wb-field-k" }, "机器人提示词"),
      React.createElement("textarea", {
        className: "wb-area",
        rows: 2,
        value: prompt,
        spellCheck: false,
        placeholder: "留空就用全局默认；支持 {群名} / {发送人}",
        onChange: event => setPrompt(event.target.value),
      }),
    ),
    error === null ? null : React.createElement("div", { className: "wb-alert" }, error),
    React.createElement(
      "div",
      { className: "wb-actions" },
      React.createElement(
        "span",
        { className: "wb-note" },
        feishu
          ? "存下来后，在飞书群里 @ 一次应用就会记住这个群"
          : "存下来后，在群里 @ 一次机器人就会记住这个群",
      ),
      React.createElement("span", { className: "wb-spacer" }),
      React.createElement("button", { className: "wb-ghost", type: "button", onClick: onCancel }, "取消"),
      React.createElement("button", {
        className: "wb-primary",
        type: "button",
        disabled: busy || blocked,
        onClick: submit,
      }, busy ? "保存中…" : "绑定"),
    ),
  )
}

/**
 * The per-shape detail panel under the table.
 */
function DetailPanel({ sel, rows, online, bridge, onPick, onClose, onMutate, onDelete }) {
  if (sel === null || sel === undefined || !sel.side) return null
  const row = sel.rowId ? rows.find(item => String(item.id || "") === sel.rowId) : null
  const side = sel.side
  // The panel takes the same colour as the shape that opened it. A green node
  // whose panel is amber reads as two different verdicts on one binding.
  const toneColor = side === "bridge"
    ? TONE_COLOR[bridgeTone(rows, online)]
    : row
      ? (side === "session"
        ? sessionColor(String(row.sessionState || "unknown"))
        : (row.botState === "online" ? COLORS.online : COLORS.offline))
      : TONE_COLOR.none

  let title = SIDE_TITLE[side]
  if (row) {
    title = side === "session"
      ? textOf(row.sessionTitle, "未命名会话")
      // 飞书行的 `botId` 是空的（凭据是应用 id），所以兜底要问「这一行的账号是什么」，
      // 不能直接抄 botId，否则飞书行的面板标题会是空的。
      : textOf(row.displayName, textOf(row.chatName, shortAccountOf(row)))
  }

  const body = []

  /* 这一行的红字：**不挂在 `sessionState === "error"` 上**（AC-3 的实质缺口）。

     原来它写在下面 `session` 那一支里，条件是「会话面板 且 sessionState === error」。
     而「回复失败」根本走不到那一格：`router.settle()` 早把 `turn` 写回 `idle`
     （面板的 `sessionState` 就是 `waiting`），`markReplyFailed` 只写 `lastError`
     —— 于是群里没答复、`/state` 里有原因、**面板上一个字都没有**（2026-12-14 复核
     探针：`session/waiting + lastError` 与 `bot/offline + lastError` 都不渲染）。

     为什么选「渲染 lastError」而不是「让 `markReplyFailed` 把 `turn` 置成 error」：
     `turn` 是**这一轮**的状态，它决定会话节点的颜色、`sessionState`、"N 组异常"那条
     桥的判决。而回复失败不是这一轮跑挂了——这一轮跑完了、会话是健康的，只是**话没
     送出去**；ACK 那句失败时这一轮更还在跑，把它写成 `turn: "error"` 就是让状态面
     说谎。红字跟着 `lastError` 本身走：它本来就每一帧都在 `/state` 里（`toRow` 那一
     列），只是被这一个渲染分支挡住了。两个形状（会话 / 机器人）都渲染——失败可能
     来自任一方向（回不出去 vs 连不上）。 */
  if (row && row.lastError) {
    body.push(React.createElement("div", { key: "alert", className: "wb-alert" }, String(row.lastError)))
  }

  if (row && side === "session") {
    body.push(React.createElement(FactGrid, {
      key: "facts",
      facts: [
        ["会话 ID", shortSessionId(row.sessionId)],
        ["状态", SESSION_TEXT[row.sessionState] || textOf(row.sessionState, "未知")],
        ["排队", (Number(row.queueDepth) || 0) > 0 ? `${Number(row.queueDepth)} 条` : "—"],
        ["最后活跃", timeAgo(row.lastActiveAt) || "—"],
      ],
    }))
  } else if (row && side === "bot" && platformOf(row) !== "mail") {
    body.push(React.createElement(FactGrid, {
      key: "facts",
      facts: [
        // The label is the headline; this row answers "where did it come from",
        // which is the question the 学到/手填 badge raises (Q3). The source only
        // rides along when there is a name — "还没学到 · 学到" would be a lie.
        ["名字", textOf(row.displayName, "还没学到（第一次 @ 时学）")
          + (textOf(row.displayName, "") === "" || nameSourceOf(row) === ""
            ? ""
            : ` · ${NAME_SOURCE_TEXT[nameSourceOf(row)]}`)],
        // 平台是逐行的事实，与账号短号一起看：企微那格是机器人 id 的头 8 位 + 尾 4 位，
        // 飞书那格只有应用 id 尾号（整串不出网）。
        ["平台", platformText(row)],
        ...(isFeishuRow(row)
          ? [["应用 ID", appIdTailText(row)]]
          : [["机器人", shortBotId(row.botId)]]),
        ["状态", BOT_TEXT[row.botState] || textOf(row.botState, "未知")],
        ["群", textOf(row.chatName, chatFallbackText(row))],
        ["群 ID", textOf(row.chatId, "—")],
        // 私聊那一格：准入靠"在群里 @ 过它"的名单，所以旁边同时给出名单长度。
        // 注意「名单 0」不等于「谁都能私聊」——严格准入下它是「谁私聊都进不来，
        // 先去群里 @ 一次」（router 的 members 空分支只丢不认）。
        ["私聊", textOf(row.senderId, "—")],
        ["群成员", (Number(row.membersCount) || 0) > 0 ? `${Number(row.membersCount)} 人` : "0（先去群里 @ 一次）"],
      ],
    }))
    if (row.bindingState === "awaiting_chat") {
      body.push(React.createElement(
        "div",
        { key: "hint", className: "wb-note" },
        "还没认领：在目标群里 @ 一次这个机器人，它会记住这个群；之后在群里 @ 过它的人里，第一个私聊它的会占住私聊格，之后只认那一个人。",
      ))
    }
    body.push(React.createElement(BindingEditor, {
      key: "edit",
      row,
      onMutate,
      onDelete,
    }))
  } else if (row && side === "bot") {
    body.push(React.createElement(FactGrid, {
      key: "facts",
      facts: [
        ["名字", textOf(row.displayName, "还没起名")],
        ["平台", "邮箱"],
        ["邮箱", textOf(row.email, "—")],
        ["状态", BOT_TEXT[row.botState] || textOf(row.botState, "未知")],
        ["最后活跃", timeAgo(row.lastActiveAt) || "—"],
      ],
    }))
    body.push(React.createElement(BindingEditor, {
      key: "edit",
      row,
      onMutate,
      onDelete,
    }))
  } else if (side === "bridge") {
    const queue = rows.reduce((sum, item) => sum + (Number(item.queueDepth) || 0), 0)
    body.push(React.createElement(FactGrid, {
      key: "facts",
      facts: [
        ["连通", online ? "在线" : "掉线"],
        ["心跳", timeAgo(bridge && bridge.beatAt) || "—"],
        ["已运行", uptimeOf(bridge && bridge.uptimeMs) || "—"],
        ["绑定", `${rows.length} 组`],
        ["排队", queue > 0 ? `${queue} 条` : "—"],
      ],
    }))
  } else {
    const list = rows.map((item, index) => {
      const key = String(item.id || index)
      const name = side === "session"
        ? textOf(item.sessionTitle, "未命名会话")
        : textOf(item.displayName, textOf(item.chatName, shortAccountOf(item)))
      const note = side === "session"
        ? `${SESSION_TEXT[item.sessionState] || textOf(item.sessionState, "未知")}${(Number(item.queueDepth) || 0) > 0 ? ` · 排队 ${Number(item.queueDepth)}` : ""}`
        : botSubText(item)
      const color = side === "session"
        ? sessionColor(String(item.sessionState || "unknown"))
        : (item.botState === "online" ? COLORS.online : COLORS.offline)
      return React.createElement(
        "button",
        {
          key,
          className: "wb-item",
          type: "button",
          "data-active": "false",
          onClick: () => onPick({ side, rowId: key }),
        },
        React.createElement(Dot, { color, live: true === (side === "session" ? item.sessionState === "running" : item.botState === "online") }),
        React.createElement("span", { className: "wb-item-t" }, name),
        React.createElement("span", { className: "wb-item-s" }, note),
        React.createElement("span", { className: "wb-item-go", "aria-hidden": "true" }, "›"),
      )
    })
    body.push(React.createElement("div", { key: "list", className: "wb-list" }, list))
  }

  return React.createElement(
    "div",
    { className: "wb-panel", style: { "--tone": toneColor }, "data-side": side },
    React.createElement(
      "div",
      { className: "wb-panel-h" },
      React.createElement("span", null, title),
      React.createElement("span", { style: { fontWeight: 400, letterSpacing: 0 } }, row || side === "bridge" ? "" : `${rows.length} 条`),
      React.createElement("button", {
        className: "wb-panel-x",
        type: "button",
        "aria-label": "收起",
        onClick: onClose,
      }, "×"),
    ),
    body,
  )
}

const BINDING_KINDS = [
  { key: "wecom", title: "企微机器人绑定" },
  { key: "feishu", title: "飞书机器人绑定" },
  { key: "mail", title: "邮箱绑定" },
]

/** 资产与绑定行都按这三种绑定类型归类；未知平台沿用宿主的企微缺省。 */
function bindingKindOf(item) {
  if (item && item.kind === "mail") return "mail"
  const platform = platformOf(item)
  return platform === "mail" ? "mail" : (platform === "feishu" ? "feishu" : "wecom")
}

/**
 * 从「仓库」里选一个资产绑定到会话：先选绑定类型，资产下拉只剩这一类的空闲资产。
 */
function AssetBindForm({ sessions, assets, error: loadError, onCancel, onDone, kind = "", onKindChange }) {
  const ready = Array.isArray(sessions) && Array.isArray(assets)
  const [sessionId, setSessionId] = useState("")
  const [assetId, setAssetId] = useState("")
  const [prompt, setPrompt] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const chosen = kind !== ""
  const free = chosen
    ? arrayOf(assets).filter(asset => (asset.bound === null || asset.bound === undefined) && bindingKindOf(asset) === kind)
    : []
  const blocked = !ready || !chosen || sessionId === "" || assetId === "" || free.length === 0
  const chooseKind = value => {
    setAssetId("")
    if (typeof onKindChange === "function") onKindChange(value)
  }
  const submit = async () => {
    setBusy(true); setError(null)
    try {
      await postJson(BIND_PATH, { assetId, sessionId, prompt })
      onDone()
    } catch (caught) {
      setError(String((caught && caught.message) || caught)); setBusy(false)
    }
  }
  return React.createElement(
    "div", { className: "wb-panel wb-form" },
    React.createElement("div", { className: "wb-panel-h" },
      React.createElement("span", null, "从仓库绑定"),
      React.createElement("span", { className: "wb-panel-note" }, "选绑定类型 → 选会话 → 选资产 → 绑定生效"),
      React.createElement("button", { className: "wb-panel-x", type: "button", "aria-label": "收起", onClick: onCancel }, "×")),
    ready === false
      ? React.createElement("div", { className: "wb-note" }, loadError === null ? "正在读取仓库…" : `读取仓库失败：${loadError}`)
      : React.createElement(
        "label", { className: "wb-field" },
        React.createElement("span", { className: "wb-field-k" }, "绑定类型"),
        React.createElement("select", { className: "wb-input", value: kind, "data-bind-kind": kind, onChange: event => chooseKind(event.target.value) },
          [React.createElement("option", { key: "", value: "", disabled: true }, "选择绑定类型…"),
            ...BINDING_KINDS.map(item => React.createElement("option", { key: item.key, value: item.key }, item.title))])),
    ready === false
      ? null
      : React.createElement(
        "label", { className: "wb-field" },
        React.createElement("span", { className: "wb-field-k" }, "会话"),
        React.createElement("select", { className: "wb-input", value: sessionId, onChange: event => setSessionId(event.target.value) },
          [React.createElement("option", { key: "", value: "", disabled: true }, "选择会话…"),
            ...sessions.map(item => React.createElement("option", { key: String(item.id), value: String(item.id) },
              `${textOf(item.title, "未命名会话")} · ${shortSessionId(item.id)}`))])),
    ready === false
      ? null
      : React.createElement(
        "label", { className: "wb-field" },
        React.createElement("span", { className: "wb-field-k" }, "资产"),
        React.createElement("select", { className: "wb-input", value: assetId, disabled: !chosen, onChange: event => setAssetId(event.target.value) },
          [React.createElement("option", { key: "", value: "", disabled: true },
            !chosen ? "先选择绑定类型" : (free.length === 0 ? "这个类型没有空闲资产" : "选择资产…")),
            ...free.map(asset => React.createElement("option", { key: String(asset.id), value: String(asset.id) },
              `${asset.name}${asset.seedStatus ? ` · ${asset.seedStatus}` : ""}`))])),
    React.createElement(
      "label", { className: "wb-field" },
      React.createElement("span", { className: "wb-field-k" }, "机器人提示词"),
      React.createElement("textarea", { className: "wb-area", rows: 2, value: prompt, spellCheck: false,
        placeholder: "留空就用全局默认", onChange: event => setPrompt(event.target.value) })),
    error === null ? null : React.createElement("div", { className: "wb-alert" }, error),
    React.createElement("div", { className: "wb-actions" },
      React.createElement("span", { className: "wb-note" }, "一个资产同一时间只能绑定一个会话；换绑先解绑"),
      React.createElement("span", { className: "wb-spacer" }),
      React.createElement("button", { className: "wb-ghost", type: "button", onClick: onCancel }, "取消"),
      React.createElement("button", { className: "wb-primary", type: "button", disabled: busy || blocked, onClick: submit }, busy ? "保存中…" : "绑定")))
}

function AssetRepoView() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [dir, setDir] = useState("")
  const [busy, setBusy] = useState(false)
  useEffect(() => { ensureStyles() }, [])
  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const response = await fetch(ASSETS_PATH, { credentials: "same-origin", headers: { accept: "application/json" } })
        if (!response.ok) return
        const body = await response.json()
        if (alive) { setData(body); setError(null) }
      } catch (caught) { if (alive) setError(String((caught && caught.message) || caught)) }
    }
    load(); const timer = setInterval(load, POLL_MS)
    return () => { alive = false; clearInterval(timer) }
  }, [])
  const summary = (data && data.summary) || { total: 0, bot: 0, mail: 0 }
  const assets = arrayOf(data && data.assets)
  const importCsv = async () => {
    setBusy(true); setError(null)
    try { await postJson(ASSETS_IMPORT_PATH, { dir: dir.trim() }); setDir("") } catch (caught) { setError(String((caught && caught.message) || caught)) }
    setBusy(false)
  }
  return React.createElement("div", { className: "wb-repo" },
    error === null ? null : React.createElement("div", { className: "wb-err" }, error),
    React.createElement("div", { className: "wb-repo-top" },
      React.createElement("input", { className: "wb-input", value: dir, placeholder: "交接 CSV 目录（一次性导入）", onChange: event => setDir(event.target.value) }),
      React.createElement("button", { className: "wb-primary", type: "button", disabled: busy || dir.trim() === "", onClick: importCsv }, busy ? "导入中…" : "导入 CSV")),
    React.createElement("div", { className: "wb-note" }, `${summary.total} 个资产 · bot ${summary.bot} · mail ${summary.mail} · 凭据只存在宿主本地，面板只显示公开身份与状态`),
    React.createElement("div", { className: "wb-repo-list" },
      ...assets.map(asset => React.createElement("div", { key: String(asset.id), className: "wb-panel" },
        React.createElement("div", { className: "wb-panel-h" },
          React.createElement("span", null, `${asset.kind === "mail" ? "邮箱" : "机器人"} · ${asset.name}`),
          React.createElement("span", { className: "wb-panel-note" }, `${asset.seedStatus || "—"}${asset.role ? ` · ${asset.role}` : ""}`)),
        React.createElement("div", { className: "wb-note" }, [asset.email, asset.platform, asset.note].filter(Boolean).join(" · ")),
        asset.bound === null || asset.bound === undefined ? null : React.createElement("div", { className: "wb-note" }, `已绑定：${asset.bound.sessionTitle || asset.bound.sessionId} · ${asset.bound.botState}`)))))
}

/**
 * One collapsible block inside the 机器人桥 tab.
 *
 * The whole tab is one scroll surface: 绑定 (always the primary work), then
 * 仓库 collapsed behind its own drawer. The warehouse's bound line already
 * answers the old overview question — which session holds each asset.
 */
function BridgeDrawer({ title, meta, open, onToggle, children }) {
  return React.createElement(
    "section",
    { className: "wb-drawer", "data-open": open ? "true" : "false" },
    React.createElement(
      "button",
      {
        className: "wb-drawer-head",
        type: "button",
        "aria-expanded": open ? "true" : "false",
        onClick: onToggle,
      },
      React.createElement("span", { className: "wb-drawer-caret", "aria-hidden": "true" }, open ? "▾" : "▸"),
      React.createElement("span", { className: "wb-drawer-title" }, title),
      meta === null || meta === undefined ? null : React.createElement("span", { className: "wb-drawer-meta" }, meta),
    ),
    open ? React.createElement("div", { className: "wb-drawer-body" }, children) : null,
  )
}

/** The one bridge table: same three-column island language for every binding. */
function BridgeTable({ rows, online, sel, onToggle }) {
  const botOnline = rows.filter(row => row.botState === "online").length
  const waiting = rows.filter(row => row.bindingState === "awaiting_chat").length
  const queue = rows.reduce((sum, row) => sum + (Number(row.queueDepth) || 0), 0)
  const failed = rows.filter(row => String(row.sessionState) === "error").length
  const offline = rows.filter(row => row.botState !== "online").length
  const stateText = !online
    ? "桥掉线"
    : failed > 0
      ? `${failed} 组异常`
      : offline > 0
        ? `${offline} 组掉线`
        : queue > 0
          ? `排队 ${queue}`
          : "已连通"
  const summary = waiting > 0 ? `${rows.length} 组 · ${botOnline} 在线 · ${waiting} 待认领` : `${rows.length} 组 · ${botOnline} 在线`
  return React.createElement(
    "div",
    { className: "wb-table" },
    React.createElement(BridgePillar, {
      online,
      tone: bridgeTone(rows, online),
      stateText,
      meta: summary,
      active: sel !== null && sel.side === "bridge",
      span: rows.length,
      onPress: () => onToggle({ side: "bridge", rowId: null }),
    }),
    rows.flatMap((row, index) => {
      const key = String(row.id || index)
      const gridRow = index + 1
      return [
        React.createElement(Shore, {
          key: `${key}-s`,
          side: "session",
          row,
          gridRow,
          gridColumn: 1,
          active: sel !== null && sel.side === "session" && sel.rowId === key,
          onPress: () => onToggle({ side: "session", rowId: key }),
        }),
        React.createElement(Shore, {
          key: `${key}-b`,
          side: "bot",
          row,
          gridRow,
          gridColumn: 3,
          active: sel !== null && sel.side === "bot" && sel.rowId === key,
          onPress: () => onToggle({ side: "bot", rowId: key }),
        }),
      ]
    }),
  )
}

/**
 * The pane body.
 *
 * One tab, two collapsible blocks: 绑定 (one flat table — new bindings pick a
 * 绑定类型 first so the asset list only shows that class) and 仓库 (assets,
 * including which session currently holds each one). There is no manual
 * credential form: all new bindings come from the warehouse.
 */
function WecomBridgeView() {
  const { snapshot, error, reload } = useSnapshot(true)
  const [sel, setSel] = useState(null)
  const [drawerOpen, setDrawerOpen] = useState({ bind: true, repo: false })
  // `null` = no form; "" = 从仓库绑定 open before a 绑定类型 is picked; else the chosen type.
  const [assetFormKind, setAssetFormKind] = useState(null)
  const [assetItems, setAssetItems] = useState(null)
  const [assetError, setAssetError] = useState(null)
  const [sessions, setSessions] = useState(null)

  useEffect(() => {
    ensureStyles()
  }, [])

  // 详情在长表后面，选中行后只把它带进最近的可视范围；不强行把整页滚回顶部。
  useEffect(() => {
    if (sel === null) return
    const detail = document.querySelector(".wb-root .wb-panel[data-side]")
    if (detail && typeof detail.scrollIntoView === "function") {
      detail.scrollIntoView({ block: "nearest" })
    }
  }, [sel])

  const rows = arrayOf(snapshot && snapshot.rows)
  const online = bridgeIsOnline(snapshot)
  const bridge = (snapshot && snapshot.bridge) || null
  const botOnline = rows.filter(row => row.botState === "online").length
  const waiting = rows.filter(row => row.bindingState === "awaiting_chat").length
  const summary = rows.length === 0
    ? "还没有绑定"
    : `${rows.length} 条 · ${botOnline} 在线${waiting > 0 ? ` · ${waiting} 待认领` : ""}`

  const toggle = next => {
    setSel(current => (current && current.side === next.side && current.rowId === next.rowId ? null : next))
  }

  const toggleDrawer = key => {
    setDrawerOpen(current => ({ ...current, [key]: !current[key] }))
  }

  const openAssetForm = async () => {
    setAssetFormKind("")
    setSessions(null)
    setAssetItems(null)
    setAssetError(null)
    try {
      const [sessionsResponse, assetsResponse] = await Promise.all([
        fetch(SESSIONS_PATH, { credentials: "same-origin", headers: { accept: "application/json" } }),
        fetch(ASSETS_PATH, { credentials: "same-origin", headers: { accept: "application/json" } }),
      ])
      if (!sessionsResponse.ok) throw new Error(`sessions HTTP ${sessionsResponse.status}`)
      if (!assetsResponse.ok) throw new Error(`assets HTTP ${assetsResponse.status}`)
      setSessions(arrayOf((await sessionsResponse.json()).sessions))
      setAssetItems(arrayOf((await assetsResponse.json()).assets))
    } catch (caught) {
      setAssetError(String((caught && caught.message) || caught))
      setAssetItems([])
    }
  }

  return React.createElement(
    "div",
    { className: "wb-root" },
    error
      ? React.createElement("div", { className: "wb-err" }, `读取状态失败：${error}`)
      : null,
    snapshot === null && error === null
      ? React.createElement("div", { className: "wb-empty" }, "正在读取桥接状态…")
      : [
        React.createElement(
          BridgeDrawer,
          {
            key: "bind",
            title: "绑定",
            meta: summary,
            open: drawerOpen.bind,
            onToggle: () => {
              if (drawerOpen.bind) {
                setSel(null)
                setAssetFormKind(null)
              }
              toggleDrawer("bind")
            },
          },
          rows.length === 0
            ? React.createElement("div", { className: "wb-empty wb-empty-sm" }, "还没有绑定")
            : React.createElement(BridgeTable, { rows, online, sel, onToggle: toggle }),
          React.createElement(DetailPanel, {
            key: "detail",
            sel,
            rows,
            online,
            bridge,
            onPick: next => setSel(next),
            onClose: () => setSel(null),
            onMutate: () => reload(),
            onDelete: () => {
              setSel(null)
              reload()
            },
          }),
          assetFormKind === null
            ? React.createElement(
              "div",
              { key: "add", className: "wb-actions" },
              React.createElement("button", {
                className: "wb-ghost",
                type: "button",
                onClick: openAssetForm,
              }, "＋ 从仓库绑定"),
            )
            : React.createElement(AssetBindForm, {
              key: "asset-form",
              sessions,
              assets: assetItems,
              error: assetError,
              kind: assetFormKind,
              onKindChange: setAssetFormKind,
              onCancel: () => setAssetFormKind(null),
              onDone: () => { setAssetFormKind(null); reload() },
            }),
        ),
        React.createElement(
          BridgeDrawer,
          {
            key: "repo",
            title: "仓库",
            meta: "连接器资产",
            open: drawerOpen.repo,
            onToggle: () => toggleDrawer("repo"),
          },
          React.createElement(AssetRepoView),
        ),
      ],
  )
}

/**
 * The "开始" guide card.
 *
 * The guide page lists one capsule per `guide` entry, rendered through the
 * `sidebar.right.tab.guide.entry` seat keyed by the tab type's definition id —
 * so a provider that wants a live card registers its own component there and
 * keeps the standard title/description fallback for everyone else. The card is
 * the way in: its click opens the real tab in place, exactly as the shipped
 * terminal card does.
 *
 * Props are the framework's: `title`, `description`, `kind`, and the
 * `useTabInfo` hook that yields the containing tab (whose `actions.openTab`
 * lands the page in that pane).
 */
function WecomBridgeGuideCard({ title, description, kind, useTabInfo }) {
  const [snapshot, setSnapshot] = useState(null)
  // The seat is session-scoped, so the hook is always present in practice; the
  // fallback keeps the card renderable if a host ever omits it.
  const info = typeof useTabInfo === "function" ? useTabInfo() : null
  const tab = info && info.tab

  // The guide card renders before the tab body ever mounts, so this component
  // owns its own style injection: waiting for the pane would leave the card
  // unstyled exactly when it is the only thing on screen.
  useEffect(() => {
    ensureStyles()
  }, [])

  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const response = await fetch(STATE_PATH, { credentials: "same-origin", headers: { accept: "application/json" } })
        if (!response.ok) return
        const body = await response.json()
        if (alive) setSnapshot(body)
      } catch {
        // A card without numbers is still a usable card.
      }
    }
    load()
    const timer = setInterval(load, POLL_MS)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [])

  const rows = arrayOf(snapshot && snapshot.rows)
  const botOnline = rows.filter(row => row.botState === "online").length
  const online = bridgeIsOnline(snapshot)
  const meta = rows.length === 0
    ? (description || "还没有绑定")
    : `${rows.length} 条绑定 · ${botOnline} 台在线${online ? "" : " · 桥掉线"}`

  const open = () => {
    if (tab && tab.actions && typeof tab.actions.openTab === "function") {
      tab.actions.openTab(kind || BRIDGE_TAB_KIND, { replaceTab: true })
      // DSH 0.3：目标 tab 已在引导页所在格时 openTab 只揭示、不关闭引导页，
      // 由卡片在打开后自行关闭（与内置 GuideBody 同一顺序）。
      if (typeof tab.actions.close === "function") tab.actions.close()
    }
  }

  return React.createElement(
    "button",
    {
      className: "wb-card",
      type: "button",
      "data-sidebar-right-guide-entry": kind || BRIDGE_TAB_KIND,
      "aria-label": description === undefined ? title : `${title} ${description}`,
      onClick: open,
    },
    React.createElement(
      "span",
      { className: "wb-card-badge", "aria-hidden": "true" },
      React.createElement(
        "svg",
        { width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" },
        React.createElement("path", { d: "M2.5 6h9.6l-2.4-2.4" }),
        React.createElement("path", { d: "M13.5 10H3.9l2.4 2.4" }),
      ),
    ),
    React.createElement(
      "span",
      { className: "wb-card-body" },
      React.createElement(
        "span",
        { className: "wb-card-titleRow" },
        React.createElement(Dot, { color: online ? COLORS.online : COLORS.offline, live: online }),
        React.createElement("span", { className: "wb-card-title" }, title || BRIDGE_TAB_TITLE),
      ),
      React.createElement("span", { className: "wb-card-desc" }, meta),
    ),
    React.createElement("span", { className: "wb-card-go", "aria-hidden": "true" }, "›"),
  )
}

/** The tab chip. */
function WecomBridgeTabTitle() {
  return React.createElement("span", { style: { display: "inline-flex", alignItems: "center", gap: 6 } }, BRIDGE_TAB_TITLE)
}

/**
 * Register the tab type and both keyed seats.
 *
 * @param {any} ctx - a Context carrying `sidebarRightTabs` and `sidebarRight`.
 */
function registerWecomBridgeView(ctx) {
  const tabs = ctx.sidebarRightTabs
  const column = ctx.sidebarRight
  // Refuse to register half a tab type: a body seat with no type would dispatch
  // into nothing.
  if (tabs === null || typeof tabs !== "object" || typeof tabs.register !== "function") return
  if (column === null || typeof column !== "object" || typeof column.openTab !== "function") return

  ctx.effect(() => tabs.register({
    id: BRIDGE_TAB_ID,
    kind: BRIDGE_TAB_KIND,
    // No `keepMounted`: an unvisited body must never render, so it never polls.
    title: () => BRIDGE_TAB_TITLE,
    guide: [{
      id: BRIDGE_TAB_ID,
      order: 910,
      title: () => BRIDGE_TAB_TITLE,
      description: () => BRIDGE_TAB_DESCRIPTION,
    }],
  }), "wecom-bridge: tab type")

  ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register(
    { name: "sidebar.right.pane.tab", key: BRIDGE_TAB_ID },
    WecomBridgeView,
  ))

  ctx.slots.inject("sidebar.right.pane.tab.title", () => ctx.slots.register(
    { name: "sidebar.right.pane.tab.title", key: BRIDGE_TAB_ID },
    WecomBridgeTabTitle,
  ))
}

const name = "dsh-sun-botbridge"
const inject = ["slots"]

function apply(ctx) {
  ctx.inject(["sidebarRightTabs", "sidebarRight"], injected => {
    registerWecomBridgeView(injected)

    // The guide card is its own seat, keyed by this type's definition id: the
    // guide page renders whatever is registered under that key and falls back to
    // the standard title/description card when nothing is.
    const slots = injected.slots
    if (slots && typeof slots.inject === "function") {
      slots.inject("sidebar.right.tab.guide.entry", () => slots.register(
        { name: "sidebar.right.tab.guide.entry", key: BRIDGE_TAB_ID },
        WecomBridgeGuideCard,
      ))
    }
  })
}

module.exports = {
  name,
  inject,
  apply,
  BRIDGE_TAB_ID,
  BRIDGE_TAB_KIND,
  WecomBridgeView,
  WecomBridgeTabTitle,
  WecomBridgeGuideCard,
  registerWecomBridgeView,
  bridgeIsOnline,
  BridgeDrawer,
  BINDING_KINDS,
  BridgeTable,
  bindingKindOf,
  // Exported for the bundle-level tests only: the host uses `name`/`inject`/
  // `apply`, but the row and its editor are the two pieces whose text is a
  // product decision (name + tail, 学到/手填), so they are testable without a
  // browser by rendering the generated bundle with a stub React.
  Shore,
  BindingEditor,
  // 新增绑定的表单同理：平台切换、按平台只发对应的那两把凭据，是这一版新增的
  // 产品决定（AC-6），没有浏览器也要能钉住。
  BindForm,
  AssetBindForm,
  AssetRepoView,
  // 详情面板的**标题**是同一类产品决定：飞书行的 `botId` 是空串，标题的兜底
  // 要是照抄 `shortBotId(row.botId)` 就会渲染出一个空标题。它不导出就测不到
  // （评审 2026-12-14 的变异实验：把兜底改回 `shortBotId` 后 281 条全绿）。
  DetailPanel,
}

    return module.exports;
  },
});
