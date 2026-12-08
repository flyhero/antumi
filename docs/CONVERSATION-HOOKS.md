# 会话钩子插件（设计提案）

> 状态：设计提案（RFC，待对齐边界与分期范围；尚未实现）。与 [插件](PLUGINS.md)、[手机端](MOBILE.md)、[聊天平台频道](CHANNELS.md) 的关系见下文「背景与边界」。

本文档论证并设计一套面向 Antumi 插件体系的**会话钩子（Conversation Hooks）**扩展机制：允许第三方或自建插件在独立常驻进程中实时接收会话关键事件（权限审批、Agent 提问、本轮结束、异常退出、请求已被他端解决），并通过受控的反向调用把用户的实时反馈（**同意权限、拒绝权限、拒绝并附带修改意见、回答问答卡、输入补充意见、打断本轮**）写回会话。

---

## 背景与边界

### 1. 要解决什么问题

离开电脑时，用户需要及时获知「哪个会话在等审批或提问、哪一轮刚结束或失败」，并往往希望在熟悉的通知或 IM 入口里直接完成最小闭环操作（同意/拒绝一次操作、补充一句修改意见、回答一道选择题），而不必每次都回到桌面端。

现有机制各自覆盖了一部分场景，但彼此割裂：

| 现有能力 | 位置 | 解决的问题 | 局限 |
| --- | --- | --- | --- |
| 通用推送地址（`pushUrl`） | `packages/core/src/mobile-service.ts`（`defaultPost`） | 单向 HTTP POST 到 ntfy 等地址 | 无会话标题与摘要、无角标、无实时反馈通道 |
| 华为 Push Kit | `packages/core/src/harmony-push.ts` | 鸿蒙 App 关闭后推送脱敏摘要与角标 | 硬编码在 core 内，仅服务鸿蒙 |
| 个人微信远程 | `packages/core/src/wechat-remote.ts` | 个人微信私聊查询与有限审批/回答 | 硬编码在 core 内，仅支持腾讯 iLink 协议与单账号 |
| 聊天平台频道（飞书/钉钉/企微/Slack） | `packages/core/src/channel-service.ts`、`docs/CHANNELS.md` | 外部提问者在群聊 @机器人，于受限沙盒（`lockdown`）会话中回答 | 面向「外部提问者」而非「电脑主人遥控自己的会话」 |
| 内部 RPC（`127.0.0.1` + `core.json` token） | `packages/core/src/rpc-server.ts` | 桌面端与内置网关通信 | 持有完整 token，跨版本无外部兼容承诺（见 Issue `#283`） |

在 Issue `#283` 中，维护者已经认同「**最小权限的外部入口**」这一方向，并指出它需要单独设计凭据、权限范围，以及面向外部场景的清晰契约。与其在 `packages/core` 内继续为 APNs、飞书私聊卡片、Telegram Bot、Slack 互动消息、Bark、企业内部审批系统逐一硬编码，不如把**「会话事件订阅 + 受控实时写回」**抽象为插件系统的标准贡献点（`contributes.hooks`），直接复用已有的插件安装、版本兼容检查、设置表单与进程隔离体系。

### 2. 为什么这在现有架构上完全可行（源码依据）

以下核心底座均已存在于当前 `main` 分支，无需推倒重来：

1. **统一会话事件源已就绪**：
   - `packages/core/src/main.ts`（约第 231–285 行）中 `conversations` 已向 `wechat`、`mobile`、`channels`、`schedules`、`routines`、`discussions`、`squads` 统一派发 `changed`、`chatItems`、`deleted` 事件。
   - `packages/protocol/src/conversation-alerts.ts`（`conversationAlert`、`conversationWaiting`、`conversationAsking`、`waitingCount`）已把提醒判定与桌面角标计数抽成纯函数，可直接复用，不另立规则。
2. **完整的审批与问答数据结构已就绪**：
   - `packages/protocol/src/chat.ts`（约第 325–356 行）的 `approval` 条目已携带 `requestId`、`tool`、`title`、`detail`、`decisions`、`choices`、`reason`、`runModes`、`resolution`；`question` 条目已携带 `requestId`、`questions`、`answers`、`resolution`、`async`。外部卡片渲染所需的结构化信息完整。
3. **脱敏摘要工具已就绪**：
   - `packages/core/src/notice-excerpt.ts`（`noticeExcerpt`）与 `packages/core/src/channel-output.ts`（`redact`、`withoutMachinePaths`）已在 `MobileService.quoted()`（`packages/core/src/mobile-service.ts`）中验证，可默认遮蔽疑似密钥、隐藏本机路径、去除 Markdown 与代码块并截断至 200 字符。
4. **并发安全的实时写回原语已就绪**：
   - `packages/core/src/chat-host.ts` 已提供 `send(conversationId, text, images, queue, steer, ref)`（第 505 行）、`respond(conversationId, requestId, answer)`（第 726 行）、`interrupt(conversationId)`（第 746 行）；
   - `ChatAnswer`（`packages/core/src/chat-driver.ts` 第 82 行）定义为 `{ decision, choice?, mode?, message?, answers?, saved? }`，天然支持**同意、拒绝、按选项放行、切换执行模式、拒绝/批复时附带文字意见（`message`）、回答问答卡（`answers`）**；
   - 多端（桌面、手机、插件）同时回答同一 `requestId` 时，core 是唯一裁决者，后到请求会明确收到 `chat-request-gone`；
   - `WechatOwnerActions`（`packages/core/src/wechat-remote.ts` 第 59 行）与 `conversations.pendingRemoteRequest`（`packages/core/src/main.ts` 第 1456 行）已验证「外部控制器通过极简动作表安全操作会话」的模式。
5. **插件底座的向前兼容与隔离机制已就绪**：
   - `packages/protocol/src/plugin.ts`（第 32 行）的 `PluginManifest.contributes` 采用可扩展结构；
   - `packages/core/src/plugin-service.ts`（第 32、58–62 行）已通过 `unread` 保留旧版无法解析的新插件记录，升级/降级不会破坏用户已有配置；
   - `packages/core/src/plugin-package.ts` 与 `packages/core/src/plugin-process.ts`（第 40 行）已具备纯 JS 包校验、无 shell 启动、环境变量白名单与 stderr 限流。

### 3. 唯一需要补齐的架构缺口：常驻插件进程模型

现有 `PluginProcess`（`packages/core/src/plugin-process.ts` 第 50 行）是**单次调用短生命周期模型**：每次方法调用 `spawn` 一个新 Node 进程，拿到结果后即 `SIGTERM` 退出。该模型适合按需拉取的任务来源与插件页面，但无法支撑会话钩子的两个核心诉求：

- **高频事件推送与连接复用**：会话状态变更若每次都冷启动 Node 进程，开销大且无法维持 APNs HTTP/2、IM 平台 WebSocket / 长轮询连接池；
- **外部实时反馈接收**：用户在飞书卡片、Telegram Bot 或 Webhook 回调中点击「允许 / 拒绝 / 输入意见」时，必须有常驻进程持续监听并即时通过反向通道交回 core。

好在 core 内部已有三个成熟的常驻子进程先例——手机网关（`gateway-main.ts`）、频道网关（`channel-gateway-main.ts`）和微信传输进程（`wechat-ilink-worker.ts`）。复用同一套「独立 Node 进程 + 全双工 stdio NDJSON + 指数退避重启 + 宿主断开即退出」的守护模式，风险与复杂度完全可控。

---

## 信任模型与安全边界

先说清楚插件获得会话写回权意味着什么，后面的所有约束都从这里出发：

- **拥有 `conversation:respond` 或 `conversation:send` 的钩子插件，其能力等价于「可操作的手机」。** 能替用户批准命令或发消息，就能驱动 Agent 在该会话权限模式内执行动作。
- **因此必须遵守最小权限与显式授权**：
  1. **Manifest 声明权限**：插件必须在 `manifest.json` 中显式列出所需权限，缺一不可：
     - `conversation:read`：接收脱敏后的会话标题、摘要与等待状态（所有钩子最低权限）；
     - `conversation:detail`：接收未经省略的审批 `detail`（如完整命令或文件修改预览）；未声明或用户未勾选时，`detail` 一律置为 `null`；
     - `conversation:respond`：回答审批与问答卡；
     - `conversation:send`：向会话发送文字意见（含排队与插话）；
     - `conversation:interrupt`：打断正在运行的回合。
  2. **安装与启用前可见**：在「设置 → 插件」启用钩子时，清晰展示权限清单、脱敏说明与风险提示（与手机配对时的「允许查看 / 允许查看和操作」确认口径一致）。
  3. **默认脱敏与最小暴露**：事件载荷中的回复摘要与问题正文默认经过 `redact` + `withoutMachinePaths` + `noticeExcerpt` 处理；审批事件默认只给工具名、操作标题和选项列表，不附带原始命令和文件路径（除非显式授予 `conversation:detail`）。
  4. **会话与审批范围收敛**：
     - 始终排除外部频道沙盒会话（`isLocked(conversation)`）和内部小助手会话（`isHelper(conversation)`）；
     - 审批策略支持用户在插件设置里限制为「**仅允许单次允许 / 拒绝**」（即禁止插件调用 `allowForSession`、带持久化授权的 `choice` 或放宽 `mode` 到全放行），默认开启保守模式，由用户按需放开；
     - 可选按「全部会话 / 仅授权会话或智能体」收窄范围（复刻微信远程的授权边界）。
  5. **绝不暴露 `core.json` 令牌**：插件进程只通过受控的 stdio NDJSON 协议与 `PluginHookService` 对话，拿不到 core 的 WebSocket token，也无法调用终端、Git、文件读写、凭据管理或任意路径新建会话等其他 RPC。
  6. **幂等与并发裁决**：
     - `conversation.respond` 必须带 `(conversationId, requestId)`，由 core 校验请求仍处于待处理状态；已被桌面或手机处理的请求返回 `chat-request-gone`；
     - `conversation.send` 强制要求插件传入唯一 `ref`（幂等键），防止外部平台 webhook 重试导致向 Agent 重复发消息。

---

## 总体结构与进程模型

```mermaid
flowchart LR
  subgraph Core["@antumi/core"]
    Conv["Conversations / ChatHost<br/>事件源 & 并发裁决"]
    HookSvc["PluginHookService<br/>事件过滤 / 脱敏 / 权限校验 / 动作路由"]
    HookProc["PluginHookProcess<br/>常驻进程守护 / 退避重启 / 有界队列"]
    Conv -- "changed / chatItems / deleted" --> HookSvc
    HookSvc -- "event ↓" --> HookProc
    HookProc -- "action ↑" --> HookSvc
    HookSvc -- "respond / send / interrupt" --> Conv
  end

  HookProc <-- "全双工 NDJSON (stdio)<br/>ELECTRON_RUN_AS_NODE=1" --> Plugin["钩子插件进程<br/>(独立 Node 进程)"]
  Plugin <-- "推送 & 回调<br/>(WebSocket / HTTP/2 / Webhook)" --> Ext["外部通知或 IM 平台<br/>(飞书 / Telegram / Slack / APNs / Webhook)"]
```

### 进程生命周期约束

1. **启动与环境隔离**：沿用 `PluginProcess` 的 `process.execPath` + `argv`（`shell: false`）、`pluginEnvironment(manifest.env, process.env)`（固定 `ELECTRON_RUN_AS_NODE=1`，禁止声明 `NODE_*`、`ELECTRON_*`、`ANTUMI_HOME`、`LD_*`、`DYLD_*`）与 `stderrLines` 日志截断。
2. **宿主退出即终止**：插件监听 `stdin` EOF 与 `stop` 控制帧；core 退出或崩溃导致管道关闭时，插件立即退出，不留孤儿进程。
3. **崩溃隔离与退避重启**：插件异常退出不影响 core，也不影响其他插件；按 `1s → 5s → 30s → 60s` 指数退避重启；1 分钟内连续异常退出 5 次时熔断暂停，并通过插件状态通知桌面界面展示原因，用户可手动重试。
4. **背压与非阻塞**：事件派发全部经有界异步队列（每插件上限 256 条）与 `queueMicrotask` 解耦，**绝不阻塞 `conversations` 主事件循环**；队列满时优先保留 `approval` / `question` / `requestResolved` 事件，丢弃最旧的普通状态事件并记告警。
5. **每个插件单常驻实例**：若一个插件声明了多个 `hooks` 或同时声明了 `sources` / `pages`，`sources` 与 `pages` 继续走原有的短生命周期 `PluginProcess`，互不干扰；`hooks` 走独立的常驻 `PluginHookProcess`。

---

## Manifest 扩展与版本兼容

在 `packages/protocol/src/plugin.ts` 的 `PluginManifest.contributes` 中新增可选的 `hooks` 数组（最多 4 个，与 `pages` 上限一致）：

```json
{
  "id": "acme.notifier",
  "version": "1.0.0",
  "engines": { "antumi": ">=0.24.0 <1.0.0" },
  "contributes": {
    "hooks": [
      {
        "id": "feishu-card",
        "name": "飞书审批卡片",
        "translations": { "en": { "name": "Feishu Approval Card" } },
        "events": [
          "conversation.approval",
          "conversation.question",
          "conversation.requestResolved",
          "conversation.turnFinished",
          "conversation.crashed"
        ],
        "permissions": [
          "conversation:read",
          "conversation:respond",
          "conversation:send"
        ],
        "settings": [
          { "key": "appId", "type": "text", "label": "App ID", "required": true }
        ]
      }
    ]
  },
  "entry": { "runtime": "node", "main": "main.mjs" },
  "env": []
}
```

### 兼容性承诺

- **旧插件完全不受影响**：`contributes.hooks` 默认 `[]`，`runSourcePlugin` 与已有 `runPlugin({ sources, pages })` 保持原签名。
- **不破坏协议主版本**：`PLUGIN_PROTOCOL_VERSION` 保持 `1`；core 在 `handshake` 请求中通过 `features: ['conversation-hooks']` 声明支持钩子（延续 `browser-sessions` / `browser-binary` 的协商约定）。
- **降级保护**：`CORE_FEATURES` 新增 `'plugin-conversation-hooks'`；旧版 core 通过 `PluginService.unread` 保留无法识别的新插件记录，不丢配置；旧版桌面端连接新版 core 时，缺少对应 UI 能力也不影响既有功能。
- **凭据管理**：密钥类凭据（如 Bot Secret、Webhook Signing Key、`.p8` 私钥）不放明文 `settings`，复用现有登录问答（`login` + `CredentialStore`）或密钥类型字段加密存储，日志与状态上报中禁止出现凭据。

---

## 全双工 NDJSON 协议（Hook Wire Protocol）

每行一条 UTF-8 JSON（`stdout` 专用于协议帧，`stderr` 专用于日志）。

### 1. 握手与启停（Host → Plugin / Plugin → Host）

```json
{"type":"call","id":"hello","method":"handshake","params":{"protocolVersion":1,"features":["conversation-hooks"]}}
{"type":"result","id":"hello","result":{"protocolVersion":1,"id":"acme.notifier","version":"1.0.0","sources":[],"pages":[],"hooks":["feishu-card"]}}
{"type":"call","id":"start","method":"hookStart","params":{"hook":"feishu-card","settings":{},"policy":{"allowSessionGrants":false,"includeDetail":false}}}
{"type":"result","id":"start","result":{"ok":true}}
```

停用、更新或 core 关闭时，Host 下发 `{"type":"stop"}` 并关闭 `stdin`，等待最多 500ms 后强杀。

### 2. Core → Plugin：会话钩子事件（`type: "event"`）

每条事件带单调递增序号 `seq`、全局唯一事件 ID `eventId`、毫秒时间戳 `at`，以及精简的会话上下文 `conversation: { id, title, projectNames, agent, waitingCount }`：

| 事件名 | 触发时机 | 关键载荷字段 | 用途 |
| --- | --- | --- | --- |
| `conversation.approval` | 会话进入待审批且出现新 `requestId` | `stageId`, `requestId`, `tool`, `title`, `detail`（仅授权 `conversation:detail` 时提供，否则 `null`）, `decisions`, `choices?`, `reason?`, `runModes?` | 发送审批卡片 / 通知，渲染「允许」「拒绝」「输入意见」等操作按钮 |
| `conversation.question` | Agent 发起问答卡（含异步提问） | `stageId`, `requestId`, `questions`, `async?` | 展示选择题或自由文本提问，等待用户选择/输入 |
| `conversation.requestResolved` | 已派发的 `requestId` 被桌面、手机或任意插件处理，或会话停止/删除 | `requestId`, `resolution` (`allowed` / `allowedForSession` / `denied` / `answered` / `cancelled`), `by` (`desktop` / `mobile` / `hook` / `system`) | **关键体验保障**：让外部卡片实时置灰或更新为「已在桌面端处理」，避免脏卡片和无效点击 |
| `conversation.turnFinished` | 符合 `conversationAlert` 的回合结束（`finished` / `finishedAsking`） | `stageId`, `turnId`, `excerpt`（脱敏后的最后一段回复，≤200 字）, `asking`, `durationMs` | 推送回合完成摘要，用户可直接回复补充意见开启下一轮 |
| `conversation.crashed` | Agent 进程非零退出（`conversationCrashed`） | `exitCode`, `signal?` | 推送异常中断告警 |

### 3. Plugin → Core：实时反馈动作（`type: "action"`）与状态上报

插件随时向 `stdout` 写入 `action` 请求，Core 校验权限与会话状态后回传 `actionResult`（带同 `id`）：

```json
{"type":"action","id":"a-1","action":"conversation.respond","params":{"conversationId":"c1","requestId":"r1","decision":"deny","message":"不要改这个目录，只改 tests 下面的文件"}}
{"type":"actionResult","id":"a-1","ok":true}
```

| 动作名 | 所需权限 | 参数要点 | 核心规则与错误码 |
| --- | --- | --- | --- |
| `conversation.respond` | `conversation:respond` | `conversationId`, `requestId`, `decision` (`allow` / `allowForSession` / `deny`), `choice?`, `mode?`, `message?`, `answers?` | 直接复用 `ChatHost.respond`；若策略禁止持久化授权，拒绝 `allowForSession`、带 `grants` 的 `choice` 与 `mode`；请求已过期返回 `chat-request-gone` |
| `conversation.send` | `conversation:send` | `conversationId`, `text`, `ref`（必填幂等键）, `queue?`（默认 `true`）, `steer?`（默认 `false`） | 直接复用 `ChatHost.send`；回合进行中且 `steer: true` 时若阶段支持插话则直接插话，否则回明确错误 `steer-unsupported`；空闲已回收会话的处理见下节 |
| `conversation.interrupt` | `conversation:interrupt` | `conversationId` | 直接复用 `ChatHost.interrupt`，仅结束本轮 |
| `conversation.get` | `conversation:read` | `conversationId` | 返回会话当前摘要、`turn` 状态及待处理 `requestId` 列表（已按权限脱敏），供插件重连后对账 |

插件还可发送 `{"type":"hookStatus","hook":"feishu-card","state":"connected"|"degraded"|"error","message":"..."}`，供桌面「设置 → 插件」实时展示连接状态。

### 4. 空闲会话的唤醒边界（严格对齐 Issue `#283`）

根据 `#283` 的结论，会话空闲 30 分钟后 Agent 进程会被回收（`sessionId === null`），且普通会话（`conversations.continue`）与任务会话（`tasks.resumeChat`）的唤醒规则不同，还涉及项目 setup 与权限确认。因此 `conversation.send` 在首期采用**显式、不隐藏状态机分支**的设计：

- **默认不隐式唤醒**：目标会话当前未运行（`sessionId === null`）时，直接返回明确错误码 `conversation-stopped`（附带 `isTask: boolean`），由插件告知用户「会话已休眠，请在桌面或手机端恢复」；
- **可选的受控唤醒（二期扩展）**：仅当插件额外声明 `conversation:resume` 权限且用户显式开启时，对**非任务普通会话**且**无需全放行/setup 确认**的场景允许显式传 `resume: true` 调幂等的 `conversations.continue`；任务会话与首次启动仍留在桌面/手机处理，与微信远程规则保持一致。

---

## SDK 开发体验（`@antumi/plugin-sdk`）

扩展现有 `runPlugin` 入口，插件开发者无需手写 NDJSON 解析与心跳细节：

```ts
import { runPlugin } from '@antumi/plugin-sdk'
import manifest from '../manifest.json' with { type: 'json' }

runPlugin({
  manifest,
  hooks: {
    'feishu-card': {
      async start(ctx) {
        const bot = await connectExternalBot(ctx.settings, ctx.signal)
        ctx.setStatus('connected')

        ctx.on('conversation.approval', async (ev) => {
          await bot.sendApprovalCard({
            conversationId: ev.conversation.id,
            title: ev.conversation.title,
            requestId: ev.requestId,
            summary: ev.title,
            decisions: ev.decisions,
            choices: ev.choices
          })
        })

        ctx.on('conversation.requestResolved', async (ev) => {
          await bot.markCardResolved(ev.requestId, ev.resolution, ev.by)
        })

        // 用户在外部平台点击「同意」「拒绝」或输入修改意见时实时回写：
        bot.onAction(async ({ conversationId, requestId, action, comment, msgId }) => {
          if (action === 'allow' || action === 'deny') {
            return ctx.respond(conversationId, requestId, { decision: action, message: comment })
          }
          if (action === 'reply' && comment) {
            return ctx.send(conversationId, comment, { ref: `feishu-${msgId}`, queue: true })
          }
        })
      }
    }
  }
})
```

---

## 典型用例与推送体系的配合（含移动端 Push Kit / APNs 对比）

1. **双向 IM 遥控插件（核心目标场景）**：
   - 飞书私聊互动卡片、Telegram Bot（Inline Keyboard + Reply）、Slack Interactive Messages、企业微信/钉钉卡片。
   - **最大优势**：插件通过平台官方长连接（WebSocket / Long Polling）出站连外部平台，**用户电脑无需公网 IP**，即可实现「秒级推送 + 点击同意/拒绝 + 回复文字输入意见 + 桌面处理后卡片自动更新」。
2. **自定义推送适配器插件**：
   - 任意第三方推送（Bark、PushPlus、Server酱、Gotify、自建 Webhook、企业通知网关），支持用户自定义文案模板与脱敏级别，替代功能受限的单一 `pushUrl`。
3. **移动端系统推送（华为 Push Kit / iOS APNs）的定位取舍**：
   - **场景对比**：移动端 App 的系统推送（如已内置的 `harmony-push.ts` 与未来可能的 iOS APNs）需要消费手机经 `mobile.setPush` 上报的设备令牌（`mobile_settings.subscriptions`）并随设备配对/撤销同步清理；
   - **内置 vs 插件化**：
     - 若仅做个人/自备凭据的 iOS APNs（与 `harmony-push.ts` 对称），直接内置在 `MobileService` 链路最短、与设备生命周期绑定最紧；
     - 若社区希望扩展更多自定义推送网关或自建中转推送（如面向多端/自定义 APNs/FCM Relay），则可通过会话钩子插件承载推送逻辑，不必把所有推送后端都堆进 `packages/core`。两者正交互补，不冲突。

---

## 不做的事（Non-Goals）

- **不替代 `channels`**：面向外部提问者的群聊机器人与 `lockdown` 会话继续留在 `ChannelService`。
- **不把钩子做成「同步拦截中间件」**：事件派发为异步观察，绝不让第三方插件在每次工具调用前同步卡死 Agent 执行流；需要用户裁决的节点只复用 Agent 既有的 `approval` / `question` 机制。
- **不开放高危主机能力**：不通过钩子协议开放终端执行、Git 写操作、本地文件系统读写、MCP/凭据修改或任意路径新建会话。
- **不向手机 RPC 暴露钩子管理**：插件安装、权限授权与钩子配置均留在桌面端。

---

## 分阶段实施计划与验收标准

### 阶段一：协议、Core 守护运行时与 SDK（纯后端可测闭环）
- **改动**：
  - `packages/protocol`：新增 `plugin-hook.ts`（事件、权限、动作与帧 Schema），扩展 `PluginManifest.contributes.hooks` 与 `CORE_FEATURES`（`plugin-conversation-hooks`）；
  - `packages/core`：新增 `plugin-hook-process.ts`（常驻子进程、退避重启、有界队列）、`plugin-hook-service.ts`（订阅 `conversations` 事件、复用脱敏/去重/追踪 `requestResolved`、校验权限并路由到 `ChatHost`），接入 `PluginService` 与 `main.ts`；
  - `packages/plugin-sdk`：扩展 `runPlugin` 支持 `hooks` 注册与 `ctx.on` / `ctx.respond` / `ctx.send` / `ctx.interrupt`。
- **验收**：进程级端到端集成测试（起真实 fixture 子进程）覆盖：审批/问答/完成/崩溃/`requestResolved` 派发、默认脱敏、实时 `allow`/`deny + message`/`answers`/`send(ref)` 写回、并发 `chat-request-gone`、越权调用拒绝、空闲会话返回 `conversation-stopped`、崩溃退避重启与无孤儿进程。

### 阶段二：桌面端管理界面与授权配置
- **改动**：
  - `packages/core`：新增 `plugins.hookSettings`、`plugins.setHookSettings`、`plugins.hookStatus` 等桌面 RPC（不进 `MOBILE_METHODS`）；
  - `packages/desktop`：在「设置 → 插件」中展示钩子权限声明、独立启用开关、保守审批开关（仅允许单次放行/拒绝）、基于 `SettingField` 的配置表单与实时连接状态。
- **验收**：桌面端可安装、配置、启停钩子插件并查看连接状态与熔断错误。

### 阶段三：独立参考插件模板
- **改动**：新增 `templates/hook-plugin`（或独立示例仓库），提供最小可运行的「Webhook 推送 + 回调审批/回复」参考实现，供社区照模板开发飞书卡片、Telegram Bot、Slack 等插件。
- **验收**：用 `ANTUMI_HOME=~/.antumi-demo pnpm dev` 安装参考插件，实测审批同意、拒绝附带修改意见、直接回复继续对话与桌面处理后卡片同步四条主路径。
