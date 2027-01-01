# 联通元景数字员工（UniWork）

Antumi 通过 UniWork 自带的 Hermes 运行时接入「联通元景数字员工」：UniWork 在它的安装目录里带了一份 Hermes Agent（`<安装目录>\resources\agent-payload\bin\hermes.exe`，旁边还有 `hermes-acp.exe`、`hermes-agent.exe`），说的就是 `hermes acp`，所以 Antumi 复用通用 ACP driver 和 Hermes 的 dialect，只把启动路径、显示名和检测换掉。

## 运行要求

- 本机安装了 UniWork（联通元景数字员工，Windows）。Antumi 从 `%APPDATA%\uniwork\bin\skills-cli.ps1` 里的 `$cliElectron` 找到 UniWork 的安装目录，再找它自带的运行时；找不到时卡片显示「未安装」。
- 不用 PATH 上的 `hermes`：UniWork 写在 `%APPDATA%\uniwork\bin\hermes.cmd` 的那个是它的桌面技能 CLI（PowerShell 启动 Electron 应用），不是 Hermes 运行时。
- 模型服务商和模型在 UniWork（或它的 Hermes 运行时，`hermes model`）里配置。Antumi 不提供模型服务商路由。

## 权限与边界

和 Hermes Agent 相同：三种原生模式（默认 / 自动接受编辑 / 不询问），没有规划模式、没有全部放行；危险命令始终会询问。会话绑定启动目录，支持原生 fork（`session/fork`）。支持用户选择的 MCP 服务器（经 ACP `session/new` 传入），不加载 Antumi 的技能库，不支持多账号和外部历史导入。模型目录通过一次 ACP 探测获得（`catalog`），没有模型时为空。

## 参考与验证

- `packages/core/src/agents/uniwork/uniwork-cli.ts` 里是安装目录的发现和版本探测（要求 Hermes 运行时 ≥0.23，本机的 1.1.5 满足）。
- `packages/core/src/agents/uniwork/uniwork-cli.test.ts` 覆盖安装目录解析、运行时查找和别的平台返回 missing。
- 本机（Windows 11）实测：`hermes.exe --version` → `Hermes Agent v1.1.5 · commit-build · 64a78a98b8b5`，`hermes.exe acp --help` 正常，`detect` 返回 `ok / 1.1.5`。
