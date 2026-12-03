# WorkBuddy

Antumi 把腾讯的 WorkBuddy 当作一个独立的智能体接入：底层是官方发布在 npm 上的 CodeBuddy Code 命令行（`codebuddy --acp`），复用 CodeBuddy 的 ACP 对话、权限模式、计划审批、子 Agent、插话和消息编辑，所以聊天、任务、预约运行、权限审批的行为和 [CodeBuddy](CODEBUDDY.md) 一致。它和 CodeBuddy 的区别在账号、站点和积分：WorkBuddy 有自己的账号池，分国内版（workbuddy.cn）和国际版（workbuddy.ai），每个模型旁边显示它的积分倍率。

## 为什么不直接运行 WorkBuddy 桌面应用自带的命令行

WorkBuddy 桌面应用的安装包里确实带着一份 CodeBuddy 命令行（`@genie/agent-cli` 2.176.0），但那是一个精简版（`codebuddy-lite-wb.mjs`）：它只给桌面应用自己启动，登录信息由桌面应用通过本机套接字交给它，登录数据还加密存放。单独启动它，`--acp` 不回应任何请求就直接退出（官方 npm 包里的同一个精简版也一样，用完整版 `codebuddy.js` 才能回应）。所以 Antumi 运行的是公开的 npm 包，不驱动 WorkBuddy 桌面应用，**也不读取或绕过它的加密登录**。

## 运行要求

- 安装官方 npm 包 `@tencent-ai/codebuddy-code`（需要 Node.js 18 以上），macOS、Linux 和 Windows 上都是同一条命令 `npm install -g @tencent-ai/codebuddy-code`，可从 设置 → 外部智能体 一键安装（Windows 用 PowerShell，其余用 bash）。和 CodeBuddy 是同一个命令行，装了一个，两个智能体都能用。按 2.176.0 验证（WorkBuddy 5.11.3 自带的版本）。
- 在 设置 → 账号 里添加账号：选 **国内版（workbuddy.cn）** 或 **国际版（workbuddy.ai）**，然后在浏览器里登录你的 WorkBuddy 账号（见下面「在浏览器里登录」）。不需要 API Key。对话用的是这个账号自己的积分、倍率和额度。登录存在 Antumi 的凭据文件里，不写进账号列表，也不再显示。WorkBuddy 没有「本机账号」：Antumi 不读取桌面应用的登录，也不会替你打开 CodeBuddy 的登录页（那是另一个产品）。API Key 仍然可以用：在账号菜单里「更换 API Key」，用的是 CodeBuddy 的 Key 通道，不走你 WorkBuddy 账号的额度。
- 站点用环境变量 `CODEBUDDY_INTERNET_ENVIRONMENT` 选：国内版 `internal`，国际版留空。两个站点的模型列表和倍率我用同一个版本的命令行核对过，一致。

## 模型倍率

命令行在 `session/new` 的每个模型里带着它的积分倍率（`_meta.credits`，如 `x0.29 credits`）和最大上下文（`_meta.maxInputTokens`）。Antumi 把它们读成模型的费用倍率和上下文窗口，在模型选择里显示成「1M · x0.29」。倍率是命令行自己说的原话，不是 Antumi 算的；`x0.00` 表示不扣积分的模型。

## 多账号与额度用完自动换号

可以添加多个账号，国内版和国际版各自添加。设置 → 账号 里「额度用完自动换号」开着时，一轮因为账号积分用完而失败，Antumi 把 WorkBuddy 换到另一个有 Key 的账号，并让这个会话接着跑。识别的是命令行自己的额度类错误分类（2.176.0 的代码里列出的）：`exceeded your current quota`、`insufficient_quota`、`credit balance is too low`、`billing_hard_limit_reached`、`quota exhausted` / `quota exceeded`、`no available credits` / `insufficient credits`、`credits exhausted`、`额度已用尽` / `额度用尽` / `额度不足`；同一个分类里的限流（`rate limit`、`too many requests`、`请求限流`）、模型过载和 `capacity exceeded` 不算，它们几秒就恢复，换账号也解决不了。这些原话取自命令行的代码，**没有在真实的额度用完时验证过**，遇到时请把报错原文发来核对。

WorkBuddy 不提供额度查询接口给 Antumi 读，所以换号只看「这个账号被拦下了」，轮流换到最久没被拦下过的账号，不会回到没有 Key 的默认账号。手动指定了账号的会话停在这个账号上等待。

## 账号余额和每日签到：要你自己给一个令牌

这两样走 WorkBuddy 登录后的私有接口（`/billing/meter/get-user-resource-summary` 读余额，`/v2/billing/meter/daily-checkin` 签到（国内版的这两个接口发到 copilot.tencent.com，国际版发到 workbuddy.ai）），**不是 API Key 能用的公开接口**。公开的 CodeBuddy Code 命令行（2.176.0）的 195 个服务路径里没有任何读积分余额或用量的。所以 Antumi 这样做：

- **令牌由你自己填。** 设置 → 账号 里，每个 WorkBuddy 账号的菜单有「填写令牌以显示余额」：填你登录 WorkBuddy 后的登录令牌和你的用户 ID，像 API Key 一样存在这台电脑的凭据文件里，不写进账号列表，也不会再显示，删除账号时一起删。**Antumi 不读取 WorkBuddy 桌面应用自己保存的登录**：那份令牌由桌面应用用系统加密存储保管，要读只能去解系统钥匙串里的密钥，那是绕开它的凭据保护，不做。令牌会过期，过期后设置里会提示，在这里重新填。
- **余额。** 有令牌的账号每隔一段时间读一次，把各积分包的本期总量、剩余、已用加起来，显示成「本月已用 N%」的用量条，跟其他智能体的额度一样；用到 100% 的账号，自动换号会跳过它，也会在读到时就把当前账号换到有余额的账号，不用等一轮失败。没填令牌的账号显示「没有填令牌，读不到余额」，不显示一个猜的数。重置时间接口里没有，所以不显示。
- **每日签到。** 只对国内版（workbuddy.cn）的账号，有令牌之后可以打开「每天自动签到」，**默认关闭**，由你自己决定。打开后 core 每隔十分钟看一次：当天的签到活动在进行且还没签，就签一次；一天只签一次，天数按上海时间算。令牌过期会提示一次，之后不再重试，直到你填新的令牌。国际版账号没有这个开关。
- **要你先想清楚的风险。** WorkBuddy 国际站的「每日活动奖励」条款写明：奖励在你于客户端发起一次有效对话或任务后由系统自动计算发放，不用手动领；用脚本、插件、API 调用等方式产生活动或领取奖励，可能被取消资格、追回奖励。国内版的对应条款我没有读到。打开自动签到等于你自己判断国内版允许这样做，由你的账号承担后果。
- **余额读数的容错。** 第一次真实登录后余额读不出来：服务把容量发成字符串（如 `"438.88"`），而且有的账号只有「剩余量」没有「总量」。现在字符串、只有剩余量的积分包（显示剩余，不显示百分比）和 `CreditGroups` 都能读；回答里一个认得出的积分包都没有时，失败信息会写出它回答里有哪些字段名（不写值），方便对照。

**验证到哪一步。** 余额在一个国内版（workbuddy.cn）的真实账号上读通过：服务把容量发成字符串，已按此读。**每日签到没有在真实账号上试过**，国际版也没有试过。这两个接口我只见过它们在 WorkBuddy 桌面应用里的调用方式和字段（本期总量 `CycleTotalCapacity`、剩余 `CycleRemainCapacity`、已用 `CycleUsedCapacity`，签到的 `today_checked_in`、`streak_days`、结果码 1001 已领、1002 不在范围、1003 已结束），以及两个站点上这几条路径存在（不带令牌回 401）。回答的格式按这些字段写，读不出来就明说读不出来，不会当成零余额；打开签到前，请先自己确认结果对。

## 在浏览器里登录，令牌自动续期（以官方客户端的身份）

手填令牌会过期，所以另有一种登录：设置 → 账号 里，WorkBuddy 账号的菜单有「在浏览器里登录」。做法照着 WorkBuddy 自己的插件接口（设备码）：

1. Antumi 向 WorkBuddy 要一个登录状态（`POST /v2/plugin/auth/state`），拿到登录页地址，在这里给你一个「打开登录页」按钮和「复制登录链接」。
2. 你在浏览器里登录（国内版 copilot.tencent.com，国际版 workbuddy.ai），Antumi 同时每秒问一次令牌（`GET /v2/plugin/auth/token`）和账号（`/v2/plugin/login/account`），最多等 5 分钟。
3. 拿到的访问令牌、刷新令牌、过期时间、用户 ID、域和企业 ID 一起存进这个账号的凭据（和 API Key 一样不进账号文件、不回传给界面）。
4. 续期（`POST /v2/plugin/auth/token/refresh`）：令牌用到剩 10 天、或签发满一天就换一次，读余额前和每 30 分钟的后台检查都会做；每个刷新令牌只用一次，换到的新令牌马上存下，同时有人要用时只发一次请求。续期失败就继续用手上的令牌，原因显示在账号上。登录的刷新令牌有效期约 30 天，只要每月用一次就不会掉。

**这一步以 WorkBuddy 官方客户端的身份发请求**：请求头带官方应用名和版本号（`X-Product`、`X-IDE-Type`、`X-IDE-Name`、`X-IDE-Version`、`User-Agent`、`X-Requested-With`、`X-Domain`，企业账号还有 `X-Enterprise-Id`、`X-Tenant-Id`），登录页地址也带官方版本号。这需要使用者自己判断是否接受。它不是 WorkBuddy 向第三方开放的接口，可能违反其服务条款，账号有被限制或封禁的风险，请自己权衡。版本号是 Antumi 里写死的（5.9.3），官方升级后不会自动跟上。

**验证到哪一步。** 国内版的浏览器登录在一个真实账号上走通了（登录页是 WorkBuddy 的，登录后账号变成已登录）。国际版没有试过。这些请求的路径、字段和错误码（令牌未就绪 11217、账号未就绪 12151）来自 WorkBuddy 桌面应用和 Magpie 的 WorkBuddy 插件的代码，自动测试用的是本地模拟服务。真实服务的回答和这里写的不一致时，登录会失败并把 WorkBuddy 的原话显示出来，不会存一个半截的登录。

**对话也走这个登录。** 账号启动命令行时，Antumi 把登录的访问令牌作为 `CODEBUDDY_AUTH_TOKEN` 交给它，不给 Key，并通过 `CODEBUDDY_CUSTOM_HEADERS` 带上 `X-IDE-Type: WorkBuddy`、`X-IDE-Name`、`X-IDE-Version`、`X-Domain`、`X-User-Id`（和企业账号的 `X-Enterprise-Id`、`X-Tenant-Id`），这样请求按 WorkBuddy 账号计费，用的是它自己的积分。启动前如果令牌该续了先续，一次运行用的是当时最新的令牌。这一步在本机用一个本地接收口确认过：命令行确实把令牌放进 `Authorization: Bearer`，也确实按上面的头发出；在一个国内版的真实账号上，用这套令牌和头，模型列表（带积分倍率，如 Hy4 x0.29、Hy4 flash x0.00、DeepSeek-V4.1-Flash x0.11）列出来了，一条消息得到了回答，所以服务认这套组合。额度用完时的真实报错、自动换号和国际版都没有试过。

手填令牌的办法保留，作为后备；用哪一种，账号上会写明。

## 图片生成

WorkBuddy 的对话里，智能体多了一个工具 `workbuddy_image`：不带参数先列出这个账号的图片模型，再用 `model` 和 `prompt` 画（可选 `size`、`count` 最多 4、GPT Image 的 `quality`）。做法照 WorkBuddy 命令行自己的调用：向账号的配置（`GET /v3/config`）要标了 `text-to-image` 的模型，再 `POST /v2/images/generations`，回答是 OpenAI 格式包在 WorkBuddy 的 `{code, msg, data}` 里；成品存成附件，在对话里显示。

- **只给 WorkBuddy 自己的对话。** 别的智能体（Claude Code、Codex 等）的对话没有这个工具，不会花你的 WorkBuddy 积分。
- **花的是这个对话所在账号的积分。** 用的是它自己的浏览器登录，只读写这一个账号；没有浏览器登录（只填了令牌或只有 API Key）的账号不能画图。每张图都会扣积分，工具的说明也让智能体只在你要图时才画。
- **只读对话没有这个工具**，因为它会花积分。
- 画之前先看这个账号的配置里有没有这个模型，没有就直接拒绝，不发请求，也就不扣分；提示词最长 4000 字，一次最多 4 张，图片地址只接受 https，单张最大 10 MB。
- **没有在真实账号上试过。** 请求和模型列表照命令行和 Magpie 的写法，自动测试用本地模拟服务。国内版的图片模型（Magpie 提到 hunyuan-image-alpha 等）和国际版的（gpt-image 系列）按账号和客户端不同，列出来的不一样；列表是空的就说明这个账号现在没有。
## 视频生成

WorkBuddy 的对话里还有 `workbuddy_video`：不带参数先列出这个账号的视频模型和每个模型接受的长度、分辨率、画面比例、有没有声音；用 `model` 和 `prompt` 开始拍，**立刻得到一个 task，不等视频拍完**；拍视频要几分钟，智能体过一会儿用 `task` 来问进度，拍好后视频下载到这个对话自己的文件夹（`workbuddy-video-<编号>.mp4`），工具把路径告诉你，用系统播放器打开。做法照 WorkBuddy 命令行的调用：`POST /v2/videos/generations` 开始，`POST /v2/videos/tasks` 问进度，视频是一个普通的下载地址。

- **规则和图片一样：** 只给 WorkBuddy 自己的对话，只读对话没有；用的是这个对话所在账号的浏览器登录，每条视频会花这个账号**几十到一百积分**（国内版的工具说明里写五秒 50 到 100），所以工具说明让智能体只在你要视频时才拍。
- **拍之前先对照模型自己的规格**（配置里的 `videoGeneration`）：时长、分辨率、比例、提示词长度、有没有首帧和尾帧、声音能不能关，不符合就直接拒绝，不发请求，也就不扣分。首帧和尾帧只收 `data:image` 的 base64，不收图片地址；给了首帧就不能再指定画面比例。
- **下载的限制：** 视频地址必须是 https，不跟着跳转，最大 500 MB，先写成临时文件再改名，失败不留半个文件，文件只有你自己能读。已经下载过的任务再问，直接给路径，不会再下一次。
- **没有在真实账号上试过。** 自动测试用本地模拟服务。国内版配置里 Magpie 提到的视频模型有 kling-video-v3 和 minimax-video-h3，账号不同列出来的可能不一样。
- **Antumi 里还不能直接播放视频**，因为聊天和附件只认图片和网页。内嵌播放要改附件库、聊天协议、桌面和手机的渲染，等视频在你的账号上试通了再做。

## 插件（技能、专家的工具链）

WorkBuddy 的专家是「人设 + 方法论 + 工具链」，技能是工具能力，在命令行里都以**插件**的形式存在。WorkBuddy 桌面应用自带两个插件市场（它的 `product.json` 里的 `builtInMarketplaces`），都是公开下载、不用登录：团队市场 `cb_teams_marketplace`（29 个，如 document-skills、ppt-implement、data、finance、sheetagent）和官方市场 `codebuddy-plugins-official`（209 个可装）。

- **在哪装：** 设置 → 账号，WorkBuddy 账号下面有「WorkBuddy 插件」。点「浏览插件市场」才下载两个市场（团队市场约 4 MB，官方市场约 16 MB），之后可以搜索、只看已安装、一个个安装或卸载；安装前会弹窗确认，写明作者。
- **装在哪：** `~/.antumi/workbuddy-plugins/`，用 CodeBuddy 命令行自己的 `plugin marketplace add` / `plugin install` / `plugin uninstall`，配置目录指向这里。所有 WorkBuddy 账号共用这一份，**不和 CodeBuddy 的插件混**：WorkBuddy 账号目录里原有的 `plugins` 链接没有动。
- **怎么生效：** 每次 WorkBuddy 对话启动时，把已安装插件的目录用 `--plugin-dir` 交给命令行。新开的对话才会用上。只读、锁定的对话不加载任何插件。只加载在这个目录里、确实存在的插件目录，经链接指到外面的会被忽略。
- **命令行的退出码不可信：** 它安装或卸载失败时也返回 0，所以 Antumi 是读它留下的文件来判断成没成功，失败时把它的原话显示出来。
- **Antumi 自己的技能库**（设置里的技能）现在也会交给 WorkBuddy 和 CodeBuddy 的对话，同样用 `--plugin-dir`。
- **验证过的：** 在临时目录里对真实命令行跑过一遍：列出 238 个插件（团队 29、官方 209），安装 document-skills 后它的目录出现，卸载后消失；用免费模型确认装上的技能（pdf、pdfkit-py）在对话里真的能看到。官方市场的清单上有 210 个，但它的安装包里只有 209 个（少了 `tca`），所以 Antumi 列出的是能装的 209 个。
- **插件是第三方代码**，WorkBuddy 的对话会运行它，只装你信任的作者的。
- **拿不到的：** 专家库里那些在 WorkBuddy 服务端的专家（专家中心的「召唤」）和需要在 WorkBuddy 里授权的连接器（如腾讯文档、TAPD）。插件市场里的专家工具链能装，专家本身的人设要在 Antumi 里用智能体角色另配。

## 导入 WorkBuddy 桌面应用的会话

WorkBuddy 桌面应用自带的命令行就是 CodeBuddy 的，会话的存法一样：每个会话是一个 `.jsonl` 文件，放在它的数据目录的 `projects/` 下。国内版的数据目录是 `~/.workbuddy`（`WORKBUDDY_CONFIG_DIR` 可以改），国际版 WorkBuddy AI 是 `~/.workbuddy-ai`，两个版本的 `product.json` 里 `dataFolderName` 写的就是这两个名字。

- **在哪导入：** 和其他智能体一样，从「导入会话」里选。WorkBuddy 下面会列出两个版本最近 30 天的会话，标题、第一句话、目录都在。
- **接着原会话继续聊：** 这是你选的方式。为此，WorkBuddy 账号的会话目录改成了桌面应用的：国内版账号用 `~/.workbuddy/projects`，国际版账号用 `~/.workbuddy-ai/projects`。所以：
  - 导入的会话在 Antumi 里接着聊，用的是同一个会话文件，上下文完整；
  - Antumi 里新开的 WorkBuddy 对话，也会出现在桌面应用里；
  - **桌面应用正开着同一个会话时不要在 Antumi 里接着聊**，两边同时写同一个文件会乱。
- **接在哪个账号上：** 国内版的会话接在国内版的已登录账号上（当前账号是国内版就用它，否则用第一个），国际版的会话同理；这个版本没有已登录账号时，用这个对话默认的账号。
- **原来的会话没有丢：** WorkBuddy 账号以前的会话放在 CodeBuddy 的目录（`~/.codebuddy/projects`）里。改目录时，Antumi 把这个账号自己跑过的会话（按 Antumi 记录的会话 ID）**复制**到桌面应用的目录，CodeBuddy 目录里的原文件保留；桌面应用已有同名会话的不覆盖；CodeBuddy 自己的会话不会被拿走。
- **技能、插件等仍照旧：** 只有 `projects/` 改了，技能、命令、MCP 等仍和 CodeBuddy 共用，插件来自 WorkBuddy 自己的插件目录。
- **没有在真实的桌面应用会话上试过。** 这台电脑没装 WorkBuddy 桌面应用。读法是照它安装包里命令行的代码（数据目录名、会话格式）写的，自动测试用的是按这个格式造的会话文件。等你在装了桌面应用的电脑上试，如果列表是空的或读出来不对，把情况告诉我。

## 参考与验证

- [WorkBuddy 文档](https://www.workbuddy.cn/docs/workbuddy/Overview)、[订阅与积分规则](https://www.workbuddy.ai/docs/workbuddy/Subscription)
- [CodeBuddy Code CLI 文档](https://www.codebuddy.ai/docs/cli)

`packages/core/src/agents/workbuddy/fixtures/` 保存官方 2.176.0 命令行对 `initialize` 和 `session/new` 的回答（国内版，用编造的 Key，不需要账号或网络到模型）：五个权限模式，以及每个模型的积分倍率和上下文窗口。录制方式见 `workbuddy-recordings.md`。测试覆盖模式、倍率和窗口的读取、额度用完与限流的区分（经真实的 ACP driver）、安装命令、两个站点的环境变量、账号和密钥的隔离、轮流换号。
