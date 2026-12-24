# Antumi 每日签到插件模板：示例积分

一个能用的小插件：在底部状态栏和「设置 → 额度」里显示一份积分余额，启用签到后，可以在那里手动领取当天的积分。它访问的是随模板带的模拟服务，不碰任何真实账号。它示范了：

- **额度带上账号**：`quotas.points` 的读数里有 `subject`，Antumi 靠它确认余额和签到是同一个账号的。
- **查询和领取分开**：`checkins.daily.inspect` 只读；`checkins.daily.claim` 才提交，而且最多提交一次。
- **提交前再核对**：`claim` 用要提交的那个令牌先问一遍账号和日期，和 `expectedSubject`、`expectedDay` 对不上就不提交，返回 `failed`。
- **结果不明就说不明**：请求发出后连接断了，返回 `unconfirmed`，不重试。Antumi 当天不会再提交，只会再查。
- **版本范围**：带签到的包，`engines.antumi` 必须从支持签到的版本写起，否则 Antumi 拒绝安装。

访问清单如实写了 `networkFromSettings`：它访问用户在设置里填的服务地址，不访问别的站点。

## 文件

- `manifest.json`：一份额度、一个签到、服务地址和访问令牌两个设置项。
- `src/vendor.ts`：请求服务，把它的回答换成几种明确的结果。
- `src/handlers.ts`：额度、查询和领取。
- `src/handlers.test.ts`：对着模拟服务测额度、查询、领取、换号、跨日、丢失回答和验证码。
- `scripts/mock-vendor.mjs`：模拟服务，数据只在内存里，重开后又是第一天。

## 使用

示例依赖 `@antumi/plugin-sdk` 0.18.0，安装插件需要支持签到且符合 `engines.antumi` 的客户端。当前最低版本暂定为 `0.23.4-beta.3`。在 SDK 发布前，可以从 Antumi 仓库根目录运行 `pnpm verify:plugin-sdk`。它将本地 SDK 打包到临时目录，执行示例的类型检查、模拟服务测试和构建，不依赖 npm 上的 SDK 版本。

SDK 发布后，可单独复制模板开发插件。

```sh
cp -R antumi/templates/checkin-plugin my-plugin && cd my-plugin
npm install
npm run check
```

首次安装生成的 package-lock.json 一起提交，CI 用 `npm ci`。模板自带的 `LICENSE` 是 MIT，填上年份和你的名字，或换成你要用的协议，并同步 `package.json` 的 `license`。`npm run check` 做类型检查、测试和打包，得到 `dist/plugin/` 和带版本号的 ZIP。SDK 的更多说明见 [插件参考](https://github.com/flyhero/antumi/blob/main/docs/PLUGINS.md)。

## 本地试一下

1. 运行 `npm run vendor`，它在 `http://127.0.0.1:8791` 等着，并打印收到的每个请求。
2. 打开「设置 → 插件」，从 `dist/plugin/` 安装，在插件设置里把访问令牌填成 `demo-a`。积分出现在底部状态栏。
3. 打开「设置 → 额度」，在「示例积分」下面点「启用签到」，看过说明后确认。这时只有查询（`GET /me`），没有提交。
4. 点「签到」，终端里出现一次 `POST /checkin`，余额随后变成 1440。
5. 试试别的情况：重开模拟服务（数据回到第一天），领取前运行 `curl -X POST 'http://127.0.0.1:8791/mode?to=lost'`，再签到，提交算数但回答丢了，Antumi 会自己再查一次；`to=captcha` 要求验证，`to=refused` 拒绝，`to=ok` 恢复。Antumi 记得当天提交过，同一账号要到第二天才能再试，换成 `demo-b` 可以接着试。

## 改成你自己的

- 改 `manifest.json` 的插件 ID、名称和版本（`package.json` 的版本要相同），`timeZone` 写服务划分一天所用的时区。
- 把 `src/vendor.ts` 换成你的服务。`subject` 要用服务自己的账号标识，不要用邮箱、昵称或写死的值。
- 站点固定时把它列进 `access.network`，去掉 `networkFromSettings` 和地址设置项。

从开发到上架插件市场的完整步骤见[插件开发入门](https://github.com/flyhero/antumi/blob/main/docs/PLUGIN-DEVELOPMENT.md)。
