# DSH Status Bridge

**DSH session status in your macOS menu bar — plus notifications when a session
needs you.**

The plugin works on its own for basic macOS notifications. The free
[DSH Status app](https://github.com/HAppy-2436/dsh-status/releases/latest) adds the
native menu bar panel, badge, click-to-jump, sounds, and Do Not Disturb.

Notification plugins tell you that a turn ended. DSH Status shows you what is
happening: which sessions are running, which need you, and one click back to the
session.

## Why this one

The difference is the panel, not another banner. DSH Status keeps a native
macOS menu bar view of your sessions: per-session status, a badge for what needs
you, subagents folded under their parent, and a click that opens the session.
The plugin still works without the app — the app is the full experience, not a
prerequisite.

Comparing notification plugins? See
[DSH notifications and status: comparing the options](https://github.com/HAppy-2436/dsh-status/blob/main/docs/notifications.md).

> **Get the full experience:** [Download DSH Status](https://github.com/HAppy-2436/dsh-status/releases/latest).
> The plugin alone sends basic notifications; the app adds the menu bar panel,
> badge, click-to-jump, sounds, and Do Not Disturb.

The plugin has two halves:

| File | Role |
| --- | --- |
| `index.js` | Host bridge: registers the `/dsh-status` routes (state / SSE / commands), listens for `turn/end` to tell completed from stopped turns, reports a Schedule summary for the app's sleep prevention, writes `~/.dsh-status/bridge.json`, sends standalone notifications, and optionally launches the app |
| `client.js` | Client half (runs inside the DSH renderer, no UI): aggregates `uiSession` / `sessions` / `workspaces` state and pushes it to the host; long-polls for `uiWorkspace.openSession` commands |
| `lib/aggregate.js` | Pure functions: state derivation, counting and snapshot validation (shared by the host and the tests) |
| `lib/notify.js` | Pure functions: which session-state transitions deserve a standalone notification |
| `test/` | `node --test` unit tests plus host-route integration tests and a fake-context client test |

## Requirements

- macOS for notifications and for the companion app (the host bridge itself is
  plain Node.js)
- DSH desktop **0.2.2-rc.2** or newer up to the 0.4.x line (verified on
  `0.4.0-rc.1` and earlier on `0.2.3-alpha.2`). 0.2.2-rc.2 changed route
  admission, service-inject checks, and the Session status service; earlier
  0.2.x releases cannot run this plugin.
  0.2.2-rc.2 changed route admission, service-inject checks, and the Session
  status service; earlier 0.2.x releases cannot run this plugin.
- Node.js **>= 20** (bundled with DSH, nothing to install manually)
- The companion app is **optional**: without it the plugin still sends basic
  macOS notifications. Install the [DSH Status app](https://github.com/HAppy-2436/dsh-status/releases)
  for the menu bar panel, click-to-jump, sounds, and Do Not Disturb.

## Install

1. In DSH: sidebar **Plugins** → **Add plugin** → **Install a third-party plugin**
   → enter the package name `dsh-status-bridge` → **Install** → **Enable now**.
   If your registry does not have 0.1.11 or newer, paste the Git URL
   `github:HAppy-2436/dsh-status-bridge` in the same field instead.
2. The plugin writes `~/.dsh-status/bridge.json` and starts sending basic macOS
   notifications for completion, errors, and waiting-for-input events.
3. **Optional:** install the [DSH Status app](https://github.com/HAppy-2436/dsh-status/releases)
   (DMG → drag to `/Applications`). The plugin launches it automatically when it
   finds it; the app takes over notifications and adds the menu bar panel.

If the app was not launched automatically, start it manually once.

## Notifications without the app

When no app is connected, the plugin sends one notification per meaningful
transition:

- a session is **waiting** for your input or approval;
- a turn **completes**;
- a turn **stops with an error**.

It never notifies for a stop you triggered yourself. Notifications use
`terminal-notifier` when it is installed, otherwise `osascript`; click behavior
and sounds are limited without the app. Once the app connects, the plugin keeps
quiet and the app owns notifications. Disable the fallback with
`fallbackNotifications: false`.

## WeChat notifications (optional)

With the official WeChat ClawBot (Tencent iLink Bot API) the bridge can also push
"completed / waiting / stopped" to your phone. This channel is independent of the
menu bar app and of `fallbackNotifications`.

One-time login (macOS; the QR code is rendered with CoreImage):

```bash
# when the plugin is installed in a profile
node ~/.dsh/profiles/desktop/node_modules/dsh-status-bridge/scripts/wechat-login.mjs
# after an npm release
npx --package dsh-status-bridge dsh-status-wechat-login
```

1. A local page opens; scan the QR code with WeChat.
2. Send the bot any message once (for example `hi`) to activate the conversation.
3. Credentials are written to `~/.dsh-status/wechat.json` (mode 0600).

Example message:

```text
✅ 完成 · Fix the login page
dsh-status · 本轮已结束

The login page error is fixed: the root cause was…
```

By default the message includes the **first 1200 characters of the last assistant
reply** (code fences and heading markers stripped). Waiting messages carry the
question text, stopped messages carry the error. Set `config.wechatDetail: false`
to send only the title and status.

Notes:

- This uses the official ClawBot / iLink Bot API, not a personal-WeChat hook.
- A WeChat account may only keep one ClawBot binding; scanning again replaces it.
- The bot must receive one message first, otherwise the service rejects unsolicited
  sends with `ret=-2 prepare failed`. The iLink active session also expires after a
  long idle period. The bridge then shows "waiting for activation" and long-polls once;
  sending the bot any message makes it capture the new context and retry the failed
  notification. App 0.4.6 build 25+ labels the menu item "微信通知（待激活）".
- With App 0.4.6+, the menu bar right-click menu shows a "微信通知" toggle above
  Do Not Disturb. Turn it off there, with `config.wechat: false`, or by deleting
  `~/.dsh-status/wechat.json`. Treat `bot_token` as a credential.

## Commands

- `/dsh-status` — show the bridge version, session counts, whether the menu bar
  app is installed, and the download link. This is also the quickest way to see
  what the plugin is doing when notifications do not arrive.

## Configuration

Override the plugin config from the profile's `cordis.patch.yml`:

```yaml
- id: dsh-status
  config:
    # Optional: explicit app bundle path
    appPath: /Applications/DSH Status.app
    # Send basic macOS notifications when the app is not connected (default true)
    fallbackNotifications: true
    # WeChat notifications: off (enabled by default when ~/.dsh-status/wechat.json exists)
    wechat: false
    # Omit the last assistant text preview (default: include up to 1200 chars)
    wechatDetail: false
```

The app bundle is resolved in this order, and the first existing path is written
into `bridge.json` as `appPath`:

1. `config.appPath`
2. `DSH_STATUS_APP` environment variable
3. `/Applications/DSH Status.app`
4. `~/Applications/DSH Status.app`

Environment variables (development only):

- `DSH_STATUS_DIR` — override the directory holding `bridge.json`
  (default `~/.dsh-status`).

`bridge.json` is versioned (`version: 1`) and contains `pluginVersion`; the app
ignores unknown keys, so plugin and app can be upgraded independently.

## Compatibility

| DSH | Status |
| --- | --- |
| `0.4.0-rc.1` | verified on device with bridge 0.1.19 |
| `0.3.0-rc.2` | verified on device with bridge 0.1.16 (same APIs) |
| `0.2.3-alpha.2` | verified on device |
| `0.2.2-rc.2` – `0.2.2-rc.5` | expected to work (same APIs, not verified on device) |
| older than `0.2.2-rc.2` or `>= 0.5.0-0` | unsupported (declared in `engines.dsh`) |

DSH 0.2.3 made web server admission default to `required`. The bridge therefore
registers its route with `auth: 'anonymous'` and keeps authenticating inside the
handler (loopback `Host` + bearer token for the app, `connection.admit` for the
browser half). Since DSH 0.2.2-rc.2 reads services against the calling fiber's
`inject`, that `admit` call runs inside a child fiber declaring
`connection.authentication`, and the client half injects
`uiSession.sessionStatus` together with the other Session services.
Plugin versions before 0.1.8 miss the anonymous admission or the injection and
appear as "cannot connect" on 0.2.3+.

DSH 0.4 renamed Cordis associated service keys from `.` to `:`, but still
silently normalizes the old `.` keys. Bridge 0.1.18 and later deliberately keep
the old declarations so one release covers DSH 0.2.2-rc.2 through 0.4.x; the keys
will be migrated when DSH removes that compatibility layer.

## Session filtering

Only **top-level** sessions are counted, displayed and notified:

- subagent sessions (`origin === 'subagent'`, or sessions with a parent) are
  listed indented in the panel but never counted in the menu bar icon or
  notifications;
- archived sessions are ignored;
- blank sessions are ignored.

## Titles

Session titles come from the Session `title` projection (list rows may lag or be
empty):

- the client half calls `ctx.sessions.refreshProjections(sessionId)` when a title
  is missing (at most 3 retries per session);
- the host bridge falls back to the live agent's
  `sessionProjections.stateOf(session, 'title')` for running sessions;
- the app shows "Untitled session" when nothing is available.

Subagents usually have no usable `title` projection (since DSH 0.4 their name lives
in the subagent descriptor). Bridge 0.1.19 tries, in order:
`projectionValues.subagent`'s `label` / `name`, then the matching entry in the parent
session's `subagentCatalog` (`label` / `name`), then the list row's `displayTitle`
(DSH's own `title ?? catalog.label ?? id`). Only when none of those exist does it
return an empty string, and the app shows "子智能体".

## Focus-session completion alerts

DSH sets `completionUnread` only when a turn ends outside the main view, so a session that finishes
while you are watching it never produces a "completed"/"stopped" row. The bridge reports it
separately as `notices`:

- the client half includes focused sessions in every snapshot (`focused`, derived from
  `retainedBy.mainView`);
- the host turns their `turn/end` into a `SessionNotice` (kind mapped from the reason) and keeps the
  last 120 s / at most 20 entries;
- **user stop vs error stop**: the abort cause (`turn/end.reason.reason.kind`) is exposed as
  `lastTurn.cancel`. For `user` the host emits no notice/transient row and drops the unread "stopped"
  row, so the app stays silent and the panel/badge show nothing; `error`,
  hook/parent/dispose cancellations still alert;
- the app registers the first frame, then de-duplicates by `id` and shows the usual banner and sound;
- the host also adds a `transient` "completed" row so the icon goes running → completed (badge +1);
  the × in the app's row posts `{type:"dismiss"}` and the host drops it (badge −1); the app's
  right-click "Dismiss All" posts the same command without `sessionId` to clear every row, as does the
  session running/waiting again or the client reporting it unread;
  **bringing DSH back to the foreground also counts as read**: once the main view still holds the
  session and DSH stops reporting it unread, the host clears the transient row after the settle
  window — no need to click the banner or ×. Transient rows live in host memory only.

Requires `dsh-status` **>= 0.4.3**; older apps ignore `notices` / `cancel` and behave as before.
Silencing user-initiated stops requires the app at **>= 0.4.4 build 22**; dropping the "stopped"
row/badge as well requires bridge **>= 0.1.6**; focus-to-read auto-clear requires bridge
**>= 0.1.12** (no app update needed — any app follows the state row disappearing).

## Schedule summary (for sleep prevention)

On every 5-second heartbeat and on `schedule/changed`, the host calls
`ScheduleService.list({ active: true, limit: 1 })` and reports `{ active, nextRunAt? }` in
`BridgeState.schedules`: `active` is the number of enabled scheduled tasks and `nextRunAt` is the
earliest next planned run (epoch ms; omitted when unavailable). Paused and ended tasks do not
count, and the read never activates a session. When DSH has no Schedule service or the read fails,
the field is omitted (the app treats it as unknown).

App **>= 0.4.7 build 28** holds `PreventUserIdleSystemSleep` under "Prevent sleep for scheduled
tasks" only while **plugged in**, `schedules.active > 0`, and `nextRunAt - now <= 24 hours` (an
overdue delivery counts too). Unplugging, pausing/ending the task, or a next run farther than 24
hours away releases it. This only blocks idle system sleep (the screen may still turn off and
lock); the app re-evaluates when a next run enters that window. Closing the lid or manual sleep
still suspends the DSH host, and DSH catches up on missed deliveries after wake. Requires bridge
**>= 0.1.17**; with an older bridge the app switch has no effect.

## Known limitations

- `completionUnread` on the client is renderer-memory state: unread counts reset
  after a DSH restart (same as DSH's own badges).
- With multiple windows/tabs each client pushes its own snapshot; the host keeps
  the last push (single-window assumption).
- The host only sees `turn/end` events that happen after the plugin starts;
  sessions finished before that are treated as completed.

## Development

```bash
export PATH="$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin:$PATH"

npm run check          # node --check index.js client.js lib/aggregate.js
npm test               # node --test test/*.test.mjs (15 tests)
npm pack --dry-run     # inspect the tarball contents
```

A dev harness with a fake host context (no DSH needed) is available:

```bash
DSH_STATUS_DIR=/tmp/dsh-status-dev node test/dev-host.mjs
```

## Protocol

The wire protocol between the plugin and the app is documented in
[docs/protocol.md](docs/protocol.md). Any field change must update that document
first.

## Publishing

From a maintainer machine with npm login:

```bash
npm run check
npm test
npm publish --access public
```

The tag must match `package.json` (`v0.1.11` → `0.1.11`). The optional
`.github/workflows/publish.yml` automates the same steps with npm Trusted
Publishing once its OIDC configuration is enabled; until then, publish locally
and push a matching tag.

## License

MIT — see [LICENSE](LICENSE).
