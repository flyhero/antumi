# Hermes Agent

Antumi 以 ACP（Agent Client Protocol）驱动 Hermes Agent：`hermes acp`，标准协议，无扩展。

## 运行要求

- Hermes Agent 0.23 以上（自带 `hermes acp` 子命令）。
- 默认沿用 Hermes 自己的配置（`hermes model` 配置的 provider）。
- 在 Antumi 里给会话、任务或例程选服务商时，这个会话会有一个私有的 Hermes 主目录：从用户的主目录复制 `config.yaml`、`.env`、`SOUL.md`、`AGENTS.md`、`auth.json` 和 `memories`（会话写入的记忆留在会话里），并链接 `skills`、`plugins`、`hooks`、`optional-mcps`，以及 Hermes 安装的运行时（`installs`、`bin`、`tools`、`node`、`bootstrap-cache`、插件更新检查）和模型目录缓存。Hermes 0.23 的 `acp` 只是网关的客户端，网关从自己主目录的配置和环境启动；私有主目录让它继承 Antumi 的服务商环境，同时不改动用户自己的配置。
  - 复制出的 `config.yaml` 会改写 `model.provider` 和 `model.default` 为 Antumi 选的服务商与默认模型，并去掉用户自己的 `model.base_url`、`model.api_key`、`model.api_mode`，避免它们盖过 Antumi 注入的 key 和地址；OpenAI Chat 兼容端点会写成 `api_mode: chat_completions`。`.env` 里 Antumi 注入的变量和聊天渠道配置也会去掉。
  - 支持 OpenCode Go / Zen（Hermes 按模型选择接口）、Anthropic Messages（x-api-key）和 OpenAI Chat 兼容端点。只有 OpenAI Responses 的端点、需要自定义请求头的网关，以及只接受 Bearer 认证的 Anthropic 端点暂不支持。
  - 目录权限为 0700，复制出的 `.env`、`auth.json` 为 0600；删除会话时私有主目录一并删除。每个会话的网关是独立进程，同时开多个 Hermes 会话时会有多个网关。
  - 私有主目录启动时设置 `HERMES_DISABLE_LAZY_INSTALLS=1`：否则 Hermes 会把它当成独立安装，在懒安装收尾时重写用户共享的 `hermes` 启动器，把它指向私有主目录。运行时目录已经从用户主目录链接，不需要懒安装。
- 不发送 `authenticate`：Hermes 以当前服务商命名认证方法，但 `session/new` 不要求先认证。用户没在 Antumi 里选服务商时，沿用 Hermes 自己配置的凭证。
- 会话绑定启动目录；恢复走标准 `session/load`（会重放历史）；分叉走标准 `session/fork`（整段）。

## 历史会话

Antumi 的「导入外部会话」会读取 Hermes 自己的 `state.db`（默认 `~/.hermes/state.db`，设置了 `HERMES_HOME` 时用该目录），列出它保存的 CLI、桌面和网关会话；隐藏、归档和子代理会话不列出。旧版 CLI 会话没有记录工作目录时导入到用户主目录；导入后默认接着 Hermes 自己的会话继续，未选 Antumi 服务商时使用 Hermes 自己的凭证。

## 权限与边界

Hermes 的 ACP 会话模式是它的编辑审批策略（configOptions 里的 `edit_approval_policy` 是同一设置的另一种写法，Antumi 不看它），经标准 `session/set_mode` 切换，映射到 Antumi：

| Antumi | Hermes | 含义 |
|---|---|---|
| ask | `default` | 编辑前、危险命令前询问 |
| acceptEdits | `accept_edits` | 工作区与临时目录编辑自动放行，敏感路径仍询问 |
| auto | `dont_ask` | 本会话文件编辑自动放行，敏感路径与危险命令仍询问 |

Hermes 没有规划模式和全部放行模式：危险命令与敏感路径的询问是它的安全底线，任何模式下都会发出（标准 `session/request_permission`，选项 `allow_once` / `allow_session` / `allow_always` / `deny`）。

它不能用作只读成员或只读委派：任何模式下，它不认为危险的命令都直接运行、不询问，Antumi 拦不住其中写文件的那些。

模型与推理档位（reasoning_effort）在会话 configOptions 里，Antumi 从会话状态读取。

## 参考与验证

- 测过的 CLI：Hermes Agent 0.23.2（macOS arm64）、0.23.5（Linux x64）和 0.23.6（DeepSeek）。协议为 ACP v1 标准握手：`initialize`（`loadSession: true`、`sessionCapabilities: {fork, list, resume}`）→ `session/new`。Hermes 的 `authMethods` 是以当前服务商命名的一项（如 `custom`、`deepseek`）和终端配置入口 `hermes-setup`，`session/new` 不要求先认证，所以 Antumi 不发 `authenticate`。
- fixture（`packages/core/src/agents/hermes/fixtures/`）用真实 `hermes acp` 进程经 `AcpDriver` 录制，见 `hermes-recordings.md`；本机路径与用户名已替换。
- 录制脚本为 `hermes-record.test.ts`，默认跳过，`RUN_HERMES_RECORD=1` 时真跑。
