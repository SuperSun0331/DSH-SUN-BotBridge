---
name: dsh-sun-botbridge
description: DeepSeek Harness 机器人桥（BotBridge）使用引导：给会话绑定企业微信、飞书机器人或邮箱（mail），管理连接器资产仓库（资产导入、从仓库绑定、解绑）。当用户说“机器人桥”“企微桥”“飞书桥”“连接器资产”“从仓库绑定”“绑定邮箱”“mail 邮件”“导入交接 CSV”或“机器人/邮箱离线了”时使用。
---

# 机器人桥（dsh-sun-botbridge）使用引导

机器人桥把**一个活着的会话**接到一个连接器上：企业微信 bot、飞书 bot 或邮箱（IMAP/SMTP）。
资产与绑定是两层，别混：

- **仓库（资产池）**：`$DSH_HOME/sun-botbridge/assets.json`（0600，含凭据，绝不外泄）。资产分 `bot`（wecom / feishu）与 `mail`。
- **绑定**：一条「会话 ⇄ 资产」的连接。一个会话可以绑多个资产；一个资产同一时间只绑一个会话；换绑要先解绑。

## 面板（右侧栏）

「开始」里只有一张「机器人桥」入口卡。页签内是两块可折叠抽屉：

- **绑定**：一张全量平铺绑定表 + 一个「＋ 从仓库绑定」入口；点开先在「绑定类型」里选「企微机器人绑定 / 飞书机器人绑定 / 邮箱绑定」，资产下拉只剩该类的空闲资产，再选会话 → 选资产 → 绑。会话下拉列的是 DSH 的全部可见会话（含未激活的持久化会话），不只是当前 live agents。没有直填凭据的新增绑定表单。绑定与编辑表单里提示词一栏叫「机器人提示词」。
- **仓库**：资产清单（`GET /api-wecom-bridge/assets`）与导入入口（`POST /api-wecom-bridge/assets/import`）。清单只给 `publicAsset()` 脱敏视图；每个资产的「已绑定」行标明它当前被哪个会话占用。

## 常见操作

- 导入交接 CSV：`node scripts/import-assets.mjs --dir <交接目录>`；读 `feishu-agent-mailboxes.csv` / `feishu-bots.csv` / `wecom-bots.csv`，重复运行幂等；也可在仓库面板导入。
- 从仓库绑定：`POST /api-wecom-bridge/bind` 传 `{assetId, sessionId, prompt?}`。选中的会话如果还没加载，绑定会先 `resolveAgent` 恢复它再绑；资产已被别的会话绑走会 409「这个资产已经绑定到 …，先解绑原来的那条」。
- 解绑：`POST /api-wecom-bridge/unbind` 传 `{id}`（绑定 id）。解绑不删会话历史。
- 看状态：`GET /api-wecom-bridge/state`。`botState` = `online`/`offline`，`lastError` 是原因（缺凭据 / 连不上）。
- 这些接口都要宿主登录态（同源 cookie）；shell 直接 curl 会 401，不要绕。

## mail（邮箱）怎么工作

- 绑定后 IMAP 轮询（默认 60s；config `mailPollMs` 可调）。首次成功只记 uidNext 基线，之前的历史邮件不回灌。
- **发件人白名单**：只接受当前被使用的邮箱资产地址（= 当前所有 mail 绑定行的 email，仓库显示「已绑定」）；trim + 小写精确匹配。未命中会丢弃：不注入、不回信、不标 active，只记 warn；绑定即生效，解绑即失效。只做 From 地址比对，不做 DKIM/SPF 验签。
- 新邮件会作为普通用户消息注入绑定会话：带「主题 / 发件人 / 正文 / 附件已保存路径」。
  **直接正常回答就会原样 SMTP 发回给发件人**（`Re: <主题>`、带 In-Reply-To）；不需要另调工具，非最终 ACK 不会变成第二封信。
- 入站附件落在会话工作区的 `attachments/`（注入文本给相对路径），单文件上限 200 MB；飞书 file / video 走 16 MiB Range 分片下载（>100 MB 必须）。出站文件用 `wecom_send_file`。
- 飞书视频消息是 `message_type: media`：用 `file_key` 下载视频本体（`image_key` 只是封面，不下载），落盘后按附件交给会话；富文本 post 里的视频仍不支持。
- 每个邮箱 `dailySendLimit`（默认 100 封/天）硬限，计数在 `$DSH_HOME/sun-botbridge/mail-usage.json`；超了报「今日发信额度已用完」。
- 资产/绑定的脱敏视图只有 `hasPassword` / `hasSecret`，不会出现 password / secret / appSecret。

## 别踩的坑

- 别把 `assets.json` 的 password / secret / appSecret 打印、记录或发给人；用面板的脱敏视图，或只说 has* 标志。
- 未绑定的资产不会主动连接。仓库里注明「保留（不接入任何链）」的邮箱别绑。
- 「这个会话打不开：…」→ 会话恢复失败（先确认该会话还在侧边栏里，再重试）。
- 从仓库按 `assetId` 绑不受旧的「同平台一行」限制：同一个会话可绑多个资产。
- mail 绑定行的 `chatName` 是资产名；**本轮邮件主题**看注入提示词里的「主题」。
- 真连接状态以 `botState` 为准：IMAP 登录成功并建立基线后才变 `online`。
- 桥通过宿主根 context resume 冷会话，这些 Agent 由宿主托管到宿主退出；插件热重载/卸载不得 dispose 它们（否则会打断 Web GUI 等其它客户端正在跑的回合）。桥自己注入的回合若恰逢重载会继续跑完，但旧 pending/回复通道已丢，不会回 IM / n8n。

## 相关文件（`plugins/dsh-sun-botbridge/`）

- 资产仓库 `lib/host/assets.js`；邮件适配器 `lib/host/platform/mail.js`
- 面板接口 `lib/host/api.js`；装配 `lib/host/runtime.js`；导入脚本 `scripts/import-assets.mjs`
- 说明 `README.md` 的「连接器资产仓库与邮件」一节
