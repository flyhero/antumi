# 手机端 SSH 连接设计

日期：2026-12-05
状态：已与用户确认，待实现
范围：Android 第一版
相关：[docs/MOBILE.md](../../MOBILE.md)、[docs/REMOTE.md](../../REMOTE.md)

## 1. 背景与目标

手机端现在通过「WebSocket + Noise 加密 + 设备配对」连接到电脑上的网关；网关是 core 的子进程，只在电脑/服务器上的 Antumi 后端运行时存在。远程访问目前依赖局域网、Tailscale、Antumi 中转或 WireGuard。

用户希望手机能像桌面端一样通过 SSH 直接连到服务器或个人电脑：SSH 在大多数服务器和个人电脑上都稳定可用，不依赖公网端口、第三方中转或 VPN，是最不折腾的远程访问方式。

目标：手机通过 SSH 连到已经运行 Antumi 后端的服务器/电脑，复用现有 Noise 配对与权限模型，不改 core、protocol 和网关。

## 2. 已确认的决策

1. **只连已运行的后端**：第一版要求服务器/电脑上的 Antumi 后端（core、daemon、gateway）已经在运行；手机不负责安装、启动或升级后端。手机拉起已安装的后端（方案 B）以后单独评估。
2. **Android 先做**：第一版只做 Android；鸿蒙原生版另开一期。
3. **一级跳板机**：支持 `ProxyJump` 的一层跳板，目标机与跳板机各自配置主机、端口、用户名和认证。多级跳板暂不做。
4. **认证**：公钥和密码都支持；支持导入 `ssh -i` 使用的已有私钥（OpenSSH/PEM，含口令），也支持在 App 内生成 Ed25519 密钥；主机和跳板机都可自定义端口。
5. **先配对，再加 SSH**：第一次配对仍走现有流程（局域网/Tailscale/粘贴配对链接，电脑上确认 6 位码）；配对完成后给这台电脑添加 SSH 配置。第一版不支持经 SSH 首次配对。
6. **自动竞速 + 可强制 SSH**：默认同时尝试直连地址和 SSH 隧道，谁先通谁赢；每台电脑可切换为「始终经 SSH」。

## 3. 非目标

- 不在手机上安装、启动、升级 Linux 后端；不下载或携带后端归档。
- 不通过 SSH 首次配对；不做无桌面端的命令行配对。
- 不支持多级跳板机、ssh-agent、`~/.ssh/config` 导入、SFTP、远程 shell/终端、X11 或 agent forwarding。
- 不改 core、protocol wire、网关和桌面端；手机仍受 `MOBILE_METHODS` 与设备权限约束。
- 不改局域网/Tailscale/Antumi 中转/WireGuard 的现有路径。
- 不做 iOS；鸿蒙原生版不在本期。

## 4. 总体架构

```text
手机 App
  └─ 原生 SSH 会话（antumi-ssh 模块，Kotlin + JSch，Bouncy Castle 提供 Ed25519）
       ├─ 可选一级跳板机：SSH 到跳板，再 direct-tcpip 到目标 22
       ├─ 目标机 SSH 认证：公钥或密码
       └─ 本地端口转发 127.0.0.1:<随机端口>
            └─ 服务器/电脑回环 127.0.0.1:<网关端口，默认 7820>
                 └─ 现有 WebSocket + Noise 连接（MobileConnect，完全不变）
```

- SSH 是 Noise 之下的传输层，不是新的信任层。手机仍然要过电脑公钥固定、设备配对、只读/可操作权限和撤销。
- 手机不读取 `core.json`，不持有 core token；SSH 用户名通常是运行 Antumi 的同一个系统用户。
- 网关监听所有网卡（`::`/`0.0.0.0`），经 SSH 转发进来的连接来源是 `127.0.0.1`，能通过现有私有地址过滤。

## 5. 连接与重连

### 5.1 每台电脑的配置

每台已配对电脑保存一份 SSH 配置（可选）：

```ts
type SshEndpoint = {
  host: string
  port: number // 默认 22
  username: string
  // password 只在「不保存」时由 JS 一次性传入；保存的密码由原生模块持有，JS 不保留值。
  // 保存的密码由原生模块持有；这里只记录是否保存。
  auth: { kind: 'key'; keyId: string } | { kind: 'password'; save: boolean }
}

type SshConfig = {
  enabled: boolean
  mode: 'auto' | 'ssh' // 自动竞速 / 始终 SSH
  endpoint: SshEndpoint
  jump?: SshEndpoint
  gatewayPort: number // 默认取配对链接里的端口
}
```

- 不配置 SSH 时行为完全不变。
- `gatewayPort` 必须和服务器上「设置 → 手机 → 端口」一致；配对链接里的端口作为默认值，用户可改。
- 密码是否保存由用户选择；保存的密码由原生模块加密存储，JS 只保留 `auth.kind` 和 `keyId`。

### 5.2 自动竞速

- 直连地址按现有 `MobileConnect.firstOpen` 立即开始，300ms 错峰。
- SSH 隧道并行启动；本地转发就绪后，把 `ws://127.0.0.1:<localPort>` 作为一个迟到地址加入同一个竞速。
- 谁先打开 WebSocket 用谁：
  - 直连赢了：立即关闭 SSH 隧道，后续仍用直连地址。
  - 隧道赢了：关闭其余地址的尝试。
- 为支持迟到地址，`MobileConnectOptions` 增加可选的 `lateUrls?: Promise<readonly string[]>`；`firstOpen` 在直连地址之外，等这个 Promise 完成再加入竞速；所有地址都失败时返回失败。没有 `lateUrls` 时行为不变。
- 连接结果里的 `url` 用于判断赢家是否为隧道；会话层据此关闭不再需要的隧道。

### 5.3 始终经 SSH

- 先建立隧道并等待本地转发就绪，再调用 `connect`，`urls` 只包含 `ws://127.0.0.1:<localPort>`。
- 不尝试直连地址；SSH 失败直接显示 SSH 层错误。

### 5.4 重连

- Noise 链路断开：沿用现有 1/2/5/10/30 秒退避。SSH 隧道还在时直接重连本地地址；隧道不在了先重开隧道。
- SSH 会话断开：原生模块发出 `closed`/`error` 事件；会话层把它当作链路丢失，按同一退避重开隧道再连 Noise。
- 切换电脑、手动断开、取消配对时关闭对应隧道；关闭「后台连接」只停止后台保活，当前前台连接和隧道保留到 App 退出前台或用户断开。
- 网络变化（Wi‑Fi ↔ 蜂窝）沿用现有网络监听触发重连；SSH 会话按需重建。
- 不新增第二套重连状态机；退避和状态仍由现有会话层拥有。

## 6. Android 原生模块 `antumi-ssh`

新增 Expo 本地模块 `packages/mobile/modules/antumi-ssh`（Kotlin），与现有 `antumi-android` 分开，职责单一。

### 6.1 依赖与实现

- JSch（`com.github.mwiede:jsch`，BSD-3-Clause）：客户端会话、公钥/密码认证、本地端口转发。用 JSch 而不是 Apache MINA SSHD，是因为 MINA 的默认传输依赖 NIO2（Android API 26+），而本 App 的最低版本更低；JSch 只用普通 Socket，已在 Android 上广泛使用。
- Bouncy Castle：Ed25519 密钥生成和签名（JSch 在 Java 15 以下自动使用 BC 实现）。JSch 负责解析 OpenSSH/PEM 私钥，包括带口令的导入。
- SLF4J 绑定到 no-op，避免把日志打到 Android logcat；所有错误转成结构化错误码。
- R8/ProGuard 保留 JSch、Bouncy Castle 和模块入口需要的类；APK 体积增量在发布前测量。

### 6.2 跳板机

1. 建立到跳板机的 SSH 会话并认证。
2. 在跳板会话上打开 `direct-tcpip` 通道到目标机 `host:22`。
3. 在跳板会话上开一个本地端口转发到目标机 `host:22`，再连到 `127.0.0.1:<跳板本地端口>` 建立目标机会话。
4. 目标机会话上再开本地端口转发到 `127.0.0.1:<gatewayPort>`。
5. 跳板机和目标机各自校验主机密钥；任一段认证失败都按对应层报错。

### 6.3 模块 API

```ts
type SshHostKey = { host: string; port: number; algorithm: string; fingerprint: string }

openTunnel(config: {
  endpoint: SshEndpoint
  jump?: SshEndpoint
  remoteHost: string // '127.0.0.1'
  remotePort: number // 网关端口
}): Promise<{ id: string; localPort: number }>
closeTunnel(id: string): Promise<void>
trustHostKey(host: string, port: number, fingerprint: string): Promise<void>
// 保存的密码由原生模块加密持有，JS 只传一次明文；forget 由删除配置或关闭保存时调用。
savePassword(host: string, port: number, username: string, password: string): Promise<void>
forgetPassword(host: string, port: number, username: string): Promise<void>
forgetHostKey(host: string, port: number): Promise<void>
probeGateway(localPort: number): Promise<boolean>

generateKey(kind?: 'ed25519'): Promise<{ id: string; publicKey: string; fingerprint: string }>
importKey(content: string, passphrase?: string): Promise<{ id: string; publicKey: string; fingerprint: string; algorithm: string }>
listKeys(): Promise<{ id: string; algorithm: string; fingerprint: string; publicKey: string }[]>
deleteKey(id: string): Promise<void>

// 事件：tunnelState({ id, state: 'open' | 'closed' })
type SshError = {
  layer: 'connect' | 'auth' | 'host-key' | 'forwarding' | 'gateway' | 'internal'
  code: string
  message: string
  hostKey?: SshHostKey // host-key 层：未知或变化的指纹
}
```

- `openTunnel` 自己读取原生 known_hosts：主机密钥未知或以 `layer: 'host-key'` 失败并带上指纹；UI 让用户确认后调用 `trustHostKey` 写入，再重试 `openTunnel`。主机密钥变化时同样返回新旧指纹，必须用户明确确认后才替换。跳板机和目标机各一项，键是 `host:port`，值是 `SHA256:<base64>`。
- `probeGateway` 只做一次到 `127.0.0.1:<localPort>` 的 TCP 连接，用于「测试连接」区分「SSH/转发成功」和「网关没在监听」。
- 本地监听只绑定 `127.0.0.1`，端口由系统分配；支持多条本地连接（手机重连时不需重开隧道）。
- 连接、认证、转发各有超时；启用心跳（server alive）检测断线；不自动重连。
- 只暴露端口转发，不提供 shell/exec/SFTP 接口。

### 6.4 密钥与秘密存储

- 生成的 Ed25519 私钥和导入的私钥都由原生模块保存；JS 只拿 `id`、公钥和指纹，私钥永不回到 JS。
- 私有文件放在 App 私有目录；用 Android Keystore 里的 AES-GCM 密钥加密（一个模块级密钥，Keystore 保护）。
- 保存的密码同样加密存储；用户不勾选保存时只在本次连接的内存里。
- SSH 私钥、密码和 known_hosts 放在 `noBackupFilesDir`，系统备份不会带走。
- 已知主机指纹存 App 私有的 `known_hosts`，每行一台主机，记录 `host`、`port`、算法、SHA256 指纹和是否已信任。

## 7. 配置与界面

### 7.1 电脑的 SSH 设置

每台已配对电脑增加「SSH 连接」配置页/分组：

- 开关「通过 SSH 连接」；连接方式：自动 / 始终经 SSH。
- 目标机：主机、端口（默认 22）、用户名。
- 认证：选择密钥 / 密码；密钥列表来自 `listKeys`，可跳到密钥管理；密码可保存或不保存。
- 跳板机（可选）：主机、端口、用户名、独立认证（密钥或密码）。
- 网关端口：默认配对链接里的端口，可改。
- 「测试连接」：依次做 SSH 连接、认证、主机密钥确认、本地转发、网关端口探测；逐层显示成功/失败，不需要配对。
- 删除 SSH 配置不影响配对和现有直连路径。

### 7.2 密钥管理

- 生成 Ed25519 密钥：显示并复制公钥（OpenSSH 格式），提示把它加入服务器 `~/.ssh/authorized_keys`。
- 导入私钥：系统文件选择器（`expo-document-picker`）选择 `ssh -i` 的文件，输入口令（如有）；解析后显示算法、指纹、公钥；私钥由原生模块加密保存。
- 密钥列表：类型、指纹、用途；删除前提示哪些电脑在使用。
- 建议文案：给手机用专用密钥，并限制为只允许端口转发：
  `restrict,port-forwarding,permitopen="127.0.0.1:<gatewayPort>" ssh-ed25519 AAAA… antumi-phone`

### 7.3 配对与连接流程

1. 现有配对流程不变：扫码或粘贴配对链接，电脑上确认 6 位码。
2. 配对成功后，电脑条目里出现「SSH 连接」入口；配对链接的端口作为网关端口默认值。
3. 配置 SSH 后，按每台电脑的「自动 / 始终 SSH」连接。
4. 欢迎消息里的局域网/Tailscale/中转地址照旧更新；SSH 配置是本地数据，不会被覆盖。
5. 首次连接或主机密钥变化时弹指纹确认；跳板机和目标机分别确认。

### 7.4 错误提示

按层显示，并给对应动作：

| 层 | 提示方向 |
|---|---|
| connect | 检查主机、端口、跳板机、网络 |
| auth | 检查用户名、密钥/密码；跳板机和目标机分别提示 |
| host-key | 显示算法和 SHA256，旧/新指纹并排，要求用户确认或取消 |
| forwarding | 服务器可能禁止 TCP 转发（`AllowTcpForwarding`） |
| gateway | SSH 已通，但网关端口没监听：启动后端或在电脑上打开「允许手机连接」 |
| internal | 原生模块错误，附错误码，不显示秘密 |

### 7.5 文案与多电脑

- 所有新文案进 `packages/mobile/src/i18n.ts`，中英文。
- 多台电脑各自保存 SSH 配置；切换时关闭上一条隧道；强制 SSH 是每台电脑的开关。

## 8. 安全模型

- **SSH 不替代 Noise**：配对、电脑公钥固定、设备权限、方法和通知白名单、撤销全部保留。
- **最小权限密钥**：建议专用密钥 + `restrict,port-forwarding,permitopen="127.0.0.1:<gatewayPort>"`；不能开 shell、不能读文件。设置页提供可复制写法。
- **主机密钥**：TOFU；首次显示指纹；变化时阻断并要求明确确认；跳板机和目标机都固定。
- **秘密**：私钥/密码 Keystore 加密、App 私有、排除备份、不进日志、不经过 JS 持久层。
- **认证失败**：退避，不无限重试密码；密码只在 SSH 通道内发送。
- **后台**：沿用现有前台服务，不新增权限；锁屏/指纹解锁仍保护界面。
- **跳板机**：两段主机密钥都固定，认证独立；不启用 agent forwarding。
- **威胁模型**：手机被攻破时最多能用受限制的 SSH 密钥转发到网关端口；仍要过 Noise 设备密钥；撤销手机设备后连接立即失效。SSH 密钥被盗可在 `authorized_keys` 撤销。

## 9. 测试与验证

### 9.1 JS 单元测试

- SSH 配置校验：host/port/username/auth/jump/gatewayPort，默认端口，缺失字段。
- 配对链接端口成为网关端口默认值；欢迎消息地址不覆盖 SSH 配置。
- `MobileConnect` 的 `lateUrls`：直连先赢、隧道后赢、全部失败、取消时清理。
- 自动/始终 SSH 模式的状态机（mock 原生模块）：隧道启动、直连赢后关闭隧道、SSH 断开重开、切换电脑关闭。
- 错误映射与 i18n 文案。
- 密钥管理页的纯逻辑：公钥复制、删除保护、导入校验错误。

### 9.2 原生测试

- 私钥解析：OpenSSH Ed25519/RSA/ECDSA，PEM，带/不带口令；错误口令/损坏文件。
- Keystore 加密与读取；备份排除。
- 指纹计算（SHA256，OpenSSH 格式）。
- 主机密钥 TOFU 与变化。
- 本地转发开关、多连接、端口分配。
- JVM 测试用 Apache MINA SSHD 起目标/跳板**服务器**（仅测试依赖），验证直连与一级跳板、端口转发、错误码；生产客户端仍是 JSch。
- Android instrumentation（如环境允许）：模块初始化、密钥生成/导入、隧道生命周期。

### 9.3 真机与真服务器

- 直连：密钥、密码、自定义端口。
- 跳板机：`kdy → antumi-login01`，两段独立认证。
- 配对后加 SSH；关 Wi‑Fi 用蜂窝；自动竞速（在家直连赢，在外 SSH 赢）；「始终经 SSH」。
- 后台连接、网络切换、锁屏、重连。
- 错误矩阵：错密钥/密码、主机密钥未知/变化、禁止转发、网关没开、后端没跑、网关端口错、跳板机不可达。
- 多台电脑各自配置。
- APK 体积、启动/握手耗时、后台耗电。

### 9.4 回归

- 局域网/Tailscale/Antumi 中转/WireGuard 路径不变。
- 配对、确认码、权限、撤销不变。
- `pnpm typecheck`、`pnpm test`、Android APK 构建。
- Harmony 端不引入依赖或行为变化。

## 10. 发布与兼容

- 只发 Android APK；版本按 `mobile-vX.Y.Z` 走现有发布流程。
- 新增依赖 `expo-document-picker` 和本地原生模块，需要 `expo prebuild` 重新生成原生工程并重建 APK；不能用 Expo Go。
- 不改 `PROTOCOL_VERSION`、`DAEMON_PROTOCOL_VERSION` 或 `MOBILE_PROTOCOL_VERSION`；旧版手机/桌面不受影响。
- `docs/MOBILE.md` 增加「SSH 连接」一节；`CHANGELOG.md` 增加一条用户可见的改进。
- 安装包体积增量在发布前记录；如果超过可接受范围，再评估裁剪 Bouncy Castle 或换更小的 SSH 库。

## 11. 风险与开放问题

- JSch 在 Android 上的兼容性已在选型时核对（不用 NIO2）；仍需真机验证密钥导入、跳板机和 APK 体积。跳板机用两级本地转发实现，是主要实现风险。
- 服务器可能禁止 TCP 转发（`AllowTcpForwarding no`）；第一版报明确错误，不做 SSH exec 兜底。
- 老服务器可能只支持 `ssh-rsa`；客户端按服务器支持的主机密钥/公钥算法协商，必要时放宽但记录风险。
- 网关端口改动后手机不会自动发现；第一版要求用户同步修改「网关端口」，或重新配对。
- 后端没运行或没开手机访问时，SSH 层成功但网关层失败；第一版不自动拉起后端（方案 B）。
- 配对仍需电脑参与一次；这是第一版的明确限制。
