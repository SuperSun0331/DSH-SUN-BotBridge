# 机器人桥 · DSH-SUN-BotBridge

> 把 **DeepSeek Harness（DSH）** 里的会话和企业微信 / 飞书机器人接在一起。

机器人桥是一个 DSH 双侧插件：在机器人被 @ 或收到私聊时，把消息送进你指定的 DSH 会话；agent 的答复自动回到触发消息所在的企业微信 / 飞书会话。同一个会话可以同时绑定企业微信行和飞书行，两边各自建连、互不影响。

![机器人桥面板（脱敏演示数据）](docs/screenshots/bridge-panel.png)

## 功能

- **企业微信 + 飞书**：企业微信智能机器人与飞书企业自建应用都用官方 SDK 的**长连接**接收消息，**不需要公网回调地址**。
- **一行两个地址**：一个机器人可以同时在群里被 @、又被人私聊；群和私聊各有一个地址，另有私聊准入名单。
- **消息双向**：消息进入绑定的 DSH 会话，答复按触发来源回群或回私聊；一轮只回「收到」+ 最终答复。
- **图片与文件**：
  - 入站：企业微信图片 / 文件 / 视频，飞书图片 / 文件，下载后保存到目标会话工作区的 `attachments/`，agent 可直接读取；支持引用消息（企业微信）。
  - 出站：给 agent 注册 `wecom_send_file` 工具，把会话工作区里的图片或文件发回绑定的企业微信 / 飞书会话。
- **侧边栏面板**：三列表格（会话 · 机器人桥 · 机器人）汇总所有绑定、连接状态与异常；在面板里新增绑定、解绑、改名字 / 提示词 / 密钥，无需重启宿主。
- **n8n 入口（可选）**：带 token 的 HTTP 入口，可把邮件 / 文本交给指定会话，或主动推送 markdown 消息。
- **多入口共用会话**：绑定是交换机，不创建新会话；群聊和私聊共享同一个会话历史。

## 截图

### 绑定面板

演示数据；企业微信与飞书可以出现在同一张表里。

![机器人桥面板](docs/screenshots/bridge-panel.png)

### 新增绑定

![新增绑定表单](docs/screenshots/add-binding.png)

## 安装

要求：Node.js ≥ 20，DeepSeek Harness 满足 `dsh-sun-botbridge` 的 peer 范围（DSH 0.3 可用，兼容部分 0.2.x）。

```sh
git clone https://github.com/SuperSun0331/DSH-SUN-BotBridge.git
cd DSH-SUN-BotBridge
npm install

# 把仓库目录 link 进你要用的 profile（路径用绝对路径）
dsh plugin --profile desktop add link:/absolute/path/to/DSH-SUN-BotBridge
```

然后把 `"dsh-sun-botbridge"` 加进该 profile `package.json` 的 `dsh.profile.bundles` 数组，重启 DSH 宿主。桌面版 profile 由 Electron 管理，使用桌面版自带的 carrier CLI 或按照 DSH 的插件安装入口操作即可。

> 从旧名 `dsh-wecom-bridge` 升级：把 profile 依赖、`link:` 与 `bundles` 中的包名改为 `dsh-sun-botbridge`，重启宿主。HTTP API 路由、默认状态目录与出站工具名保持旧名兼容（见文末）。

## 配置

profile 的 `cordis.patch.yml` 示例：

```yaml
- id: sun-botbridge
  name: dsh-sun-botbridge
  config:
    demo: false            # true 时表格显示三行演示数据，用来预览面板
    defaultPrompt: "Markdown 直答，≤500 字，结论先说。"
    # statePath: ~         # 可选，默认 $DSH_HOME/wecom-bridge/state.json
    # n8nBindingId: bind-… # 可选，n8n 网口默认使用哪一行
```

**绑定在面板里维护**。绑定表保存在 `$DSH_HOME/wecom-bridge/state.json`（目录 `0700`、文件 `0600`），里面包含平台凭据，**不要提交、不要截图或分享**。只有当这个文件不存在时，插件才会用 `config.bindings` 播种；文件存在时一切以文件为准。`state.json` 只保存跨重启的事实（会话、机器人、凭据、群 / 私聊地址、成员名单、提示词、显示名与去重表）；运行中的连接状态不落盘。

## 连接企业微信

1. 在企业微信管理后台为智能机器人取得 **机器人 ID** 和 **密钥**。
2. 打开侧边栏「机器人桥」面板，点「＋ 新增绑定」，平台选「企业微信」，填入机器人 ID 与密钥，选择正在运行的 DSH 会话，点「绑定」。
3. 在目标群里 @ 一次机器人，它就会记住这个群；群成员 @ 过机器人后可以从私聊进入同一个会话。私聊准入名单为空时不会放行私聊。

## 连接飞书

1. 在[飞书开放平台](https://open.feishu.cn/app)创建**企业自建应用**并开启**机器人**能力。
2. 「事件与回调」→ 事件配置 → 订阅方式选择**长连接**；订阅事件 `im.message.receive_v1`。
3. 在「凭证与基础信息」中取得 **App ID**（`cli_` 开头）与 **App Secret**；在「版本管理与发布」创建并发布版本。
4. 在机器人桥面板新增绑定，平台选「飞书」，填 App ID 与 App Secret，选择会话并绑定；发布后在飞书群里 @ 一次应用即可认领群。

飞书群里的消息必须 @ 到机器人自己才会处理：判据来自机器人自己的 `open_id`（`GET /open-apis/bot/v3/info` 返回的 `bot.open_id`），拿它去比对 `mentions` 里的 `open_id`；不是「`mentions` 非空就算」，也不能拿 `mentions[0]` 的名字当机器人名字，`@所有人` 不算。若另外授予「获取群组中所有消息」权限，桥会收到群里的全部消息，但只处理 @ 到自己的那些。飞书 p2p 与群消息都带 `chat_id`，答复永远发回触发消息所在的会话。

## 消息与附件

- **入站附件**落在会话工作区 `<cwd>/attachments/` 下，注入给 agent 的提示带工作区相对路径（例如 `[附件已保存：attachments/截图.png]`）。文件名会净化；重名自动加序号；同一条消息重投不会重复落盘。
- **上限**：单文件 25 MB，一条消息最多 10 个附件；不清理历史附件（它们属于会话工作区）。
- **企业微信**：支持文本、语音转录、图文混排、图片 / 文件 / 视频；引用消息里的文字与图片 / 文件 / 视频也会带给 agent。
- **飞书**：支持文本、图片、文件；富文本（post）/ 音频 / 视频 / 表情 / 卡片暂不支持，会回复一句明确提示。
- **私聊准入**：企业微信行只能由在群里 @ 过机器人的成员私聊认领，且只认第一个；飞书行按触发消息的 `chat_id` 回复。

### 出站发送文件

`wecom_send_file` 是给 agent 的工具，调用一次发送一个工作区内的普通文件：

```json
{ "path": "attachments/截图.png" }
```

- 只允许发送**当前会话工作区内**的普通文件；路径会做词法前缀与 `realpath` 双重校验，工作区外、符号链接逃逸、目录等一律拒发。
- 图片扩展名 `.png .jpg .jpeg .gif .webp` 按图片消息发送，其余按文件消息发送。
- 大小限制：企业微信 ≤ 48 MiB；飞书图片 ≤ 10 MB、其它文件 ≤ 30 MB。
- 有本轮触发消息时优先挂在触发消息上回复，否则主动推送（默认私聊优先、群兜底）；同一回合同内容复用上传结果，但每次都发消息；上传与发送失败会以可读错误交给 agent。
- 发出后不可撤回：agent 决定发什么，请按需使用。

## n8n 网口

插件可注册带 token 的 HTTP 入口（`/api-wecom-bridge/n8n/mail` 与 `/api-wecom-bridge/n8n/push`）。token 每次请求现读 `$DSH_HOME/wecom-bridge/n8n-token`（`0600`）；文件不存在时一律 403，不会退化成无鉴权。支持 `Authorization: Bearer …` 或 `X-Ask-Token`。默认目标选择顺序是配置 `n8nBindingId` → `n8nBotId` 匹配 → 第一行绑定；推送默认私聊优先，再用群。

## 安全与隐私

- `/api-wecom-bridge/state` **不返回凭据**，只返回面板需要的摘要与平台尾号。
- 凭据只保存在宿主本地 `state.json`（`0700` / `0600`）；`.gitignore` 已忽略 `node_modules`、日志、tarball 等构建产物。
- 面板的新增 / 修改 / 解绑接口要求同源 `Origin` 与 `Host`；跨站请求会被拒绝。
- 附件只写入会话工作区；出站文件默认从严限制在工作区内。
- 测试与文档只使用合成凭证 / 演示数据，不包含任何真实 key 或用户标识。

## 兼容性名称

以下名称保留旧名以兼容已有绑定与 n8n 集成，不随展示品牌（机器人桥）或包名（`dsh-sun-botbridge`）改变：

- HTTP 路由：`/api-wecom-bridge/*`
- 默认状态与 token 目录：`$DSH_HOME/wecom-bridge/`
- 出站工具：`wecom_send_file`
- 平台字段值 `wecom`、日志前缀等内部标识保留原样

## 开发

```sh
npm install
npm run check
npm test                  # node --test test/*.test.mjs
node scripts/build-client.mjs   # 修改 client/client-source.cjs 后重建 lib/client.js
```

`lib/client.js` 是由 `client/client-source.cjs` 构建的 bundle，测试会校验两者逐字节一致。插件目录结构与模块边界：

- `lib/host/`：宿主半（平台适配、路由、状态、附件、n8n、出站工具）
- `client/`：面板源码；`lib/client.js` 为构建产物
- `test/`：单元测试与脱敏夹具（平台 ID、密钥等均为合成值）

## 项目历史

重要变化、变更动机与原始提交记录见 [docs/history/README.md](docs/history/README.md)。

- [2026-12-21 · 一个会话同时挂企微与飞书两行](docs/history/2026-12-21-one-session-two-rows.md)

## License

[MIT](LICENSE) © 2026 SuperSun0331
