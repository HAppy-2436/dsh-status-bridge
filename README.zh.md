# DSH Status Bridge（中文说明）

[English README](README.md)

**把 DSH 会话状态放进 macOS 菜单栏，并在会话需要你时通知你。**

插件不装 App 也能发基础通知；装上免费的
[DSH Status App](https://github.com/HAppy-2436/dsh-status/releases/latest) 后，才有原生
菜单栏面板、角标、点击跳转、提示音与勿扰。

通知插件告诉你「这轮结束了」；DSH Status 告诉你「谁在跑、谁需要你、点一下回到会话」。

## 为什么选它

差异在面板，不是又一个横幅。DSH Status 把会话状态常驻在 macOS 菜单栏：每会话状态、
需要你的角标、子智能体折叠在父行下、点击回到会话。插件本身也能单独用——App 是完整体验，
不是前置条件。

想对比通知方案？见
[DSH 通知与状态：方案对比](https://github.com/HAppy-2436/dsh-status/blob/main/docs/notifications.zh.md)。

> **完整体验：** [下载 DSH Status](https://github.com/HAppy-2436/dsh-status/releases/latest)。
> 插件本身能发基础通知；App 额外提供菜单栏面板、角标、点击跳转、提示音与勿扰。

## 组成

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 桥：注册 `/dsh-status` 路由（状态 / SSE / 命令），监听 `turn/end` 区分「已完成」与「已停止」、给焦点会话补 `notices`，读取定时任务摘要供 App 防睡眠，写 `~/.dsh-status/bridge.json`，发独立通知，可选拉起 App |
| `client.js` | Client 半（DSH 渲染进程内，无 UI）：聚合 `uiSession` / `sessions` / `workspaces` 状态推给 Host；长轮询执行 `uiWorkspace.openSession` |
| `lib/aggregate.js` | 纯函数：状态推导 / 计数 / 快照校验（Host 与测试共用） |
| `lib/notify.js` | 纯函数：哪些状态变化需要发独立通知 |
| `test/` | `node --test` 单元测试 + Host 路由集成测试 + Client 半假 ctx 测试 |

## 前置条件

- macOS（通知与配套 App 都需要；Host 桥本身是纯 Node.js）
- DSH desktop **0.2.2-rc.2** 及以上、直至 0.4.x 系列（已在 `0.4.0-rc.1` 实机验证，
  此前在 `0.2.3-alpha.2` 实测）。0.2.2-rc.2 改了路由准入、服务注入校验与会话状态服务，
  更早的 0.2.x 无法运行本插件。
  0.2.2-rc.2 改了路由准入、服务注入校验与会话状态服务，更早的 0.2.x 无法运行本插件。
- Node.js **>= 20**（DSH 自带，无需手动安装）
- 配套 App **可选**：不装 App 也能收到基础系统通知；装
  [DSH Status App](https://github.com/HAppy-2436/dsh-status/releases) 后才有菜单栏面板、
  点击跳转、声音与勿扰。

## 安装

1. 打开 DSH：左侧边栏 **Plugins** → **Add plugin** → **Install a third-party plugin**
   → 包名输入 `dsh-status-bridge` → **Install** → **Enable now**。
   若 registry 上没有 0.1.11 或更高版本，可在同一输入框改填 Git 地址
   `github:HAppy-2436/dsh-status-bridge`。
2. 插件激活后写 `~/.dsh-status/bridge.json`，开始发完成 / 出错 / 等待输入的 macOS 通知。
3. **可选：** 安装 [DSH Status App](https://github.com/HAppy-2436/dsh-status/releases)
   （DMG 拖到 `/Applications`）。插件发现 App 后会自动拉起；App 接管通知，并增加菜单栏面板。

如果 App 没有被自动拉起：手动启动一次即可。

## 不装 App 时的通知

App 没连上时，插件在每次有意义的状态变化时发一条通知：

- 会话**等待**你输入或审批；
- 一轮对话**完成**；
- 一轮对话**出错停止**。

你自己按停止不会通知。通知优先走 `terminal-notifier`，没装则退到 `osascript`；
没有 App 时点击跳转和提示音受限。App 连上后插件保持安静，由 App 接管通知。
可用 `fallbackNotifications: false` 关闭。

## 微信通知（可选）

配合微信 ClawBot（腾讯 iLink Bot API），任务完成 / 待回答 / 出错停止时也会推到手机微信。
这条通道独立于菜单栏 App：App 在不在都推，也不受 `fallbackNotifications` 影响。

一次性绑定（需要 macOS；二维码用系统 CoreImage 渲染）：

```bash
# 插件已装到 profile 时（把 desktop 换成你的 profile 名）
node ~/.dsh/profiles/desktop/node_modules/dsh-status-bridge/scripts/wechat-login.mjs
# npm 发布后也可以
npx --package dsh-status-bridge dsh-status-wechat-login
```

1. 浏览器会打开一个本机页面，用手机微信扫码；
2. 扫完在微信里给这个 bot 发任意一句话（例如 `hi`）完成激活；
3. 凭据写入 `~/.dsh-status/wechat.json`（0600），之后不需要再登录。

消息示例：

```text
✅ 完成 · 修一下登录页
dsh-status · 本轮已结束

登录页的报错已经修好：根因是……
```

默认会带上**最后一条 assistant 回复的前 1200 字**（去掉代码围栏与标题标记），
「待回答」带问题正文、「出错停止」带错误信息，这样在手机上就能看个大概。
不想要正文预览时设 `config.wechatDetail: false`，只发标题和状态。

说明与限制：

- 微信侧用的是官方 ClawBot / iLink Bot API，不是个人微信协议外挂；
- 一个微信号的 ClawBot 绑定可能只有一份，重复扫码会顶掉上一次授权；
- 首次必须先给 bot 发一条消息，否则服务端会以 `ret=-2 prepare failed` 拒绝主动推送；
- 长时间不聊后 iLink 的活跃会话也会过期（同样返回 `ret=-2`）。桥会进入「待激活」并**自动等你给 bot
  发一句话**（不设固定期限，关微信/重载前一直等），捕获新上下文后补发失败的那条；
  App 0.4.6 build 25+ 的菜单会显示「微信通知（待激活）」；
- 配好之后，菜单栏 App 的右键菜单会在「勿扰模式」上方出现「微信通知」开关（App ≥ 0.4.6）；
- 只想关掉：`config.wechat: false`，删除 `~/.dsh-status/wechat.json`，或用上面的菜单开关；
- `bot_token` 等同凭据，不要提交到仓库或贴到 issue。

## 命令

- `/dsh-status` — 查看桥版本、会话计数、菜单栏 App 是否已安装，以及下载链接。
  收不到通知时，这也是最快的排查入口。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖插件 config：

```yaml
- id: dsh-status
  config:
    # 可选：显式指定 App 路径
    appPath: /Applications/DSH Status.app
    # App 没连上时由插件发基础 macOS 通知（默认 true）
    fallbackNotifications: true
    # 微信通知：关闭（默认只要 ~/.dsh-status/wechat.json 存在就开启）
    wechat: false
    # 微信消息里不带最后一条回复的正文预览（默认带，最长 1200 字）
    wechatDetail: false
```

App 路径按以下顺序探测，把第一个存在的路径写进 `bridge.json` 的 `appPath` 字段：

1. `config.appPath`
2. `DSH_STATUS_APP` 环境变量
3. `/Applications/DSH Status.app`
4. `~/Applications/DSH Status.app`

环境变量（仅开发用）：

- `DSH_STATUS_DIR` — 覆盖 `bridge.json` 所在目录（默认 `~/.dsh-status`）。

`bridge.json` 带版本号（`version: 1`）和 `pluginVersion` 字段；App 端忽略未知键，
因此插件与 App 可以独立升级。

## 兼容性

| DSH | 状态 |
| --- | --- |
| `0.4.0-rc.1` | 桥 0.1.19 实机验证通过 |
| `0.3.0-rc.2` | 桥 0.1.16 实机验证通过（所用 API 相同） |
| `0.2.3-alpha.2` | 实机验证通过 |
| `0.2.2-rc.2` – `0.2.2-rc.5` | 预期可用（API 相同，未实机验证） |
| 低于 `0.2.2-rc.2` 或 `>= 0.5.0-0` | 不支持（见 `engines.dsh`） |

DSH 0.2.3 起 web server 的默认准入变成 `required`。桥因此显式用 `auth: 'anonymous'`
注册路由，并在 handler 内自己鉴权（原生 App 用回环 `Host` + Bearer token，浏览器半用
`connection.admit`）。DSH 0.2.2-rc.2 起服务读取按调用方 fiber 的 `inject` 鉴权，所以
`admit` 放在声明了 `connection.authentication` 的子 fiber 里调用，Client 半的 `inject`
里则声明 `uiSession.sessionStatus`。0.1.8 之前的版本缺匿名准入或服务注入，在 0.2.3+ 上
会表现为「连接不上」或「连上但没有会话行」。

DSH 0.4 把 Cordis 关联服务键名从 `.` 改为 `:`，但目前仍会静默规范化旧的 `.` 键名。
桥 0.1.18 起刻意保留旧声明，让同一个版本覆盖 DSH 0.2.2-rc.2 到 0.4.x；等 DSH 移除这层
兼容后再迁移。

## 会话过滤

统计只包含**顶层会话**，以下不计入（不显示、不进圆环、不发通知）：

- **子智能体会话**：`origin === 'subagent'` 或带父会话（`parentId` / `parentSessionId`）；
  面板里缩进显示，点击打开父会话；
- 已归档会话；
- 空白会话（`blank === true`）。

## 标题从哪里来

会话标题来自 Session 的 `title` 投影（列表行可能滞后/为空）：

- Client 半发现标题为空时，主动调用 `ctx.sessions.refreshProjections(sessionId)`（每会话最多重试 3 次）；
- Host 桥对**运行中会话**额外用 live Agent 的 `sessionProjections.stateOf(session, 'title')` 兜底；
- 仍拿不到时 App 显示「未命名会话」。

子智能体通常没有可用的 `title` 投影（DSH 0.4 起名称放在子智能体的 descriptor 里）。桥 0.1.19
会依次尝试：`projectionValues.subagent` 的 `label` / `name` → 父会话 `subagentCatalog` 中对应条目的
`label` / `name` → 列表行的 `displayTitle`（DSH 自己用 `title ?? catalog.label ?? id` 算出的显示标题）。
这些都没有时才返回空串，由 App 显示「子智能体」。

## 焦点会话的完成提醒

DSH 的 `completionUnread` 只在「跑完时不在主视图」才置位，所以正在看的会话跑完不会有
「已完成 / 已停止」行。桥为此单独补一条 `notices`：

- Client 半在每次快照里带上焦点会话（`focused`，取自 `retainedBy.mainView`）；
- Host 收到这些会话的 `turn/end` 时生成 `SessionNotice`（`kind` 由原因映射），保留 120s / 最多 20 条；
- **区分主动停止与出错停止**：`aborted` 的取消来源（`turn/end.reason.reason.kind`）写进
  `lastTurn.cancel`。`user` 表示用户自己按了停止：Host 不生成 notice / 临时行，并丢弃该会话的
  unread 状态行，所以 App 不弹横幅/提示音、面板不出现「已停止」行、角标不增加；
  `error`、被 hook/parent/dispose 打断等来源仍照常提醒；
- App 首帧只登记、之后按 `id` 去重，照常弹横幅与提示音；
- 同时补一条 `transient` 的「已完成」行：图标走「运行中 → 已完成」、角标 +1；
  App 行尾的 × 会 `POST /command {type:"dismiss"}` 让 Host 删掉它（角标 -1），右键菜单「全部忽略」发不带
  `sessionId` 的同一条命令清掉全部，
  该会话重新运行/待回答或 Client 报了未读时也会自动删；
  **把 DSH 切回前台（主视图仍开着该会话）也算已读**：DSH 不再报它未读后，Host 会在 settle 窗口后
  自动删掉临时行，不用再点通知或 ×。临时行只在 Host 内存里。

需要 App 侧 `dsh-status` **≥ 0.4.3** 才会显示；旧 App 忽略 `notices` / `cancel`，行为不变。
按 `cancel` 静音提醒需要 App **≥ 0.4.4 build 22**；丢弃「已停止」行/角标需要桥 **≥ 0.1.6**；
「切回 DSH = 已读」的自动清理需要桥 **≥ 0.1.12**（App 不用更新，收到行消失后的状态即可）。

## 定时任务摘要（防睡眠用）

Host 每 5 秒（心跳）以及收到 `schedule/changed` 事件时调用
`ScheduleService.list({ active: true, limit: 1 })`，在 `BridgeState.schedules` 里上报
`{ active, nextRunAt? }`：`active` 是已开启的定时任务数，`nextRunAt` 是最早的下次计划运行时间
（epoch ms；没有有效时间时省略）。暂停/已结束的任务不计入，读取不会激活任何会话。
DSH 没有 Schedule 服务或读取失败时省略 `schedules` 字段（App 视为未知）。

App **≥ 0.4.7 build 28** 在用户打开「设置 → 后台 → 定时任务时阻止睡眠」后，仅在**插电**、
`schedules.active > 0` 且 `nextRunAt - now ≤ 24 小时`（已到期等待投递也算）时保持
`PreventUserIdleSystemSleep` 断言；拔电、暂停/结束或下次运行在 24 小时以外时释放。这只让 Mac
不因闲置而睡眠（屏幕仍可关闭、锁屏）；下次运行从 24 小时外进入窗口时 App 到点重判。
合盖或手动睡眠仍会中断 DSH 宿主，唤醒后由 DSH 按自身规则补投递。需要桥 **≥ 0.1.17**；
旧桥不下发 `schedules` 时 App 的该开关不生效（但不会有副作用）。

## 已知限制

- Client 侧 `completionUnread` 是渲染进程内存态：DSH 重启后未读归零（与 DSH 自带提醒一致）。
- 多窗口/多标签时各 Client 各自上报，Host 取最后一次推送（单窗口假设）。
- Host 只能看到插件启动后的 `turn/end`；启动前已结束的会话按「已完成」处理。

## 开发 / 测试

```bash
export PATH="$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin:$PATH"

npm run check          # node --check index.js client.js lib/aggregate.js
npm test               # node --test test/*.test.mjs（15 个测试）
npm pack --dry-run     # 检查 npm 包内容
```

开发用 Host 桥 harness（不启动 DSH，用假 ctx）：

```bash
DSH_STATUS_DIR=/tmp/dsh-status-dev node test/dev-host.mjs
```

## 协议

插件与 App 之间的通信协议见 [docs/protocol.md](docs/protocol.md)，
任何字段变更必须先改协议文档。

## 发布

维护者在本机登录 npm 后：

```bash
npm run check
npm test
npm publish --access public
```

tag 必须与 `package.json` 版本一致（`v0.1.11` → `0.1.11`）。`.github/workflows/publish.yml`
是可选自动化：在 npm Trusted Publishing 配置启用后，推 tag 即可自动发布；在那之前先本机
发布，再推同名 tag。

## 许可证

MIT，见 [LICENSE](LICENSE)。
