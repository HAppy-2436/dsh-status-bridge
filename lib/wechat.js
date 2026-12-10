/**
 * WeChat (ClawBot / Tencent iLink Bot API) delivery helpers.
 *
 * Notification-only: the bridge never long-polls, it only calls
 * `POST /ilink/bot/sendmessage`. Pure functions live here so the formatting,
 * dedupe keys and response checks can be tested without a network or a bot.
 *
 * iLink is a two-way bot API. A freshly bound bot has no conversation until
 * the owner sends it a message once; after that, sends to `ilink_user_id`
 * work without `context_token` (verified against the live service). If a
 * `context_token` is available we still prefer it, because it pins the
 * message to the conversation it came from.
 */

const MAX_TITLE = 80
const MAX_PROJECT = 48
const MAX_PENDING = 160
const MAX_DETAIL = 1200
const MAX_TOTAL = 1800

const STATUS_LABEL = {
  completed: '✅ 完成',
  waiting: '⏳ 待回答',
  stopped: '⚠️ 已停止',
}

const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com'
const CHANNEL_VERSION = '3.0.1'

/** Collapse whitespace and bound a single field. */
export function cleanWechatText(value, max) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\s+/g, ' ').trim()
  const limit = Number.isFinite(max) && max > 0 ? max : MAX_TOTAL
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/** Text blocks of one assistant message, joined for a notification preview. */
export function extractAssistantText(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

/** Make the Markdown-ish assistant text readable in a plain-text WeChat chat. */
function cleanDetail(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/```[a-zA-Z0-9_+\-.#]*\n?/g, '')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]{0,3}>[ \t]?/gm, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function truncateText(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * One notification for a finished / waiting / stopped turn.
 *
 * `detail` is the last assistant text of the turn (up to MAX_DETAIL chars), so
 * the message shows what actually happened, not just "本轮已结束". `error` is
 * the turn's error message and is only used for `stopped`.
 * Returns null for statuses that must not be pushed.
 */
export function formatWechatMessage({ status, title, project, pending, detail, error } = {}) {
  const label = STATUS_LABEL[status]
  if (!label) return null
  const heading = cleanWechatText(title, MAX_TITLE) || cleanWechatText(project, MAX_PROJECT) || 'DeepSeek Harness'
  const context = cleanWechatText(project, MAX_PROJECT) || 'DeepSeek Harness'
  let summary
  if (status === 'waiting') summary = '等待你的回复'
  else if (status === 'completed') summary = '本轮已结束'
  else if (typeof error === 'string' && error.trim() !== '') summary = `任务已停止：${cleanWechatText(error, 160)}`
  else summary = '任务已停止'
  const body = truncateText(cleanDetail(detail), MAX_DETAIL)
    || (status === 'waiting' ? cleanWechatText(pending, MAX_PENDING) : '')
  const message = body === ''
    ? `${label} · ${heading}\n${context} · ${summary}`
    : `${label} · ${heading}\n${context} · ${summary}\n\n${body}`
  return message.length > MAX_TOTAL ? `${message.slice(0, MAX_TOTAL - 1)}…` : message
}

/** Stable dedupe key for one session/status pair. */
export function wechatDedupeKey(sessionId, status) {
  return `${String(sessionId)}:${String(status)}`
}

/** Normalize the on-disk credential file; null when unusable. */
export function normalizeWechatCreds(raw) {
  if (!raw || typeof raw !== 'object') return null
  const botToken = typeof raw.bot_token === 'string' ? raw.bot_token.trim() : ''
  const toUserId = typeof raw.ilink_user_id === 'string' ? raw.ilink_user_id.trim() : ''
  if (botToken === '' || toUserId === '') return null
  return {
    botToken,
    botId: typeof raw.ilink_bot_id === 'string' ? raw.ilink_bot_id.trim() : '',
    toUserId,
    baseurl: typeof raw.baseurl === 'string' && raw.baseurl.trim() !== ''
      ? raw.baseurl.trim().replace(/\/+$/, '')
      : DEFAULT_BASE_URL,
    contextToken: typeof raw.contextToken === 'string' ? raw.contextToken.trim() : '',
    enabled: raw.enabled !== false,
  }
}

/** True when the service accepted the message (not merely HTTP 200). */
export function isWechatSendOk(httpStatus, body) {
  if (httpStatus !== 200 || !body || typeof body !== 'object') return false
  if (typeof body.ret === 'number' && body.ret !== 0) return false
  if (typeof body.errcode === 'number' && body.errcode !== 0) return false
  if (typeof body.message_id === 'number' || typeof body.message_id === 'string') return true
  return body.ret === 0
}

/** Request body for `POST /ilink/bot/sendmessage`. */
export function buildWechatSendBody({ toUserId, text, contextToken, clientId } = {}) {
  const msg = {
    from_user_id: '',
    to_user_id: String(toUserId ?? ''),
    client_id: String(clientId ?? ''),
    message_type: 2,
    message_state: 2,
    item_list: [{ type: 1, text_item: { text: String(text ?? '') } }],
  }
  if (typeof contextToken === 'string' && contextToken !== '') msg.context_token = contextToken
  return {
    msg,
    base_info: { channel_version: CHANNEL_VERSION, bot_agent: 'openclaw-weixin' },
  }
}

/** Error text safe to display/log (never includes the bot token). */
export function describeWechatFailure(result) {
  if (!result || typeof result !== 'object') return 'unknown error'
  const body = result.body ?? {}
  const code = typeof body.ret === 'number' ? body.ret : body.errcode
  const detail = typeof body.errmsg === 'string' && body.errmsg !== '' ? body.errmsg : ''
  if (typeof code === 'number') return `ret=${code}${detail ? ` ${detail}` : ''}`
  if (detail) return detail
  if (typeof result.http === 'number' && result.http !== 200) return `HTTP ${result.http}`
  return 'unknown error'
}
