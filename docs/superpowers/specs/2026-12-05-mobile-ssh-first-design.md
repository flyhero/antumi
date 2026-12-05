# 手机 SSH 优先连接设计

日期：2026-12-05
状态：用户已确认，按「不等 issue 认领」直接实施
范围：Android；服务器已有 Antumi 后端，或由电脑端完成首次安装

## 目标

把「先配对、再给已配对电脑配 SSH」改成「先加 SSH，再经这条隧道配对」，并让手机在服务器重启后能经 SSH 拉起已安装的后端。手机仍然是受权限约束的手机设备：保留 Noise 配对、只读/可操作、按设备撤销、推送。

## 非目标

- 手机从零上传后端、安装 Node（#201 原文的更大范围）暂不做；服务器完全干净时仍需电脑端首次安装。
- 不把 core token 交给手机；手机不走桌面端的完整 RPC 客户端模式。
- 不做多级跳板。

## 架构

```text
手机 App
  └─ SSH 隧道（antumi-ssh，JSch）
       ├─ 本地端口转发 → 服务器 127.0.0.1:<网关端口>（现有 Noise 链路）
       └─ exec 固定命令 → ~/.antumi/bin/antumi-phone（服务器助手）
            ├─ status：后端是否在跑
            ├─ start：复用已有 core，没有才拉起最新已安装后端
            └─ pair：确保后端/手机访问；mobile.beginPairing 打印配对 URI；
                      另起一个脱离 SSH 的 pair-confirm 进程，等手机连上后自动 confirmPairing
```

- 助手由电脑端在首次安装/每次连接后端时写入，路径固定，不绑定后端版本。
- 配对 URI 仍由 core 的 `mobile.beginPairing` 生成；手机拿到后覆盖成隧道本地地址，走现有 `connectMobile`。
- `pair-confirm` 是助手内部子命令，手机端只允许 status / start / pair。

## 服务器助手

- 文件：`~/.antumi/bin/antumi-phone`（shell）+ `~/.antumi/bin/antumi-phone.mjs`（Node 24），0700。
- 数据目录：`ANTUMI_HOME` 或 `~/.antumi`；后端目录 `backend/<version>-<sha12>/.ready`。
- `start`：
  1. 用最新的 `backend-control.mjs endpoint` 查；有 endpoint 直接返回。
  2. 没有才 `prepare <version>`，用 `setsid nohup` 启动 daemon/core，日志写 `logs/`。
  3. 轮询 endpoint 最多 60 秒；不安装、不 tidy、不启动第二个 core。
- `pair`：
  1. `start`；`mobile.status` 未启用则 `mobile.setEnabled`；等 `state === 'running'`。
  2. `mobile.beginPairing`，stdout 打印 `{"event":"pairing","id":...,"uri":...}`。
  3. 以 `setsid nohup` 启动 `pair-confirm`（90 秒超时），打印 `{"event":"armed"}` 后退出。
- `pair-confirm`：轮询 `mobile.status` 等 `pairing.request`，调用 `mobile.confirmPairing({pairingId, access})`；超时 `cancelPairing`。
- 错误统一输出 `{"event":"error","code":...,"message":...}`。

## 手机端

- 电脑列表新增「通过 SSH 添加电脑」。
- 表单：SSH 主机/端口/用户、密钥或密码、可选一级跳板、网关端口（默认 7820）、权限（默认可操作）。
- 连接流程：开隧道 → exec `antumi-phone pair --access …` → 解析 URI → 同一隧道 `connectMobile(mode: 'pair')` → 保存 Computer + SSH 配置 → 进入会话。
- 后续连接：现有隧道 + 网关链路；连不上时 exec `start` 后重试一次，显示「正在启动服务器上的 Antumi…」。
- 原「已配对电脑 → SSH 设置」保留。

## 安全

- SSH 主机密钥仍由手机首次确认；助手路径/子命令固定，手机端不能借它执行任意 shell。
- core token 不离开服务器；手机仍是 mobile device，权限/撤销/推送不变。
- 建议 `authorized_keys` 用 `command="~/.antumi/bin/antumi-phone"` + `port-forwarding` + `permitopen="127.0.0.1:<网关端口>"`。
- 服务器助手由电脑端写入；旧服务器需要新版桌面端连一次，或手动安装。

## 版本与兼容

- 助手每次扫描最新已安装后端；配对记录在 `~/.antumi/antumi.db`，SSH 配置/密钥在手机本地。
- 后端更新时手机可能短暂断线再重连，配对不会丢；助手随桌面端更新刷新。
- 新助手对旧后端只使用 `backend-control endpoint/prepare` 和 `mobile.*` 这些稳定 RPC。

## 测试

- 桌面端：助手文件写入/权限、内容不变不重写；helper 的 Node/后端发现、`start` 不重复启动、`pair` 输出 URI、`pair-confirm` 确认/超时。
- 手机原生：exec 通道（JVM + MINA 服务器）执行一个打印 JSON 的假助手，校验 stdout/退出码/超时。
- 手机 JS：SSH 优先配对流程（假 helper/隧道）、URI 解析、失败清理、自动 start 重试。
- 端到端：测试 APK + 真实服务器；服务器需先装新版桌面端或手动装助手。
