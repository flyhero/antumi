# 外部额度读取程序

自定义模型服务商可以可选地配置一个本机程序，由它读取该服务商的套餐窗口、重置时间或余额。Antumi 只读取这个程序按统一 JSON 输出到标准输出的结果，并复用现有的额度读取、状态栏和「设置 → 用量额度」显示；不需要修改 Antumi 源码，也没有内置任何服务商的专用实现。

这个功能默认关闭，只对**自定义**服务商生效，每个服务商实例单独配置。预设套餐和 New API 额度监控原有的行为不变。

## 配置和使用

1. 在 [**设置 → 服务商**](antumi:settings/model-providers) 添加或编辑一个**自定义**服务商。
2. 展开 **外部额度读取**，勾选 **读取外部额度**，填写：
   - **程序路径或名称**：要直接执行的本机程序，例如 `/usr/local/bin/my-quota-reader`。可以是 PATH 中的名称。
   - **参数**：每行一个参数，按原样放进 argv 传给程序，不做引号解析、变量展开或 shell 拼接。空行会忽略。
3. 点击 **保存并测试** 保存。保存本身不会运行程序。
4. 重新打开该服务商的编辑表单，确认程序路径和参数后点击 **授权并允许运行**。授权只绑定这台电脑上当前保存的启用程序及其精确参数；之后 Antumi 会立即读取一次，并按原有周期（15 分钟）定时读取。
5. 也可以在状态栏的服务商额度卡片里点 **立即刷新**，或在 [**设置 → 用量额度**](antumi:settings/usage) 点 **立即刷新**。手动刷新沿用现有额度刷新的节流规则（约 30 秒内不重复执行）。

读取**不需要**服务商的 API Key，没有填写模型 Key 的自定义服务商也可以读取。

### 显示与失败

读到套餐窗口时，状态栏和额度卡片显示各窗口的已用百分比、重置时间；读到钱包时显示余额，原样保留程序给出的币种和文字。没有窗口或没有余额时按现有规则显示「没有过期时间」「服务未提供余额」等。

读取失败时：

- 保留上一次成功的数据，标记为已过时，并保留上一次成功的读取时间（弹层和设置页会显示「数据停留在…」「已有读数可能已过时」）。
- 如果从未成功读到过数据，则显示读取失败。
- 不显示程序的 stderr、stdout 原文或退出细节，只显示通用失败提示。失败原因会写入核心日志（同样不包含程序输出）。

## 本机授权和安全边界

- **只有在这台电脑上的明确操作才能授权。** 保存表单、配置迁移导入、CC Switch 导入、手机或远程控制端、插件和频道工具都不能授予或保留执行授权。配置迁移会把程序配置带到另一台电脑，但不会带上本机授权，导入后需要在那台电脑上重新确认。
- **授权绑定实际执行配置。** 绑定的是当前保存的、已启用的程序路径和完整参数列表；只要程序、参数或启用状态有任何变化，或在另一台电脑/本次导入后，旧授权都会失效，需要重新授权。停用、切换预设、删除服务商或撤销授权都会移除已读到的额度和授权。
- **禁用、修改配置、删除和切换时的在途结果会被丢弃。** 已经启动但尚未返回的旧读取结果不会写回，也不会重新出现旧额度。
- **不经过 shell。** 程序用 `spawn(program, argv, { shell: false })` 直接启动，参数只作为 argv 传入。
- **不传递模型 Key。** 不把服务商的 API Key 放进参数或环境，也不读取 Antumi 的凭据文件。
- **最小环境。** 子进程只拿到运行程序所需的最小环境变量：`PATH`、`HOME`/`USER`、语言区域、临时目录、Windows 启动变量、代理和 CA 相关变量（与 Antumi 启动隔离进程时的最小环境相同）。核心进程的其他环境变量（包括 `ANTUMI_*` 和模型相关变量）不会传入。程序的工作目录是用户主目录。
- **时间和输出限制。** 单次运行最多 10 秒；stdout 与 stderr 合计超过 256 KB 会被终止。超时或超限时，POSIX 上会终止整个进程组，避免后台子进程继续占用输出管道。stderr 不会被保存或回显。
- **本机用户自己的程序。** Antumi 不下载、不安装、不替这个程序配置凭据；程序所需的登录或数据由用户自己在本机准备。不要在程序参数里放密钥，因为参数会保存在 Antumi 的服务商配置文件中，并可能随配置迁移文件导出。

## 统一 JSON 约定

程序正常退出（退出码 0）时，向标准输出写一个 UTF-8 JSON 对象；标准错误会被丢弃。JSON 必须包含 `windows` 或 `wallet` 至少一项。

```json
{
  "plan": "My Plan",
  "windows": [
    {
      "kind": "session",
      "model": null,
      "usedPercent": 35,
      "windowMinutes": 300,
      "resetsAt": 1800000000000
    },
    {
      "kind": "weekly",
      "model": null,
      "usedPercent": 60,
      "windowMinutes": 10080,
      "resetsAt": null
    }
  ],
  "wallet": {
    "balance": "12.50 USD",
    "hasCredits": true,
    "unlimited": false,
    "toppedUp": "10.00 USD",
    "granted": "2.50 USD"
  }
}
```

### 字段与单位

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `plan` | 否 | 套餐名称，字符串或 `null`，最长 120 个字符（会去掉首尾空白；空字符串按 `null`）。 |
| `windows` | 有 `wallet` 时可省略 | 最多 20 个套餐窗口。没有 `wallet` 时至少一个窗口。 |
| `windows[].kind` | 是 | `session`、`weekly`、`monthly` 或 `daily`，对应界面上的 5 小时、本周、本月、今日。 |
| `windows[].model` | 否 | 仅某个模型适用的窗口填模型名；所有模型共用填 `null` 或省略（默认 `null`）。 |
| `windows[].usedPercent` | 是 | **已用**百分比，0 到 100 的有限数字（不是剩余百分比；界面可选显示为剩余）。 |
| `windows[].windowMinutes` | 是 | 窗口时长，**分钟**，正整数。常用值：`session` 300、`weekly` 10080、`monthly` 43200、`daily` 1440。 |
| `windows[].resetsAt` | 否 | 下次重置时间，**Unix 毫秒**时间戳整数（不是秒），或 `null`/省略表示未知。 |
| `wallet` | 否 | 钱包/余额信息；没有时省略或填 `null`。 |
| `wallet.balance` | 是（有 `wallet` 时） | 余额的展示文本，最长 200 字符；`null` 表示服务没有给出余额，不等于 0。 |
| `wallet.hasCredits` | 是（有 `wallet` 时） | 是否还有可用额度。 |
| `wallet.unlimited` | 是（有 `wallet` 时） | 是否无限额度；为 `true` 时界面显示「无限」。 |
| `wallet.toppedUp` / `wallet.granted` | 否 | 充值余额 / 赠金余额的展示文本，最长 200 字符。 |

约束：

- 同一个 `kind` 和 `model` 组合最多出现一次；重复会被拒绝。
- 数字不能是 `NaN` 或 `Infinity`；`usedPercent` 超出 0–100、`windowMinutes` 不是正整数、`resetsAt` 不是非负整数或不是毫秒语义都会导致整次读取失败。
- 只读取上表字段，其他字段会被忽略。输出不是合法 JSON 或不符合上表时，本次读取按失败处理，不保留不完整的数据。
- 单位固定为：百分比 0–100、时长分钟、时间戳 Unix 毫秒。时间戳不要填秒；`resetsAt` 为过去时间时会按现有逻辑显示「即将重置」。

## 接入自己的来源（不需要改 Antumi 源码）

任何能按上面格式打印 JSON 的可执行程序都可以直接填进 **程序路径或名称** 和 **参数**。下面两种都是仓库回归测试里用真实进程覆盖的方式：

### 1. 合成 CLI 程序

例如一个可执行脚本 `/usr/local/bin/my-quota-cli`：

```bash
#!/bin/sh
# 实际程序在这里查询自己的服务或读取自己的配置，只把结果转换成下面的 JSON。
printf '%s\n' '{"plan":"Example","windows":[{"kind":"session","usedPercent":12.5,"windowMinutes":300,"resetsAt":null}],"wallet":{"balance":"5.00 USD","hasCredits":true,"unlimited":false}}'
```

在表单里把程序路径填为 `/usr/local/bin/my-quota-cli`，参数可留空；保存后重新编辑并授权即可。回归测试 `packages/core/src/plan-usage/external-quota.test.ts` 用 Node 脚本作为合成 CLI，验证了参数逐个传入、无 shell 拼接、超时/输出限制、环境隔离、错误不泄露输出，以及统一 JSON 的字段和单位校验。

### 2. 本地回环 HTTP + 独立转换脚本

如果额度来自某个本机或可访问的 HTTP 接口，且接口格式与统一 JSON 不同，可以写一个独立转换脚本，例如 `/usr/local/bin/convert-quota.mjs`：

```js
// 用法：node /usr/local/bin/convert-quota.mjs http://127.0.0.1:PORT/quota
const url = process.argv[2]
const response = await fetch(url)
if (!response.ok) process.exit(1)
const raw = await response.json()
console.log(JSON.stringify({
  plan: raw.tier,
  windows: [
    { kind: 'session', usedPercent: raw.used5h, windowMinutes: 300, resetsAt: raw.resetAtMs ?? null },
    { kind: 'weekly', usedPercent: raw.used7d, windowMinutes: 10080, resetsAt: null }
  ],
  wallet: { balance: raw.balance, hasCredits: true, unlimited: false }
}))
```

表单里程序填 `node`（或 Node 的绝对路径），参数分两行填：

```
/usr/local/bin/convert-quota.mjs
http://127.0.0.1:PORT/quota
```

`external-quota.test.ts` 会起一个只监听 `127.0.0.1` 的模拟 HTTP 服务，再用一个独立的临时转换脚本把它的自定义响应转换成统一 JSON，证明无需修改 Antumi 即可接入新来源。

桌面端从设置页到授权、底栏显示、手动刷新、失败保留旧值、撤销授权的真实流程由 `packages/desktop/scripts/smoke-external-quota.mjs` 验证：它用隔离的临时 `HOME`/`ANTUMI_HOME` 启动真实 core 进程，在无头 Chrome 中渲染真实桌面渲染层组件，并使用合成读数，不读取任何真实私有数据。运行方式：

```bash
node packages/desktop/scripts/smoke-external-quota.mjs
```

需要本机有 Chrome/Chromium（或用 `ANTUMI_CHROMIUM` 指定可执行文件）。该脚本不是 Electron 安装包外壳测试；Electron 外壳需要完整打包环境。
