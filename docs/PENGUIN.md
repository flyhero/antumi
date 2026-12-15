# PenguinHarness

Antumi 通过 PenguinHarness 的本机 Agent API（AMSP）接入它里面的 Agent：Antumi 带一个桥（`packages/core/src/penguin-bridge.ts`，打包为 `penguin-bridge.mjs`），一侧对 Antumi 说 ACP，一侧调本机 PenguinHarness 服务的 HTTP 接口和 SSE 流，所以通用 ACP driver 照常运行它。支持的：聊天、继续同一会话（同一进程内）、命令审批（`always-ask` 模式）、停止。

## 运行要求

- 本机装有并运行着 PenguinHarness（官网 <https://penguin.ooo>），`penguin` 命令在 PATH 上。
- 目标 Agent 的 **API** 标签页已打开「Enable API access」；审批模式按它的设置来：`always-ask` 时每个工具调用都会等 Antumi 询问，`read-only` 只自动放行只读工具，`allow-all` 全部放行，`deny-all` 全部拒绝。
- API key 来自环境变量 `PENGUIN_AGENT_KEY`（Agent → API 标签页 → Keys → New key，只显示一次）。Agent 打开了「Allow keyless access」时可不设。
- 可选：`PENGUIN_AGENT_API_ID` 指定用哪个 Agent（`<projectId>/<agentId>` 或只有 `<agentId>`；不设时取第一个已开启 API 访问的 Agent）；`PENGUIN_AGENT_API_URL` 覆盖 Base URL（默认取该 Agent 的 API 状态里的 `baseUrl`；本机地址必须用 `localhost`，`127.0.0.1` 会被 401 拒绝）。
- 这个配置由 Antumi 的 core 进程继承，所以在设置环境变量后重启 Antumi 生效。

## 权限与边界

| Antumi / PenguinHarness 名称 | 行为 |
| --- | --- |
| 默认（`ask`） | 按该 Agent 的 API 标签页上的审批模式运行 |

Antumi 只提供一种权限模式：PenguinHarness 的审批模式是 Agent API 的配置，不能按会话切换。`always-ask` 下挂起的工具调用通过 AMSP 的 approvals 资源长轮询，antumi 用标准的 ACP 权限请求问用户（允许一次 / 总是允许 / 拒绝），答案写回同一个资源。其他会话设置（模型、思考级别、工作目录）也是该 Agent 的 API 配置，Antumi 不提供模型目录，也不为它做模型服务商路由。

- 不加载 Antumi 的技能库和 MCP 服务器，也不支持多账号、外部历史导入、额度查询；Agent 自己的 `AGENTS.md`、Skills、MCP 和模型照常生效。
- 停止后进程退出，AMSP 会话 id 只在该进程内记得，所以继续会话通过 Antumi 的交接（`nativeResume: false`）进行，而不是原会话。
- 审批模式为 `read-only` 或 `deny-all` 时，工具调用由 PenguinHarness 自己决定，不经过 Antumi。
- 助手消息里的思维链（`partial_thinking`）作为思考块显示；Token 用量取自 `token_usage` 记录和 `session_meta` 的上下文窗口。

## 参考与验证

- [PenguinHarness Agent API](https://penguin.ooo/docs/agent-api)
- [AMSP 协议](https://penguin.ooo/docs/amsp)
- 本机安装里的协议文档：`dist/docs-bundle/guides/amsp.md`、`amsp-records.md`

`packages/core/src/agents/penguin/penguin-bridge.test.ts` 用一个模拟的 AMSP 端点覆盖：一轮对话（session_meta、思维链、文本、工具调用与输出、用量）、继续会话（`session_id`）、审批（长轮询 → ACP 权限请求 → 写回 decision），以及 HTTP 错误的提示。没有用真实 PenguinHarness 账号或网络。
