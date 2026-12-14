# 应用内浏览器：ArkWeb 页面层

鸿蒙 PC 版把内置浏览器放在 ArkTS 外壳的 ArkWeb 页面层里，而不是渲染层里。渲染层（desktop 的 Electron 界面，在应用内经 ArkWeb 显示）只报告三件事：显示哪个标签页（`native.browserShow`）、面板矩形（`native.browserBounds`）、是否被别的界面遮住（`native.browserOccluded`）。外壳的 `ShellBridge` 把这三件事转给 `BrowserHost`，`BrowserHost` 是浏览器线路协议的一端：标签页簿记、站点闸门、页面动作脚本都在它里面。`BrowserStage` 是 UI 侧，一个标签页一个 `Web`。

这一层的多数设计都由一条 ArkWeb 的渲染规则决定，先讲它。

## 渲染表面的创建规则（最重要的发现）

ArkWeb 给页面创建渲染表面（绘制、截图、无障碍树都依赖它）的时刻是**页面首次内容提交**时，且当时必须同时满足：

1. 父容器非零尺寸；
2. 页面组件在父容器的范围内。

两条都满足，表面就创建。之后即使整个页面层停在屏幕外很远的地方（本实现用 `x = -6000`），加载、脚本执行、截图、无障碍快照全部正常，移入屏幕立即绘画，而且经得起反复进出。实测数据点：一个标签页在面板关闭时（页面层停 -6000）创建并加载，**83 秒后**才被移入屏幕显示，照常绘画；之后面板收起、展开多次，表面始终存活。

不满足则**永久空白**，之后怎么移动、刷新都救不回来，连页面自己的背景色都不画。两个已证实的死法：

- 在 **0×0 的父容器**里提交（面板 bounds 还没到时页面已开始加载）；
- 页面在**父容器范围外**（早期把覆盖页放在 `-5000` 的做法）。

由此推出页面层的不变量：

- **stage 永不塌缩**：宽高取面板尺寸，面板尚未报告尺寸时用 `DEFAULT_BROWSER_VIEWPORT` 兜底。渲染层的 show 比 bounds 早 20–45ms 到达，所以兜底尺寸不是保险，是每次打开面板的必经路径。
- **每个标签页的 Web 永远挂载**：ForEach 全量遍历标签页，不按显示与否挂载，不用 `Visibility.Hidden`、不把 opacity 置 0。
- **覆盖（非显示）的页面一律 (0, 0) 填满 stage**，不做任何离屏偏移。
- **面板收起时移动的是整个 stage**（`-6000, 0`），stage 自身的尺寸不变。

## 走过但无效的方案（别再试）

| 方案 | 为什么没用 |
| --- | --- |
| 隐藏未显示的页面（visibility/opacity） | 隐藏的页面不布局、不绘制，等于没挂 |
| 未显示的页面不挂载，显示时再创建 | 创建瞬间若 bounds 未到，表面就死在 0×0 父容器里 |
| 覆盖页放屏幕外坐标（-5000） | 在父容器范围外，表面不创建，永久空白 |
| 冷却后调用 `refresh()` 补一拍 | 表面从未创建，刷新无从谈起 |
| `serializeWebState` / `restoreWebState` | 不能救活从未创建表面的页面 |

## z 序与占位

所有页面同处 (0, 0) 堆叠，**后创建者盖住先前的**：只切换“显示哪个”不改变绘制顺序，画面会停在被盖住的那一页。所以堆叠顺序必须显式给出 zIndex：

- 覆盖（非显示）的页面：`zIndex 0`；
- 薄板 `Column`：`zIndex 5`，不透明 `#EEEEEE`（近似渲染层的 `--surface-muted`，即 4% 黑叠在 `#F8F8F8` 上），`hitTestBehavior(HitTestMode.Block)` 吃掉穿透到覆盖页的触摸；
- 显示中的页面：`zIndex 10`。

薄板颜色只能硬编码：`color.json` 里没有对得上的不透明近似（`fill_quiet` 是半透明，不能替代）。

## V1 状态管理的坑：ForEach 项不重跑

`@State` 数组里的项，key 不变时 **item 的 build 不会重新执行**——哪怕兄弟状态变了。页面建在 ForEach 里，几何就会冻结在创建那一帧，面板拖动了页面也不跟。

做法：Web 放进独立的 `TabPage` 子组件，几何经 `@Link revision` 心跳传递（父级每次收到渲染层报告就 `revision += 1`）；`layout()` / `onTop()` 每次从 host **实时读**面板矩形、显示页、遮挡状态，不缓存成 `@State`。

另一个约束：子组件的成员不能叫 `width`、`height`、`size`、`visibility`、`opacity` 这类名字——会与组件继承来的属性方法冲突。

## 加载链路与站点闸门

一次 Agent 导航的线路：

```
open（建 tab）→ core navigate → 壳侧 settle → 需要闸门? → hostCheck → core permit → host.resolve → 壳侧 answer → load
```

### 挂载竞态

core 的 `open(url)` 是 `tabs.open` + `navigate` 一口气连发（`browser-service.ts` 的 `open()`），整条链路走完只要几毫秒，而新标签页的 `Web` 要等下一帧 UI 才挂载。这时 `controller.loadUrl()` 抛 `The WebviewController must be associated with a Web component`；旧实现把异常吞掉、`view.url` 却已提前写入，结果是标签页停在 about:blank、工具层报“成功”，要再 navigate 一次（隔了几秒，Web 早已挂载）才真正加载。

修复：`TabEntry.pendingUrl`。`load()` 遇到未挂载的标签页先存地址；`onControllerAttached` → `host.webAttached()` 补发。

### bypass 必须按 host 比对

闸门放行后，`answer()` 把地址推入 bypass，`intercept()`（`onLoadIntercept`）凭它跳过二次过闸。但 **agent 发来的是 `https://duckduckgo.com`，引擎实际请求是规范化后的 `https://duckduckgo.com/`**（裸域名补斜杠）——逐串比对命中不了，同一次加载被二次过闸，把用户“仅此一次”的授权吃掉，于是静默失败：地址栏已经变成新站，页面还在旧站，工具报 done。带路径的地址（如 `www.iana.org/protocols`）从不会踩中，所以这个坑藏得很深。

修复：bypass 存、比 `hostOf(url)`，与 hostCheck 的口径一致。

### 地址的诚实性

`load()` 只在 `loadUrl` 成功后才写 `view.url`；加载被闸门拦下时，把 `view.url` 回滚到 `controller.getUrl()`、`loading` 复位。`loading` 在发起加载时乐观置位，`waitLoadEnd` 才会真的等到 `pageEnd`，而不是拿旧页的快照当新页的结果。

### core 侧的闸门语义

- 本地地址（localhost、127.0.0.1、`*.localhost`、`*.test`）、用户正在操作的标签页、用户共享的页面，免问；
- 已放行（本会话内存的 `allowed`、一次性的 `allowOnce`、全局的 `browser_sites` 表）直接放行；
- 其余在对话里问，**25 秒**（core）后不用再等，Agent 收到 `awaiting-host`，用户回答后重试一次即可；
- 一次性授权在 hostCheck 回执时消耗（`spends`），所以同一次导航只能花一次——bypass 的 host 比对是它不被“二次过闸”吃掉的前提。

## 几何与视口

- 渲染层报来的坐标按 vp 直接用：鸿蒙 PC 窗口按页面尺度布局，一个 CSS 像素就是一个 vp，不做设备像素换算。
- 标签页被“按住”在某个视口尺寸（`viewport`）时，按比例等比缩放、居中放进面板；覆盖的页面按 stage 尺寸布局（跟随面板，不跟随 held 尺寸——这是有意的保真度取舍）。
- stage 每次重排后把每页的实际尺寸报回 host（`laidAt`），截图按它把页面报告的 CSS 像素换算成实际像素。

## 调试与取证

- **应用里的 `console.error` 会进 hilog**（之前加 `[antumi]` 前缀便于 grep）。用 `hdc shell hilog` 实时抓、用户复现、grep 分析，是这条链路上最可靠的取证方式。
- 设备上 `hdc shell` **读不了** `~/.antumi`（hmdfs 挂载）、faultlog 和后端进程的 `/proc`，所以不能靠登录设备看现场；要么插桩进应用，要么走线路协议。
- “表面是否存活”只能靠行为判断：hilog 事件流 + 移入屏幕后的画面。离屏截图不可靠（表面没创建时截图同样失败）。
- 隔离网络因素：设备上跑一个固定端口的本地 `http.server` 放测试页，比真实站点更容易分辨“显示问题”和“网络问题”。

## 已知局限

- `plugin.session`、`capture`、`capture.cancel`、`devtools` 壳侧没有实现，一律回 `browser-unsupported`。
- 页面动作（快照、点击、输入、滚动、截图、控制台、下载）由壳侧向页面注入脚本实现，快照是从无障碍树剪出来的 ref 表、动作按 ref 派发 DOM 事件；保真度与桌面端的 Playwright 不同。
- OAuth 等依赖系统弹窗的登录流程可能失败：弹窗由页面自己拉起，壳侧不给它控制器。
- `file://` 主框架交给系统处理，应用内标签页保持空白。
- 闸门放行后重新发起的是 GET：需要 POST 的表单提交会丢掉请求体。
- 后端在远端时（SSH 后端）浏览器不可用：桥只在 `127.0.0.1` 上监听。
