# JSON 账号清单

在「设置 → 账号」选择「导入 JSON」或「导出 JSON」。同一份文件可以包含多个平台。清单用于在不同主机间核对账号、选择登录入口和恢复显示名称。Windows 桌面连接 WSL 时，文件在桌面端选择，账号在当前 WSL 主机上登录。

## 导出和导入

- 勾选要导出的账号，点**「保存 JSON」**。只列出当前主机已安装且启用的多账号智能体。缺少有效邮箱和名称的空账号不会写入文件。邮箱和名称以明文保存，请检查名称里有无敏感内容。
- 导入时选择**「Antumi · 多平台」**，打开一个或多个文件。预览只在本地解析，不会创建账号或启动登录。勾选「追加到当前清单」可以继续合并其他来源。追加出错时，已预览的部分会保留。点「另存为 Antumi JSON」可以保存合并后的清单。
- 点某行的添加按钮，按对应平台的提示**完成登录**。账号已存在时，可在原有账号行管理。不可用的平台仍可预览，启用对应智能体后才能添加。只支持本机单账号登录的工具没有新增账号入口。
- 在浏览器中登录时，如果中途关闭了提示或授权失败，可在同一行重新登录，继续使用本次添加的账号。
- 只有这次添加、已确认登录且尚无自定义名称的账号才会显示**「应用名称」**。清单提供邮箱时，实际登录邮箱必须一致。服务未返回邮箱或登录了其他账号时，清单会提示并保留其原名。只有名称的记录无法核对邮箱，请在应用名称前自行核对身份。
- 收起面板、切到导出或切换主机时，**清单预览会清空**。已打开的终端或浏览器授权仍按原有流程处理。

清单不迁移登录状态、口令、API Key、令牌、额度、订阅和会话。需要密钥时，使用当前主机的原有表单单独输入。预览和另存操作均不会切换当前账号。完成登录后，当前账号由平台原有规则决定。

## Antumi 格式 v1

[JSON Schema](antumi-accounts-v1.schema.json) 说明标准导出文件的结构。顶层固定为 `kind`、`schemaVersion` 和 `accounts`。每项必须有 `agent`，以及 `email` 和 `label` 中的至少一项。

```json
{
  "kind": "antumi-accounts",
  "schemaVersion": 1,
  "accounts": [
    { "agent": "codex", "email": "studio@example.org", "label": "开发" },
    { "agent": "claude", "email": "studio@example.org" },
    { "agent": "antigravity", "email": "design@example.org", "label": "设计" },
    { "agent": "trae", "email": "team@example.org", "site": "intl" },
    { "agent": "codebuddy", "label": "项目组", "edition": "ioa" }
  ]
}
```

| 平台 | `agent` 值 | 可选站点或版本 |
| --- | --- | --- |
| Codex | `codex` | 无 |
| Claude Code | `claude` | 无 |
| Antigravity | `antigravity` | 无 |
| Qoder 国际版 | `qoder` | 无 |
| Qoder 国内版 | `qodercn` | 无 |
| TRAE CLI | `trae` | `site` 取 `cn` 或 `intl`，默认 `cn` |
| CodeBuddy | `codebuddy` | `edition` 取 `international`、`china` 或 `ioa`，默认 `international` |
| WorkBuddy | `workbuddy` | `edition` 取 `china` 或 `international`，默认 `china` |

文件为 UTF-8，可带 BOM。每次选取文件的总大小不超过 4 MiB。合并前最多 500 条记录，包括重复和跳过的项。邮箱去掉首尾空白后最多 254 个字符。显示名称去掉首尾空白后长度为 1 到 60 个 Unicode 码点，不接受控制字符、格式控制符或换行。

按平台、站点或版本和邮箱去重，邮箱不区分大小写。没有邮箱时使用显示名称。重复记录保留第一条。Antumi 格式遇到未知字段、错误站点、不支持的版本或无效记录时，整批拒绝。旧版无版本号的 `{"accounts":[{"email":"me@example.org"}]}` 只按 Antigravity 清单读取。

## Cockpit Tools 文件

在来源下拉框的「Cockpit Tools」分组中明确选择平台和站点，再选择该平台的文件。兼容单个对象和对象数组。在每一项的顶层读取 `email`，按顺序选择可用的 `account_name`、`display_name`、`nickname`、`name` 或 `label` 作为显示名称。没有有效顶层邮箱的记录会跳过，全部无效时提示错误。

兼容逻辑参考 Cockpit Tools v1.6.8 的 [Codex 导出处理](https://github.com/jlcodes99/cockpit-tools/blob/v1.6.8/src/utils/codexExportFormats.ts#L624-L633) 和 [Antigravity 导出结构](https://github.com/jlcodes99/cockpit-tools/blob/v1.6.8/src-tauri/src/modules/import.rs#L1189-L1239)。来源文件中的其余字段一律丢弃。Antumi 导出统一使用上述 v1 格式，不生成第三方的登录文件。
