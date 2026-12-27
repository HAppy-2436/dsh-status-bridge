import { randomBytes } from 'node:crypto'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  abortCauseOf,
  buildBridgeState,
  createNotice,
  emptyBridgeState,
  normalizeClientSnapshot,
  noticeStatusFor,
  pruneNotices,
  summarizeSchedules,
} from './lib/aggregate.js'
import { planNotifications } from './lib/notify.js'
import {
  buildWechatSendBody,
  describeWechatFailure,
  extractAssistantText,
  formatWechatMessage,
  isWechatSendOk,
  normalizeWechatCreds,
  wechatDedupeKey,
} from './lib/wechat.js'

/**
 * DSH Status 桥（Host 薄桥）：
 *   - 原生 App：GET /state、GET /stream(SSE)、POST /command（Bearer token）
 *   - Client 半：POST /client/state、GET /client/commands（浏览器同源鉴权）
 * 协议见 docs/protocol.md。
 */

const PLUGIN_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

const DEFAULT_APP_PATHS = [
  '/Applications/DSH Status.app',
  path.join(homedir(), 'Applications', 'DSH Status.app'),
]
const APP_URL = 'https://github.com/HAppy-2436/dsh-status/releases/latest'

export const inject = ['webServer', 'connection']

const PREFIX = '/dsh-status'
const CLIENT_POLL_TIMEOUT_MS = 25_000
/** turn/end 之后的这段时间内，客户端可能还有在途的旧快照（running=true），不能据此清临时行。 */
const SETTLE_MS = 3_000
const HEARTBEAT_MS = 5_000

export function apply(ctx, config = {}) {
  const bridgeDir = process.env.DSH_STATUS_DIR || path.join(homedir(), '.dsh-status')
  // 测试可以缩短 settle 窗口；正式运行固定 3s。
  const settleMs = Number.isFinite(config?.settleMs) ? Math.max(0, config.settleMs) : SETTLE_MS
  const bridgeFile = path.join(bridgeDir, 'bridge.json')
  const token = randomBytes(32).toString('hex')
  const startedAt = Date.now()
  // DSH 0.2.2-rc.2 起，服务读取按「调用方 fiber 的 inject」鉴权：Connection.admit 内部要读
  // connection.authentication，直接调用会抛 `cannot get property "connection.authentication"
  // without inject`，浏览器半的请求全部 401。把这次调用放进声明了该服务的子 fiber；
  // 老版本（没有这个服务）子 fiber 保持 pending，回退到直接调用。
  let admitBrowserRequest = (request) => ctx.connection.admit(request)

  const hostAgents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
  const hostProjections = typeof ctx.get === 'function' ? ctx.get('sessionProjections') : undefined
  const lastTurn = new Map() // sessionId -> { kind, at }
  const sinceCache = new Map() // sessionId -> { status, since }
  let focusedSessions = new Map() // sessionId -> { title, workspaceId, workspaceTitle }（DSH 主视图）
  let notices = [] // 焦点会话跑完的一次性通知，短时间内保留给 App 去重
  const focusedCompletions = new Map() // sessionId -> { kind, at, title, workspaceId, workspaceTitle }
  const sseClients = new Set()
  const commandQueue = []
  const commandWaiters = new Set()

  let snapshot = null
  let lastPushAt = null
  let disposed = false
  let heartbeatTimer = null
  let appLaunchTimer = null
  let focusPruneTimer = null
  let scheduleSummary = null
  let scheduleRefreshRunning = false
  let scheduleRefreshAgain = false

  const origin = ctx.webServer.getOrigin ? ctx.webServer.getOrigin() : `http://127.0.0.1:${ctx.webServer.port}`
  const port = ctx.webServer.port
  const appPath = resolveAppPath(config?.appPath)
  const commands = typeof ctx.get === 'function' ? ctx.get('commands') : undefined
  // 独立可用：App 没连上时，插件自己发基础 macOS 通知；App 连上后由 App 接管（更丰富的
  // 面板/跳转/声音/勿扰）。非 macOS 或显式关闭时不发。
  const fallbackNotifications = config?.fallbackNotifications !== false && process.platform === 'darwin'
  const APP_GRACE_MS = 10_000
  let lastAppSeenAt = 0
  let observedStatuses = new Map()

  // 微信通知（可选）：~/.dsh-status/wechat.json 存在才启用，由 scripts/wechat-login.mjs 写入。
  // 它是独立于 App 的第二通道，不影响「App 连上后插件保持安静」的 macOS 通知约定。
  const wechatFile = path.join(bridgeDir, 'wechat.json')
  const wechatDetail = config?.wechatDetail !== false
  // 每条通知带上「最后一条 assistant 文本」，用户不用切回 DSH 就能看到结果；
  // turn/start 会清掉上一轮的缓存，避免出错回合把上一轮的回答当成这一轮的。
  const lastAssistantText = new Map() // sessionId -> text（最多 8k 字符）
  const lastTurnError = new Map() // sessionId -> turn/end 的 error.message
  const wechat = {
    creds: null,
    loaded: false,
    observed: new Map(), // 独立的状态基线，避免和 fallback 通知互相吞事件
    queue: [],
    sentKeys: new Map(),
    timer: null,
    sending: false,
    lastError: null,
    lastSentAt: 0,
    pausedUntil: 0,
    // 重新打开的时间点：早于它完成的回合不再补发（关闭期间攒下的事件不重放）。
    enabledSince: 0,
    // iLink 活跃会话过期后进入待激活：只保留最后一条待重试消息，并长轮询等下一条入站。
    needsActivation: false,
    pending: null,
    activation: null,
    uin: randomBytes(4).toString('base64'),
  }

  function wechatAllowed() {
    if (config?.wechat === false) return false
    return wechat.creds != null || existsSync(wechatFile)
  }

  function wechatCredsNow() {
    if (config?.wechat === false) return null
    if (wechat.creds) return wechat.creds
    // 登录脚本可能在插件启动之后才写文件：每次事件都重试读一次，读不到就静默跳过。
    let raw
    try {
      raw = JSON.parse(readFileSync(wechatFile, 'utf8'))
    } catch {
      return null
    }
    wechat.creds = normalizeWechatCreds(raw)
    if (wechat.creds) {
      console.info(`[dsh-status] wechat notifications enabled (${wechat.creds.botId || 'bot'})`)
    }
    return wechat.creds
  }

  function wechatState() {
    if (!wechat.creds && !existsSync(wechatFile)) {
      return { configured: false, enabled: false, needsActivation: false }
    }
    const creds = wechatCredsNow()
    if (!creds) return { configured: false, enabled: false, needsActivation: false }
    return {
      configured: true,
      enabled: creds.enabled !== false,
      needsActivation: wechat.needsActivation,
    }
  }

  function setWechatEnabled(enabled) {
    if (!wechat.creds) return false
    wechat.creds = { ...wechat.creds, enabled }
    if (enabled) wechat.enabledSince = Date.now()
    if (!enabled) {
      if (wechat.timer) {
        clearTimeout(wechat.timer)
        wechat.timer = null
      }
      wechat.queue.length = 0
      wechat.pending = null
      wechat.needsActivation = false
      if (wechat.activation) {
        wechat.activation.abort()
        wechat.activation = null
      }
    }
    try {
      const raw = JSON.parse(readFileSync(wechatFile, 'utf8'))
      raw.enabled = enabled
      const temporary = `${wechatFile}.tmp`
      writeFileSync(temporary, JSON.stringify(raw, null, 2), { mode: 0o600 })
      chmodSync(temporary, 0o600)
      renameSync(temporary, wechatFile)
    } catch (error) {
      console.warn('[dsh-status] 保存微信通知开关失败：', error?.message ?? error)
    }
    broadcastState()
    return true
  }

  function wechatPaused() {
    return Date.now() < wechat.pausedUntil
  }

  function scheduleWechatFlush(delay = 0) {
    if (disposed || wechat.timer || wechat.sending || wechat.queue.length === 0) return
    const wait = Math.max(delay, wechat.pausedUntil - Date.now(), 0)
    wechat.timer = setTimeout(() => {
      wechat.timer = null
      void flushWechat()
    }, wait)
  }

  function enqueueWechat(text, key, at) {
    const creds = wechatCredsNow()
    if (!text || !creds || creds.enabled === false) return
    if (typeof at === 'number' && at < wechat.enabledSince) return
    if (wechat.needsActivation) {
      // 待激活期间只保留最后一条：恢复后补发它，不补发更早的积压。
      wechat.pending = { text, at: typeof at === 'number' ? at : Date.now() }
      return
    }
    const now = Date.now()
    for (const [sentKey, at] of wechat.sentKeys) {
      if (now - at > 120_000) wechat.sentKeys.delete(sentKey)
    }
    if (key) {
      const at = wechat.sentKeys.get(key)
      if (at && now - at < 60_000) return
      wechat.sentKeys.set(key, now)
    }
    wechat.queue.push({ text, at: typeof at === 'number' ? at : Date.now() })
    if (wechat.queue.length > 20) wechat.queue.splice(0, wechat.queue.length - 20)
    scheduleWechatFlush()
  }

  async function postWechat(creds, text, contextToken) {
    const body = buildWechatSendBody({
      toUserId: creds.toUserId,
      text,
      contextToken,
      clientId: randomBytes(16).toString('hex'),
    })
    const response = await fetch(`${creds.baseurl}/ilink/bot/sendmessage`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        AuthorizationType: 'ilink_bot_token',
        Authorization: `Bearer ${creds.botToken}`,
        'X-WECHAT-UIN': wechat.uin,
        'iLink-App-Id': 'bot',
        'iLink-App-ClientVersion': '196609',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
    const raw = await response.text()
    let parsed = null
    try { parsed = JSON.parse(raw) } catch {}
    return { http: response.status, body: parsed, raw: raw.slice(0, 200) }
  }

  async function deliverWechat(creds, text) {
    // 优先带 context_token（锁定会话）；它过期时再按「最近活跃会话」补发一次。
    if (creds.contextToken) {
      const first = await postWechat(creds, text, creds.contextToken)
      if (isWechatSendOk(first.http, first.body)) return first
      const second = await postWechat(creds, text, '')
      if (isWechatSendOk(second.http, second.body)) return second
      throw wechatFailure(second)
    }
    const result = await postWechat(creds, text, '')
    if (isWechatSendOk(result.http, result.body)) return result
    throw wechatFailure(result)
  }

  function wechatFailure(result) {
    const error = new Error(describeWechatFailure(result))
    error.code = typeof result?.body?.ret === 'number' ? result.body.ret : result?.body?.errcode
    return error
  }

  async function flushWechat() {
    if (disposed || wechat.sending) return
    const creds = wechatCredsNow()
    const item = wechat.queue.shift()
    const text = item?.text
    if (!creds || !text) return
    wechat.sending = true
    try {
      await deliverWechat(creds, text)
      wechat.lastSentAt = Date.now()
      wechat.lastError = null
    } catch (error) {
      const message = String(error?.message ?? error)
      wechat.lastError = { at: Date.now(), message }
      if (error?.code === -2 || error?.code === -14) {
        // iLink 的活跃会话过期：进入待激活，只留最后一条消息，长轮询等你给 bot 发一句话。
        wechat.needsActivation = true
        wechat.pending = { text, at: item?.at ?? Date.now() }
        wechat.queue.length = 0
        startWechatActivation()
        broadcastState()
      } else {
        // 其它失败不刷屏：停 5 分钟（网络/鉴权问题重试也没用）。
        wechat.pausedUntil = Date.now() + 5 * 60_000
        wechat.queue.length = 0
      }
      console.warn(`[dsh-status] 微信通知发送失败：${message}`)
    } finally {
      wechat.sending = false
      if (wechat.queue.length > 0 && !wechatPaused()) scheduleWechatFlush(2_500)
    }
  }

  function persistWechatContext(token) {
    try {
      const raw = JSON.parse(readFileSync(wechatFile, 'utf8'))
      raw.contextToken = token
      raw.contextAt = Date.now()
      const temporary = `${wechatFile}.tmp`
      writeFileSync(temporary, JSON.stringify(raw, null, 2), { mode: 0o600 })
      chmodSync(temporary, 0o600)
      renameSync(temporary, wechatFile)
    } catch (error) {
      console.warn('[dsh-status] 保存微信上下文失败：', error?.message ?? error)
    }
  }

  /**
   * 待激活：iLink 的活跃会话过期后，主动发送会被 `ret=-2 prepare failed` 拒绝。
   * 这里只做一次 getupdates 长轮询（不是常驻）：用户给 bot 发任意消息 → 捕获新的
   * `context_token` → 持久化 → 把失败的那条消息补发出去 → 回到正常。
   * 这条长轮询不设固定期限：撤销（关微信/卸载/重载）前一直等你。
   */
  function startWechatActivation() {
    if (disposed || wechat.activation || !wechat.creds) return
    const controller = new AbortController()
    wechat.activation = controller
    const botToken = wechat.creds.botToken
    const baseurl = wechat.creds.baseurl
    console.info('[dsh-status] 微信待激活：等待给 bot 发消息…')
    ;(async () => {
      let buf = ''
      let errorDelay = 2_000
      // 不设固定期限：只有关闭微信、卸载/重载插件或捕获到入站消息才结束。
      while (!disposed && !controller.signal.aborted) {
        let body
        try {
          const response = await fetch(`${baseurl}/ilink/bot/getupdates`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              AuthorizationType: 'ilink_bot_token',
              Authorization: `Bearer ${botToken}`,
              'X-WECHAT-UIN': wechat.uin,
              'iLink-App-Id': 'bot',
              'iLink-App-ClientVersion': '196609',
            },
            body: JSON.stringify({
              get_updates_buf: buf,
              base_info: { channel_version: '3.0.1', bot_agent: 'openclaw-weixin' },
            }),
            signal: AbortSignal.timeout(45_000),
          })
          body = await response.json()
        } catch {
          if (!controller.signal.aborted) {
            await new Promise((resolve) => setTimeout(resolve, errorDelay))
            errorDelay = Math.min(errorDelay * 2, 30_000)
          }
          continue
        }
        errorDelay = 2_000
        if (controller.signal.aborted) return
        if (typeof body?.get_updates_buf === 'string' && body.get_updates_buf !== '') {
          buf = body.get_updates_buf
        }
        for (const message of Array.isArray(body?.msgs) ? body.msgs : []) {
          const token = message?.context_token
          if (typeof token !== 'string' || token === '') continue
          wechat.creds = { ...wechat.creds, contextToken: token }
          persistWechatContext(token)
          wechat.needsActivation = false
          const pending = wechat.pending
          wechat.pending = null
          wechat.activation = null
          controller.abort()
          if (pending) {
            wechat.queue.push({ text: pending.text, at: pending.at })
            scheduleWechatFlush()
          }
          broadcastState()
          console.info('[dsh-status] 微信通知已重新激活')
          return
        }
      }
      wechat.activation = null
    })().catch((error) => {
      wechat.activation = null
      console.warn('[dsh-status] 微信待激活轮询异常：', error?.message ?? error)
    })
  }

  function maybeNotifyWechat(state) {
    const creds = wechatCredsNow()
    if (!creds) return
    const { events, next } = planNotifications(wechat.observed, state.sessions)
    wechat.observed = next
    // 关闭时仍推进基线：重新打开后不应该补发关闭期间攒下的事件。
    if (creds.enabled === false) return
    for (const event of events) {
      const session = state.sessions.find((entry) => entry.id === event.id)
      // 关闭期间完成、重新打开后才出现在派生行里的回合不应补发；waiting 用 since，
      // completed/stopped 用 lastTurn.at（临时行的 since 可能是后来补行的时间）。
      const eventAt = event.status === 'waiting' ? session?.since : session?.lastTurn?.at
      const text = formatWechatMessage({
        status: event.status,
        title: event.title,
        project: session?.workspaceTitle,
        pending: session?.pending?.summary,
        detail: wechatDetail ? lastAssistantText.get(event.id) : '',
        error: lastTurnError.get(event.id),
      })
      enqueueWechat(text, wechatDedupeKey(event.id, event.status), eventAt)
    }
  }

  // ---------- bridge.json ----------

  function bridgeInfo() {
    return {
      version: 1,
      pluginVersion: PLUGIN_VERSION,
      port,
      origin,
      token,
      pid: process.pid,
      startedAt,
      ...(appPath ? { appPath } : {}),
    }
  }

  function writeBridgeFile() {
    try {
      mkdirSync(bridgeDir, { recursive: true, mode: 0o700 })
      // 目录已存在时 mkdirSync 的 mode 不生效，显式收紧到 0700
      try { chmodSync(bridgeDir, 0o700) } catch {}
      const temporary = `${bridgeFile}.tmp`
      writeFileSync(temporary, JSON.stringify(bridgeInfo(), null, 2), { mode: 0o600 })
      renameSync(temporary, bridgeFile)
    } catch (error) {
      console.warn('[dsh-status] 写入 bridge.json 失败：', error)
    }
  }

  function removeBridgeFile() {
    try {
      rmSync(bridgeFile, { force: true })
    } catch {}
  }

  // ---------- 状态 ----------

  // 运行中的会话在 Host 侧有 live Agent，可直接读 title 投影补齐标题
  function withHostTitles(entries) {
    if (!Array.isArray(entries) || !hostAgents || !hostProjections) return entries
    return entries.map((entry) => {
      if (typeof entry.title === 'string' && entry.title.trim() !== '') return entry
      try {
        const session = hostAgents.get(entry.id)?.session
        const title = session ? hostProjections.stateOf(session, 'title') : undefined
        if (typeof title === 'string' && title.trim() !== '') return { ...entry, title }
      } catch {}
      return entry
    })
  }

  function transientSessions() {
    return [...focusedCompletions.entries()].map(([id, entry]) => ({ id, ...entry }))
  }

  // 定时任务（Schedule）摘要：给 App 判断「有已开启的任务在等待」时是否阻止闲置睡眠。
  // schedule 是可选服务（不是所有 DSH 版本 / profile 都有），懒读取，读不到就不下发该字段。
  function scheduleService() {
    if (typeof ctx.get !== 'function') return undefined
    const service = ctx.get('schedule')
    return service && typeof service.list === 'function' ? service : undefined
  }

  function applyScheduleSummary(next) {
    const changed = JSON.stringify(next) !== JSON.stringify(scheduleSummary)
    scheduleSummary = next
    if (changed) broadcastState()
  }

  async function refreshScheduleSummary() {
    if (disposed) return
    const schedule = scheduleService()
    if (!schedule) {
      applyScheduleSummary(null)
      return
    }
    if (scheduleRefreshRunning) {
      scheduleRefreshAgain = true
      return
    }
    scheduleRefreshRunning = true
    try {
      // 只读第一页第一条：total 是已开启任务数，items[0] 是最早的下次运行时间。
      const result = await schedule.list({ active: true, limit: 1 })
      if (!disposed) applyScheduleSummary(summarizeSchedules(result))
    } catch (error) {
      // 读取失败按「未知」处理（App 不会为此保持唤醒），不打断桥的其他功能。
      if (!disposed) applyScheduleSummary(null)
      console.warn('[dsh-status] 读取定时任务失败：', error)
    } finally {
      scheduleRefreshRunning = false
      if (scheduleRefreshAgain && !disposed) {
        scheduleRefreshAgain = false
        void refreshScheduleSummary()
      }
    }
  }

  function currentState() {
    const enriched = snapshot ? { ...snapshot, sessions: withHostTitles(snapshot.sessions) } : null
    const state = buildBridgeState({
      snapshot: enriched,
      lastTurn,
      sinceCache,
      notices,
      transientSessions: transientSessions(),
      dsh: { pid: process.pid },
      connected: snapshot != null,
      schedules: scheduleSummary,
      lastPushAt,
      now: Date.now(),
    })
    // 协议 v1 增量：旧 App 忽略该字段；旧 Host 不下发时 App 按未配置处理。
    state.wechat = wechatState()
    return state
  }

  function statusReport() {
    const state = currentState()
    const counts = state.counts
    const lines = [
      `DSH Status bridge ${PLUGIN_VERSION}`,
      `Sessions: ${counts.running} running, ${counts.waiting} waiting, ${counts.completed} completed, ${counts.stopped} stopped`,
      appPath
        ? `Menu bar app: installed (${appPath})`
        : 'Menu bar app: not installed — basic notifications are active.',
    ]
    if (!appPath) lines.push(`Optional menu bar panel: ${APP_URL}`)
    const wechatCreds = wechatCredsNow()
    if (wechat.needsActivation) {
      lines.push('WeChat: waiting for activation (send the bot a message)')
    } else if (wechat.lastError) {
      lines.push(`WeChat: last send failed (${wechat.lastError.message})`)
    } else if (wechatCreds) {
      const suffix = wechatCreds.enabled === false ? 'configured, disabled' : 'ready'
      lines.push(`WeChat: ${suffix}${wechatCreds.botId ? ` (${wechatCreds.botId})` : ''}`)
    } else {
      lines.push('WeChat: not configured (run dsh-status-wechat-login once)')
    }
    if (!state.client.connected) lines.push('DSH client snapshot: not connected yet.')
    return lines.join('\n')
  }

  function maybeNotifyFallback(state) {
    if (!fallbackNotifications) return
    const { events, next } = planNotifications(observedStatuses, state.sessions)
    observedStatuses = next
    // App 正在收听（或刚断开不到 10s）：把状态记下但不重复弹，避免 App 和插件各弹一次。
    if (sseClients.size > 0) return
    if (Date.now() - lastAppSeenAt < APP_GRACE_MS) return
    for (const event of events) notifyMac(event)
  }

  function broadcastState() {
    // 微信通知要在没有 App / 关掉 macOS fallback 时也独立成立。
    if (sseClients.size === 0 && !fallbackNotifications && !wechatAllowed()) return
    const state = currentState()
    maybeNotifyFallback(state)
    maybeNotifyWechat(state)
    if (sseClients.size === 0) return
    const payload = `event: state\ndata: ${JSON.stringify(state)}\n\n`
    for (const response of sseClients) {
      try {
        response.write(payload)
      } catch {
        sseClients.delete(response)
      }
    }
  }

  function onSessionEvent(session, event) {
    if (disposed || !session || !event) return
    // 新回合开始：上一轮的正文/错误不能带到这一轮（尤其是这一轮出错、没有新正文时）。
    if (event.type === 'turn/start') {
      lastAssistantText.delete(session.id)
      lastTurnError.delete(session.id)
      return
    }
    if (event.type === 'assistant/message') {
      const text = extractAssistantText(event.data?.message)
      if (text !== '') {
        lastAssistantText.delete(session.id)
        lastAssistantText.set(session.id, text.slice(0, 8_000))
        if (lastAssistantText.size > 500) {
          lastAssistantText.delete(lastAssistantText.keys().next().value)
        }
      }
      return
    }
    if (event.type !== 'turn/end') return
    const reason = event.data?.reason
    const kind = reason?.kind ?? 'completed'
    const cancel = abortCauseOf(reason)
    const userStop = kind === 'aborted' && cancel === 'user'
    const at = Date.now()
    const detail = wechatDetail ? (lastAssistantText.get(session.id) ?? '') : ''
    const error = typeof reason?.error?.message === 'string' ? reason.error.message : ''
    if (error !== '') {
      lastTurnError.set(session.id, error)
      if (lastTurnError.size > 500) lastTurnError.delete(lastTurnError.keys().next().value)
    } else {
      lastTurnError.delete(session.id)
    }
    lastTurn.set(session.id, { kind, ...(cancel ? { cancel } : {}), at })
    // 焦点会话跑完：DSH 不置 completionUnread（用户正看着它），桥按 turn/end 补一条通知，
    // 不产生状态行、不计入 counts / 角标。见 docs/protocol.md §2「notices」。
    // 用户自己按停止：通知、临时行、状态行都不留（他按下停止时正看着这个会话），
    // 由 statusOf 的 cancel=user 分支把可能出现的 unread 行一并丢掉。
    const focus = focusedSessions.get(session.id)
    if (userStop) {
      // 用户主动停止：清掉上一轮可能残留的临时「已完成」行，且不生成新 notice / 临时行。
      focusedCompletions.delete(session.id)
    } else if (focus) {
      const noticeStatus = noticeStatusFor(kind)
      focusedCompletions.set(session.id, {
        kind: noticeStatus,
        at,
        title: focus.title,
        workspaceId: focus.workspaceId,
        workspaceTitle: focus.workspaceTitle,
      })
      notices = pruneNotices([
        createNotice({
          sessionId: session.id,
          kind,
          cancel,
          at,
          title: focus.title,
          workspaceId: focus.workspaceId,
          workspaceTitle: focus.workspaceTitle,
        }),
        ...notices,
      ])
      // 焦点会话跑完没有状态行，这条 notice 是唯一的完成信号；微信通道单独推一次。
      // 同一会话的 completed/stopped 在 60s 内只推一条（与状态迁移通道共用去重键）。
      enqueueWechat(
        formatWechatMessage({
          status: noticeStatus,
          title: focus.title,
          project: focus.workspaceTitle,
          detail,
          error,
        }),
        wechatDedupeKey(session.id, noticeStatus),
        at,
      )
    }
    broadcastState()
  }

  // ---------- 焦点会话「已读」清理 ----------

  /**
   * 最新 Client 快照里，某个临时完成行的状态：
   *   - `stale`：快照早于 turn/end，不能据此判断；
   *   - `active`：仍在运行 / 等回答 / 未读（用户还没回到这个会话）；
   *   - `read`：DSH 已把它当作已读（主视图获得焦点、会话不再上报 unread），可以删临时行；
   *   - `settling`：看起来已读，但快照在 turn/end 后 settle 窗口内，先等一拍（可能有在途旧快照）；
   *   - `none`：没有这个临时行，或它已不在 DSH 主视图里。
   */
  function focusedCompletionReadState(id) {
    const done = focusedCompletions.get(id)
    if (!done || !snapshot || !focusedSessions.has(id)) return 'none'
    const sentAt = typeof snapshot.sentAt === 'number' ? snapshot.sentAt : 0
    if (sentAt <= done.at) return 'stale'
    const entry = (snapshot.sessions ?? []).find((session) => session.id === id)
    if (entry && (entry.running || entry.pending || entry.unread)) return 'active'
    return sentAt > done.at + settleMs ? 'read' : 'settling'
  }

  /** 删掉已被 DSH 读掉的焦点临时行；`allowSettling` 只给 settle 定时器用。 */
  function pruneReadFocusedCompletions({ allowSettling = false } = {}) {
    let changed = false
    for (const id of [...focusedCompletions.keys()]) {
      const state = focusedCompletionReadState(id)
      if (state !== 'read' && !(allowSettling && state === 'settling')) continue
      focusedCompletions.delete(id)
      changed = true
    }
    return changed
  }

  /**
   * `settling` 的快照先不急着删：turn/end 后 3s 内可能还有在途旧快照（还写着 running）。
   * 到点后若最新快照仍是「已读」，说明用户把 DSH 切回了前台且该会话开着——按微信式
   * 语义视为已读，临时行和角标一起清掉。之后如果状态又变（新回合 / 未读），新快照会
   * 取消或重排这个定时器。
   */
  function scheduleFocusedCompletionPrune() {
    if (focusPruneTimer) {
      clearTimeout(focusPruneTimer)
      focusPruneTimer = null
    }
    if (!snapshot || focusedCompletions.size === 0) return
    let nextDue = Infinity
    for (const id of focusedCompletions.keys()) {
      if (focusedCompletionReadState(id) !== 'settling') continue
      nextDue = Math.min(nextDue, focusedCompletions.get(id).at + settleMs)
    }
    if (!Number.isFinite(nextDue)) return
    focusPruneTimer = setTimeout(() => {
      focusPruneTimer = null
      if (pruneReadFocusedCompletions({ allowSettling: true })) broadcastState()
      scheduleFocusedCompletionPrune()
    }, Math.max(0, nextDue - Date.now()) + 100)
  }

  // ---------- 命令 ----------

  function enqueueCommand(input) {
    const command = {
      type: input.type,
      sessionId: input.sessionId,
      requestId: randomBytes(6).toString('hex'),
    }
    const waiter = commandWaiters.values().next().value
    if (waiter) {
      commandWaiters.delete(waiter)
      clearTimeout(waiter.timer)
      respondJson(waiter.response, 200, { commands: [command] })
    } else {
      commandQueue.push(command)
      if (commandQueue.length > 50) commandQueue.shift()
    }
    return command.requestId
  }

  function handleClientCommands(response) {
    if (commandQueue.length > 0) {
      respondJson(response, 200, { commands: commandQueue.splice(0, commandQueue.length) })
      return
    }
    const waiter = { response, timer: null }
    waiter.timer = setTimeout(() => {
      commandWaiters.delete(waiter)
      respondJson(response, 200, { commands: [] })
    }, CLIENT_POLL_TIMEOUT_MS)
    commandWaiters.add(waiter)
    response.on('close', () => {
      clearTimeout(waiter.timer)
      commandWaiters.delete(waiter)
    })
  }

  // ---------- HTTP ----------

  function handleRequest(req, res) {
    Promise.resolve()
      .then(() => route(req, res))
      .catch((error) => {
        console.warn('[dsh-status] 请求处理失败：', error)
        if (!res.headersSent) respondJson(res, 500, { error: 'internal' })
        else res.end()
      })
  }

  async function route(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const routePath = url.pathname
    if (!routePath.startsWith(PREFIX)) return respondJson(res, 404, { error: 'not-found' })
    const endpoint = routePath.slice(PREFIX.length) || '/'
    const method = req.method ?? 'GET'

    if (method === 'GET' && endpoint === '/health') {
      return respondJson(res, 200, { ok: true, version: 1 })
    }

    // 原生 App 接口
    if (endpoint === '/state' || endpoint === '/stream' || endpoint === '/command') {
      if (!isNativeAuthorized(req)) return respondJson(res, 401, { error: 'unauthorized' })
      if (method === 'GET' && endpoint === '/state') {
        return respondJson(res, 200, currentState())
      }
      if (method === 'GET' && endpoint === '/stream') {
        return openStream(res)
      }
      if (method === 'POST' && endpoint === '/command') {
        const body = await readJson(req)
        if (!body || typeof body.type !== 'string') {
          return respondJson(res, 400, { error: 'bad-command' })
        }
        // App 点「忽略」：删掉焦点会话的临时「已完成」行（不打扰 Client 半）。
        // 带 sessionId 删一条；不带则「全部忽略」。
        if (body.type === 'dismiss') {
          let changed = false
          if (typeof body.sessionId === 'string' && body.sessionId !== '') {
            changed = focusedCompletions.delete(body.sessionId)
          } else if (focusedCompletions.size > 0) {
            focusedCompletions.clear()
            changed = true
          }
          if (changed) broadcastState()
          return respondJson(res, 200, { ok: true })
        }
        // App 右键菜单「微信通知」：开关持久化到 wechat.json，桥立即生效。
        if (body.type === 'wechat') {
          if (typeof body.enabled !== 'boolean') {
            return respondJson(res, 400, { error: 'bad-command' })
          }
          if (!wechatCredsNow()) {
            return respondJson(res, 409, { error: 'wechat-not-configured' })
          }
          setWechatEnabled(body.enabled)
          return respondJson(res, 200, { ok: true })
        }
        if (body.type !== 'openSession' || typeof body.sessionId !== 'string') {
          return respondJson(res, 400, { error: 'bad-command' })
        }
        const requestId = enqueueCommand({ type: 'openSession', sessionId: body.sessionId })
        return respondJson(res, 200, { ok: true, requestId })
      }
      return respondJson(res, 405, { error: 'method-not-allowed' })
    }

    // Client 半接口（浏览器同源，用 connection.admit 鉴权）
    if (endpoint === '/client/state' || endpoint === '/client/commands') {
      if (!(await isBrowserAuthorized(req))) return respondJson(res, 401, { error: 'unauthorized' })
      if (method === 'POST' && endpoint === '/client/state') {
        const body = await readJson(req)
        const normalized = normalizeClientSnapshot(body)
        if (!normalized) return respondJson(res, 400, { error: 'bad-snapshot' })
        snapshot = normalized
        focusedSessions = new Map((normalized.focused ?? []).map((entry) => [entry.id, entry]))
        // 临时行何时让位给真实状态：
        //   · 会话真的重新开跑 / 进入待回答（turn/end 之后 3s 之外的快照才可信，在途旧快照不算）；
        //   · 客户端报了未读、且该会话已经不在焦点里（真实 completed 行接管）。
        // 仍在焦点里的 unread 只是瞬时状态（DSH 主视图会立刻清掉），不能据此删临时行。
        const sentAt = typeof normalized.sentAt === 'number' ? normalized.sentAt : Date.now()
        const focusedNow = new Set((normalized.focused ?? []).map((entry) => entry.id))
        for (const entry of normalized.sessions) {
          const done = focusedCompletions.get(entry.id)
          if (!done) continue
          if (entry.running || entry.pending) {
            if (sentAt > done.at + settleMs) focusedCompletions.delete(entry.id)
          } else if (entry.unread && !focusedNow.has(entry.id)) {
            if (sentAt > done.at) focusedCompletions.delete(entry.id)
          }
        }
        // 焦点会话被 DSH 读掉（主窗口重新获得焦点、会话仍开着）时，自动收掉临时完成行，
        // 这样用户只要把 DSH 切回前台就算已读，不用再点通知或行尾 ×。
        pruneReadFocusedCompletions()
        scheduleFocusedCompletionPrune()
        lastPushAt = Date.now()
        broadcastState()
        return respondJson(res, 204, null)
      }
      if (method === 'GET' && endpoint === '/client/commands') {
        return handleClientCommands(res)
      }
      return respondJson(res, 405, { error: 'method-not-allowed' })
    }

    return respondJson(res, 404, { error: 'not-found' })
  }

  function openStream(res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write(`event: state\ndata: ${JSON.stringify(currentState())}\n\n`)
    sseClients.add(res)
    lastAppSeenAt = Date.now()
    res.on('close', () => sseClients.delete(res))
  }

  function isNativeAuthorized(req) {
    const host = req.headers.host
    if (typeof host !== 'string' || !isLoopbackHost(host)) return false
    return req.headers.authorization === `Bearer ${token}`
  }

  async function isBrowserAuthorized(req) {
    try {
      const headers = new Headers()
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(key, value)
        else if (Array.isArray(value)) headers.set(key, value.join(', '))
      }
      const request = new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers })
      const admission = admitBrowserRequest(request)
      return Boolean(admission) && !('rejection' in admission)
    } catch (error) {
      console.warn('[dsh-status] 浏览器鉴权失败：', error)
      return false
    }
  }

  // ---------- App 拉起 ----------

  function scheduleAppLaunch() {
    if (!appPath) return
    const binary = path.join(appPath, 'Contents', 'MacOS', 'DSHStatusBar')
    if (!existsSync(binary)) return
    appLaunchTimer = setTimeout(() => {
      if (disposed) return
      try {
        execFileSync('pgrep', ['-f', binary], { stdio: 'ignore' })
        return
      } catch {}
      try {
        spawn(binary, [], { detached: true, stdio: 'ignore' }).unref()
      } catch (error) {
        console.warn('[dsh-status] 拉起菜单栏 App 失败：', error)
      }
    }, 800)
  }

  // ---------- 生命周期 ----------

  if (typeof ctx.inject === 'function') {
    ctx.effect(() => {
      // DSH 0.4 仍把旧的 `.` 关联服务键名静默规范化为 `:`，所以沿用旧键可同时兼容 0.2–0.4。
      const admissionFiber = ctx.inject(['connection', 'connection.authentication'], (admitCtx) => {
        admitBrowserRequest = (request) => admitCtx.connection.admit(request)
      })
      return () => {
        admitBrowserRequest = (request) => ctx.connection.admit(request)
        try { admissionFiber?.dispose?.() } catch {}
      }
    }, 'dsh-status: connection admission')
  }

  ctx.effect(() => {
    writeBridgeFile()
    // DSH 0.2.3 起 webServer 的默认 auth 是 'required'：没带 DSH 登录态的原生 App 会在进入
    // handler 前被 401 挡掉（0.1.6 及更早即因此断连）。本路由自己鉴权——原生接口校验回环
    // Host + Bearer token，Client 接口用 ctx.connection.admit——所以显式声明 anonymous，
    // 把准入交回桥，保持与 0.2.3 之前完全相同的安全模型。
    const disposeRoute = ctx.webServer.register({
      kind: 'prefix',
      path: PREFIX,
      auth: 'anonymous',
      handler: handleRequest,
    })
    const disposeSessionEvent = ctx.on('session/event', onSessionEvent, { global: true })
    const disposeScheduleEvent = ctx.on('schedule/changed', () => { void refreshScheduleSummary() })
    heartbeatTimer = setInterval(() => {
      // bridge.json 自愈：文件被删除时重写（App 2s 轮询发现路径）
      if (!existsSync(bridgeFile)) writeBridgeFile()
      for (const response of sseClients) {
        try {
          response.write(': ping\n\n')
        } catch {
          sseClients.delete(response)
        }
      }
      void refreshScheduleSummary()
    }, HEARTBEAT_MS)
    void refreshScheduleSummary()
    scheduleAppLaunch()
    if (!appPath) {
      console.info(`[dsh-status] basic notifications active; menu bar app not found. Optional app: ${APP_URL}`)
    }

    return () => {
      disposed = true
      if (heartbeatTimer) clearInterval(heartbeatTimer)
      if (appLaunchTimer) clearTimeout(appLaunchTimer)
      if (focusPruneTimer) clearTimeout(focusPruneTimer)
      if (wechat.timer) clearTimeout(wechat.timer)
      if (wechat.activation) {
        wechat.activation.abort()
        wechat.activation = null
      }
      wechat.queue.length = 0
      try { disposeSessionEvent?.() } catch {}
      try { disposeScheduleEvent?.() } catch {}
      try { disposeRoute?.() } catch {}
      for (const response of sseClients) {
        try { response.end() } catch {}
      }
      sseClients.clear()
      for (const waiter of commandWaiters) {
        clearTimeout(waiter.timer)
        try { respondJson(waiter.response, 200, { commands: [] }) } catch {}
      }
      commandWaiters.clear()
      removeBridgeFile()
    }
  }, 'dsh-status: bridge')

  ctx.effect(() => {
    if (!commands || typeof commands.register !== 'function') return
    return commands.register({
      name: 'dsh-status',
      description: 'Show DSH Status bridge status and the optional menu bar app link',
      handler: () => {
        try {
          return { kind: 'success', text: statusReport() }
        } catch (error) {
          return { kind: 'error', text: `DSH Status: ${String(error)}` }
        }
      },
    })
  }, 'dsh-status: command')
}

// ---------- 工具 ----------

function respondJson(res, status, body) {
  if (res.destroyed || res.writableEnded) return
  if (body === null) {
    res.writeHead(status)
    res.end()
    return
  }
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 1024 * 1024) throw new Error('body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return null
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
}

function isLoopbackHost(host) {
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)
}

function notifyMac(event) {
  const title = 'DSH Status'
  const subtitle = event.title
  const body = event.body
  const terminalNotifier = findTerminalNotifier()
  if (terminalNotifier) {
    execFile(
      terminalNotifier,
      ['-title', title, '-subtitle', subtitle, '-message', body, '-group', `dsh-status-${event.id}`],
      (error) => {
        if (error) notifyWithAppleScript(title, subtitle, body)
      },
    )
    return
  }
  notifyWithAppleScript(title, subtitle, body)
}

function notifyWithAppleScript(title, subtitle, body) {
  const script = `display notification ${appleScriptLiteral(body)} with title ${appleScriptLiteral(title)} subtitle ${appleScriptLiteral(subtitle)}`
  execFile('/usr/bin/osascript', ['-e', script], () => {})
}

function findTerminalNotifier() {
  const candidates = [
    '/opt/homebrew/bin/terminal-notifier',
    '/usr/local/bin/terminal-notifier',
    path.join(homedir(), '.npm-global/bin/terminal-notifier'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

function appleScriptLiteral(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * 按顺序探测菜单栏 App：
 *   config.appPath → DSH_STATUS_APP 环境变量 → /Applications/DSH Status.app → ~/Applications/DSH Status.app
 * 返回实际存在的路径（写入 bridge.json），都没有则返回 null。
 */
function resolveAppPath(configured) {
  const candidates = []
  if (typeof configured === 'string' && configured.trim() !== '') candidates.push(configured.trim())
  const fromEnv = typeof process.env.DSH_STATUS_APP === 'string' ? process.env.DSH_STATUS_APP.trim() : ''
  if (fromEnv !== '') candidates.push(fromEnv)
  candidates.push(...DEFAULT_APP_PATHS)

  for (const raw of candidates) {
    const expanded = raw.replace(/^~(?=\/)/, homedir())
    if (existsSync(expanded)) return expanded
  }
  if (typeof configured === 'string' && configured.trim() !== '') {
    console.warn(`[dsh-status] appPath 不存在，且默认路径均未找到：${configured}`)
  }
  return null
}
