# Antumi 页面插件模板：任务一览

一个能用的小插件：侧栏多一个「任务一览」页面，按状态筛选任务，任务新建、删除或状态变化时自动刷新。它示范了插件页面的几个部分：

- **页面和后台分开**：页面在隔离的 iframe 里，不能联网，也拿不到 Antumi 的数据；它用 `host.call('list')` 调自己的后台，后台再用 `host.call('tasks.list')` 向 Antumi 要数据。
- **实时刷新**：页面用 `host.on` 订阅 `contributes.events` 里声明的事件，只在页面显示时收到；离开再回来时监听 `visibilitychange` 补取一次。这些事件不会启动后台进程。
- **记住选择**：筛选条件用 `host.setState` 保存，下次打开还在。页面里没有 `localStorage`。
- **跟随外观和语言**：颜色和字体用 Antumi 给的 CSS 变量，文字用 `pickText` 按界面语言挑。
- **安全**：标题是别人写的文字，一律用 `textContent`，不用 `innerHTML`。

访问清单是如实的：只有 `tasks:read`，不联网，不读写本机文件。

## 文件

- `manifest.json`：页面、事件和访问清单。
- `src/main.ts`、`src/pages.ts`：后台，每个方法对应页面的一次调用。
- `src/task-row.ts`：后台和页面共用的数据类型。
- `src/page/`：页面。`main.ts` 画界面，`board.ts` 是不依赖浏览器的逻辑，另有 HTML 和 CSS。
- `src/*.test.ts`、`src/page/*.test.ts`：用 SDK 的假宿主测后台，并测页面逻辑。
- `scripts/build.mjs`：打包后台和页面，生成 `dist/plugin/` 和 ZIP。

## 使用

```sh
git clone https://github.com/flyhero/antumi.git
cp -R antumi/templates/page-plugin my-plugin && cd my-plugin
npm install
npm run check
```

首次安装生成的 package-lock.json 一起提交，CI 用 `npm ci`。在 Antumi「设置 → 插件」打开「开发者模式」，点「加载开发中的插件」选 `dist/plugin/`，侧栏就有「任务一览」。之后改了代码运行 `npm run build`；页面的文件改了，还要用菜单「视图 → 重新加载」重载窗口。

从这里到上架插件市场的完整步骤见[插件开发入门](https://github.com/flyhero/antumi/blob/main/docs/PLUGIN-DEVELOPMENT.md)，页面能做什么、有什么限制见[插件页面](https://github.com/flyhero/antumi/blob/main/docs/PLUGINS.md#插件页面)。

## 改成你自己的

- 改 `manifest.json` 的插件 ID、名称、说明和页面 `label`，以及 `package.json` 的包名；两处版本要相同。`LICENSE` 填上年份和你的名字，或换成你要用的协议。
- 页面 ID（这里是 `tasks`）要和 `src/pages.ts` 里的键一致。
- 要访问外部服务，请求写在后台，并把站点写进 `access.network`。
- 脚本要打包成普通脚本（IIFE）并从外部文件引入，内联脚本和 ES module 不会执行。
- 市场扫描会对页面的 `<script>` 报一条 `package/markup-script`（待人看），属于正常情况。
