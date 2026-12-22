# 2026-12-21 · 一个会话同时挂企微与飞书两行

> 历史档案：原 PR [SuperSun0331/DSH#1](https://github.com/SuperSun0331/DSH/pull/1)（已合并并关闭）。原 DSH 仓为私有，这里保存原始 PR 正文与提交记录，方便读者理解这次改动的背景、取舍和实现。
>
> 原文中的 `plugins/dsh-wecom-bridge/` 是改名前路径；当前插件目录为 `plugins/dsh-sun-botbridge/`。

| 项 | 值 |
| --- | --- |
| 原 PR | #1 · fix(bridge): 允许一个会话同时挂企微与飞书两行 |
| GitHub Issue 镜像 | [#1](https://github.com/SuperSun0331/DSH-SUN-BotBridge/issues/1) |
| 状态 | closed · merged |
| 分支 | `fix/one-session-two-rows` → `main` |
| Base / Head | `35ae10f` → `08e029e` |
| 合并提交 | `6bc323c` |
| 作者 | `hw-2c2g[bot]` |
| 改动 | 4 files · +94 −5 |
| 提交 | `5d3b027` fix · `08e029e` test |

## 原始 PR 正文

## 这是什么

分支 `fix/one-session-two-rows`，基于 `origin/main`（`35ae10f`），只动 `plugins/dsh-wecom-bridge/`。
两个提交：`5d3b027` 修复、`08e029e` 回归测试。

## 背景


## 背景

一个 DSH 会话想同时从企业微信和飞书两个入口说话（同一个 agent，两个 IM 地址）。
当前版本拒绝这种用法，而且拒绝得不只是一处。

## 问题：两个「一个会话一行」的单值假设

### 1. `bind()` 直接拒绝第二行

```
{"ok":false,"error":"这个会话已经有一条绑定了"}
```

### 2. `bySession` 是单值表，后 attach 的行会把先来的挤掉

`handleAgentEvent` 用 `bySession.get(agent.id)` 找「这一行」，而 `attach()` 写的是
`bySession.set(agent.id, bindingId)`。两行共用一个会话时：

- 只有最后 attach 的那行能被事件找到；
- 另一行注入的消息**永远收不到 `turn-stopping`**；
- 于是那一行常驻 `running`、永不回复，只能等 10 分钟超时。

实测：企微行 16:37 注入成功后，面板一直「运行中」，直到超时也没发出答复；
同一时刻独占会话的 n8n 行收发正常。

## 改动（2 个文件，4 处）

| 位置 | 改动 |
|---|---|
| `lib/host/runtime.js` `bind()` | 会话重复判定加**平台维度**：同平台仍只许一行（否则两条连接抢同一批帧），跨平台允许 |
| `lib/host/runtime.js` `findBindingBySession()` | 优先返回 `turn === 'running'` 的那行——出站工具（发文件）要落在触发这一轮的平台上，否则会串台到另一个 IM |
| `lib/host/router.js` `handleAgentEvent()` | 改为**逐行派发**：遍历同一 agent 的所有行，每行用自己的 `pending` 按 msgid / turn 过滤。不再依赖 `bySession` 做事件路由 |
| `lib/host/runtime.js` boot | 启动时把残留的 `turn:'running'` 归位为 `idle`。超时计时器随进程消失了，否则重启后那一行永久卡住 |

## 为什么逐行派发是安全的

每行的 `pending` 自带归属：`agent/inbox/claimed` 只有 `source.bindingId` 匹配的行才认领
turn；`assistant-stream` / `turn-stopping` / `agent/error` 都先比对 `pending.turn`。
不属于它的帧在下游就被过滤掉，不会重复回复。

## 测试

`node --test test/router.test.mjs test/runtime.test.mjs test/state.test.mjs` → **129 passed / 0 failed**。

新增两条回归测试，**在 `35ae10f` 上都是失败的**，在分支上都通过：

- `router.test.mjs`：同一个 agent 挂两行，在企微行发起的一轮必须由企微行收尾（旧实现里后 attach 的飞书行会挤掉 `bySession`，企微行永远收不到 `turn-stopping`）。
- `runtime.test.mjs`：`bind()` 允许同会话跨平台挂第二行，同平台第二行仍然 409。

## 手工验证

- 同一会话挂企微 + 飞书两行，两行均 `online`；
- 企微私聊注入 → 答复按原路返回企微；飞书私聊/群聊同样；
- 群消息的 @ 判断仍按 `mentions` 走，p2p 不受影响；
- 现有单行绑定（n8n 行、群绑定行）行为不变；
- 补丁重放在原始文件上，与实测安装文件逐字节一致。

## 兼容性

- 只放开**跨平台**的复用；同一平台对同一会话仍然只允许一行。
- 数据格式不变，`state.json` 无需迁移。
- 老版本写下的残留 `running` 行会在启动时自动归位。

## 提交记录

| Commit | 时间（+0800） | 作者 | 标题 | 改动 |
| --- | --- | --- | --- | --- |
| `5d3b027` | 2026-12-21 17:46:06 | hw-2c2g[bot] | fix(bridge): let one session host one row per platform | `lib/host/router.js` +15 −2 · `lib/host/runtime.js` +16 −3 |
| `08e029e` | 2026-12-21 17:48:08 | hw-2c2g[bot] | test(bridge): pin one-session-two-rows with two regression tests | `test/router.test.mjs` +30 · `test/runtime.test.mjs` +33 |

完整补丁：[5d3b027](patches/2026-12-21-5d3b027.patch) · [08e029e](patches/2026-12-21-08e029e.patch)

### 5d3b027 — commit message

```
fix(bridge): let one session host one row per platform

bind() rejected a second row for the same session, and agent events reached
bindings through bySession, a single-value map. Both assumed one row per
session, so an agent reachable from both WeCom and Feishu could not work:
whichever row attached last won bySession, and the other row's in-flight turn
never saw turn-stopping -- it stayed pinned at "running" and never replied.

- bind(): scope the duplicate-session check by platform, so one platform still
  owns at most one row per session.
- handleAgentEvent(): dispatch to every row attached to the agent and let each
  row filter by pending msgid/turn, instead of looking up a single row.
- findBindingBySession(): prefer the row whose turn is running, so outbound
  tool calls land on the platform that triggered the turn.
- boot: reset a persisted running turn to idle; its timeout timer died with the
  previous process.
```

### 08e029e — commit message

```
test(bridge): pin one-session-two-rows with two regression tests

Both fail on 35ae10f and pass with the fix:

- router: two rows attached to the same agent -- a turn started on the WeCom
  row must settle on that row, not on whichever row attached last.
- runtime: bind() accepts a second row for the same session on a different
  platform, and still refuses a second row on the same platform.
```
