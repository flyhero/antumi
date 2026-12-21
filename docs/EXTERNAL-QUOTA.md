# 外部额度读取程序

自定义模型服务商可以可选地配置一个本机程序，由它读取该服务商的套餐窗口、重置时间或余额。Antumi 只读取这个程序按统一 JSON 输出到标准输出的结果，并复用现有的额度读取、状态栏和「设置 → 用量额度」显示；不需要修改 Antumi 源码，也没有内置任何服务商的专用实现。

这个功能默认关闭，只对**自定义**服务商生效，每个服务商实例单独配置。预设套餐和 New API 额度监控原有的行为不变。

## 配置和使用

1. 在 [**设置 → 服务商**](antumi:settings/model-providers) 添加或编辑一个**自定义**服务商。
2. 展开 **外部额度读取**，勾选 **读取外部额度**，填写：
   - **程序路径或名称**：要直接执行的本机程序，例如 `/usr/local/bin/my-quota-reader`。可以是 PATH 中的名称。
   - **参数**：每行一个非空、单行的参数，按原样放进 argv 传给程序，不做引号解析、变量展开或 shell 拼接。空行会忽略；空参数或包含换行的参数不被支持，协议也会拒绝。
3. 点击 **保存并测试** 保存。保存本身不会运行程序。
4. 重新打开该服务商的编辑表单，确认程序路径和参数后点击 **授权并允许运行**。授权只绑定这台电脑上当前保存的启用程序及其精确参数；之后 Antumi 会立即读取一次，并按原有周期（15 分钟）定时读取。
5. 也可以在状态栏的服务商额度卡片里点 **立即刷新**，或在 [**设置 → 用量额度**](antumi:settings/usage) 点 **立即刷新**。手动刷新沿用现有额度刷新的节流规则（约 30 秒内不重复执行）。

读取**不需要**服务商的 API Key，没有填写模型 Key 的自定义服务商也可以读取；在桌面设置里编辑已有的无 Key 实例来配置、修改、停用或清空读取程序也不需要先填写 Key，但新建服务商或更换带 Key 实例的接口地址时原有的 Key 校验不变。

### 显示与失败

读到套餐窗口时，状态栏和额度卡片显示各窗口的已用百分比、重置时间；读到钱包时显示余额，原样保留程序给出的币种和文字。没有窗口或没有余额时按现有规则显示「没有过期时间」「服务未提供余额」等。

读取失败时：

- 保留上一次成功的数据，标记为已过时，并保留上一次成功的读取时间（弹层和设置页会显示「数据停留在…」「已有读数可能已过时」）。
- 如果从未成功读到过数据，则显示读取失败。
- 不显示程序的 stderr、stdout 原文或退出细节，只显示通用失败提示。失败原因会写入核心日志（同样不包含程序输出）。

## 本机授权和安全边界

- **只有在桌面端本机后端上的明确操作才能授权。** 桌面端在本机启动 core 时会带上本机启动标识；源码运行（`pnpm dev` / `pnpm start`）和冒烟测试也使用同一个标识。WSL、SSH 等远端后端以及无法确认是本机的后端不会获得本机能力：界面不显示这个功能，core 也拒绝授权和撤销、拒绝执行读取程序，并且不会自动读取已有配置里标记为已授权的读取器（按未授权处理）。
- **保存、导入和远程控制都不能授予或保留执行授权。** 保存表单、配置迁移导入、CC Switch 导入、手机或远程控制端、插件和频道工具都不能授予执行授权。手机收到的服务商列表仍然保持原有的 New API 额度等信息，不会带有本机读取程序或外部额度读数。
- **授权绑定实际执行配置。** 绑定的是当前保存的、已启用的程序路径和完整参数列表；只要程序、参数或启用状态有任何变化，或在另一台电脑/本次导入后，旧授权都会失效，需要重新授权。停用、切换预设、删除服务商或撤销授权都会移除已读到的额度和授权。
- **导出与导入。** 配置迁移导出默认**不包含**外部额度读取程序的命令、参数或本机授权（参数可能含密钥，而且命令和参数属于本机配置）；导入省略这些字段时会保留目标电脑上已有的本机读取程序配置，不会静默清掉。导入文件如果仍然携带读取程序（例如旧格式或手工编辑的文件），会作为未授权配置写入或替换，不会预授权或自动运行；导入创建新服务商或改变了读取程序的执行身份时更不会复用旧授权，必须在本机重新确认。
- **禁用、修改配置、删除和切换时的在途结果会被丢弃。** 同一服务商实例的同一配置一次只运行一个读取：首次读取、手动刷新和定时刷新如果碰巧重叠会合并。配置改变后会立即开始新的读取；已经启动但尚未返回的旧读取结果不会写回，也不会重新出现旧额度。
- **不经过 shell。** 程序用 `spawn(program, argv, { shell: false })` 直接启动，参数只作为 argv 传入。
- **不传递模型 Key。** 不把服务商的 API Key 放进参数或环境，也不读取 Antumi 的凭据文件。读取程序需要的凭据应优先由程序自己从本机凭据存储或自己的配置中读取。
- **最小环境。** 子进程只拿到运行程序所需的最小环境变量：`PATH`、`HOME`/`USER`、语言区域、临时目录、Windows 启动变量、代理和 CA 相关变量（与 Antumi 启动隔离进程时的最小环境相同）。代理变量如果带有用户名或密码，会被单独过滤掉，不传入子进程；不带凭据的代理、`NO_PROXY` 和 CA 变量照常保留。程序如需代理认证，请自己读取本机配置。核心进程的其他环境变量（包括 `ANTUMI_*` 和模型相关变量）不会传入。程序的工作目录是用户主目录。
- **时间和输出限制。** 单次运行最多 10 秒；stdout 与 stderr 合计超过 256 KB 会被终止。超时或超限时，POSIX 上会终止整个进程组，避免后台子进程继续占用输出管道。stderr 不会被保存或回显。
- **本机用户自己的程序。** Antumi 不下载、不安装、不替这个程序配置凭据；程序所需的登录或数据由用户自己在本机准备。**不要把密钥放在程序参数里**：参数会保存在本机的服务商配置文件中，也会出现在进程列表里，可能被同一台机器上的其他进程或用户看到；凭据请由读取程序自己从本机凭据中读取。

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
| `windows[].kind` | 是 | `session`、`weekly`、`monthly` 或 `daily`。预设套餐按它显示 5 小时、本周、本月、今日；自定义服务商的外部窗口显示标签按实际的 `windowMinutes` 和 `model` 生成。 |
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
- 数字不能是 `NaN` 或 `Infinity`；`usedPercent` 超出 0–100、`windowMinutes` 不是正整数、`resetsAt` 不在下面的有效毫秒范围或不是整数都会导致整次读取失败。
- `resetsAt` 是 Unix 毫秒时间戳，有效范围是 2000-01-01T00:00:00Z（`946684800000`）到 9999-12-31T23:59:59.999Z（`8640000000000000`）。常见的秒级时间戳（例如 `1800000000`）会被拒绝，不会被静默当作过去的毫秒时间显示成「即将重置」。范围内已经过去的重置时间仍按现有逻辑显示「即将重置」。
- 窗口显示标签对自定义服务商的外部窗口按实际的 `windowMinutes` 和 `model` 生成（例如 90 分钟会显示 1 小时 30 分，带 `model` 的窗口会带上模型名）；预设套餐原有按 `kind` 显示的标签不变。
- 程序参数（`args`）每个都必须是**非空、单行**字符串，最多 32 个、每个最多 1024 个字符，不能包含换行、回车或空字符；这样才能在表单的「每行一个参数」里无损往返。
- 只读取上表字段，其他字段会被忽略。输出不是合法 JSON 或不符合上表时，本次读取按失败处理，不保留不完整的数据。
- 单位固定为：百分比 0–100、时长分钟、时间戳 Unix 毫秒。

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

表单里程序填 `node`（或 Node 的绝对路径），参数分两行填（不要把认证信息写进参数，转换脚本需要凭据时请它自己从本机凭据读取）：

```
/usr/local/bin/convert-quota.mjs
http://127.0.0.1:PORT/quota
```

`external-quota.test.ts` 会起一个只监听 `127.0.0.1` 的模拟 HTTP 服务，再用一个独立的临时转换脚本把它的自定义响应转换成统一 JSON，证明无需修改 Antumi 即可接入新来源。

桌面端从设置页到授权、底栏显示、手动刷新、失败保留旧值、撤销授权的真实流程由 `packages/desktop/scripts/smoke-external-quota.mjs` 验证：它用隔离的临时 `HOME`/`ANTUMI_HOME` 启动真实 core 进程（和本机桌面启动相同的 `ANTUMI_DESKTOP_LOCAL=1` 标记），在无头 Chrome 中渲染真实桌面渲染层组件，并使用合成读数，不读取任何真实私有数据。运行方式：

```bash
node packages/desktop/scripts/smoke-external-quota.mjs
```

需要本机有 Chrome/Chromium（或用 `ANTUMI_CHROMIUM` 指定可执行文件）。该脚本不是 Electron 安装包外壳测试；Electron 外壳需要完整打包环境。
