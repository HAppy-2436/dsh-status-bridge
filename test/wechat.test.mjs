import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildWechatSendBody,
  cleanWechatText,
  describeWechatFailure,
  extractAssistantText,
  formatWechatMessage,
  isWechatSendOk,
  normalizeWechatCreds,
  wechatDedupeKey,
} from '../lib/wechat.js'

test('formats completed, waiting and stopped messages', () => {
  assert.equal(
    formatWechatMessage({ status: 'completed', title: '修一下登录页', project: '示例项目' }),
    '✅ 完成 · 修一下登录页\n示例项目 · 本轮已结束',
  )
  assert.equal(
    formatWechatMessage({
      status: 'waiting',
      title: '修一下登录页',
      project: '示例项目',
      pending: '要我改成 A 还是 B？',
    }),
    '⏳ 待回答 · 修一下登录页\n示例项目 · 等待你的回复\n\n要我改成 A 还是 B？',
  )
  assert.equal(
    formatWechatMessage({ status: 'waiting', title: '修一下', project: '示例项目' }),
    '⏳ 待回答 · 修一下\n示例项目 · 等待你的回复',
  )
  assert.equal(
    formatWechatMessage({ status: 'stopped', title: '修一下', project: '示例项目' }),
    '⚠️ 已停止 · 修一下\n示例项目 · 任务已停止',
  )
})

test('ignores statuses that must not be pushed', () => {
  assert.equal(formatWechatMessage({ status: 'running', title: 'x' }), null)
  assert.equal(formatWechatMessage({ status: 'idle', title: 'x' }), null)
  assert.equal(formatWechatMessage({}), null)
})

test('falls back to the workspace title and keeps messages bounded', () => {
  assert.equal(
    formatWechatMessage({ status: 'completed', title: '   ', project: '示例项目' }),
    '✅ 完成 · 示例项目\n示例项目 · 本轮已结束',
  )
  assert.equal(
    formatWechatMessage({ status: 'completed' }),
    '✅ 完成 · DeepSeek Harness\nDeepSeek Harness · 本轮已结束',
  )
  const longTitle = '标'.repeat(200)
  const message = formatWechatMessage({ status: 'completed', title: longTitle, project: 'p' })
  const heading = message.split('\n')[0]
  assert.ok(heading.startsWith('✅ 完成 · '))
  assert.ok(heading.endsWith('…'))
  assert.ok(heading.length <= 80 + '✅ 完成 · '.length)
})

test('cleans whitespace and bounds fields', () => {
  assert.equal(cleanWechatText('  a\n\tb  ', 40), 'a b')
  assert.equal(cleanWechatText(undefined, 40), '')
  assert.equal(cleanWechatText('x'.repeat(10), 5), 'xxxx…')
})

test('dedupe key is stable per session and status', () => {
  assert.equal(wechatDedupeKey('session-1', 'completed'), 'session-1:completed')
  assert.notEqual(wechatDedupeKey('session-1', 'completed'), wechatDedupeKey('session-1', 'stopped'))
})

test('normalizes the credential file', () => {
  assert.deepEqual(
    normalizeWechatCreds({
      bot_token: ' bot:secret ',
      ilink_bot_id: 'bot-1@im.bot',
      ilink_user_id: ' user-1@im.wechat ',
      baseurl: 'https://ilinkai.weixin.qq.com///',
      contextToken: 'ctx',
      enabled: true,
    }),
    {
      botToken: 'bot:secret',
      botId: 'bot-1@im.bot',
      toUserId: 'user-1@im.wechat',
      baseurl: 'https://ilinkai.weixin.qq.com',
      contextToken: 'ctx',
      enabled: true,
    },
  )
  assert.equal(normalizeWechatCreds(null), null)
  assert.equal(normalizeWechatCreds({ ilink_user_id: 'u' }), null)
  assert.equal(normalizeWechatCreds({ bot_token: 'b' }), null)
  const defaults = normalizeWechatCreds({ bot_token: 'b', ilink_user_id: 'u' })
  assert.equal(defaults.baseurl, 'https://ilinkai.weixin.qq.com')
  assert.equal(defaults.contextToken, '')
  assert.equal(defaults.enabled, true)
  assert.equal(normalizeWechatCreds({ bot_token: 'b', ilink_user_id: 'u', enabled: false }).enabled, false)
})

test('recognizes accepted and rejected send responses', () => {
  assert.equal(isWechatSendOk(200, { message_id: 123 }), true)
  assert.equal(isWechatSendOk(200, { ret: 0 }), true)
  assert.equal(isWechatSendOk(200, { ret: -2, errmsg: 'prepare failed' }), false)
  assert.equal(isWechatSendOk(200, { errcode: -14 }), false)
  assert.equal(isWechatSendOk(500, { ret: 0 }), false)
  assert.equal(isWechatSendOk(200, null), false)
})

test('builds the sendmessage body with an optional context token', () => {
  const plain = buildWechatSendBody({ toUserId: 'u', text: 'hi', clientId: 'c' })
  assert.equal(plain.msg.to_user_id, 'u')
  assert.equal(plain.msg.message_type, 2)
  assert.equal(plain.msg.item_list[0].text_item.text, 'hi')
  assert.equal('context_token' in plain.msg, false)
  assert.equal(plain.base_info.channel_version, '3.0.1')

  const contextual = buildWechatSendBody({ toUserId: 'u', text: 'hi', clientId: 'c', contextToken: 'ctx' })
  assert.equal(contextual.msg.context_token, 'ctx')
})

test('describes failures without leaking credentials', () => {
  assert.equal(
    describeWechatFailure({ http: 200, body: { ret: -2, errmsg: 'prepare failed' } }),
    'ret=-2 prepare failed',
  )
  assert.equal(describeWechatFailure({ http: 502, body: null }), 'HTTP 502')
  assert.equal(describeWechatFailure(null), 'unknown error')
})

test('extracts text blocks from an assistant message', () => {
  assert.equal(
    extractAssistantText({
      content: [
        { type: 'reasoning', text: '思考' },
        { type: 'text', text: '第一段' },
        { type: 'tool-call', id: 't', name: 'bash', arguments: '{}' },
        { type: 'text', text: '第二段' },
      ],
    }),
    '第一段\n第二段',
  )
  assert.equal(extractAssistantText({ content: [] }), '')
  assert.equal(extractAssistantText({}), '')
  assert.equal(extractAssistantText(null), '')
})

test('includes the last assistant text and cleans light Markdown', () => {
  assert.equal(
    formatWechatMessage({
      status: 'completed',
      title: '修登录页',
      project: '示例项目',
      detail: '第一段\n\n## 小标题\n\n**加粗**\n\n```js\nconst a = 1\n```',
    }),
    '✅ 完成 · 修登录页\n示例项目 · 本轮已结束\n\n第一段\n\n小标题\n\n加粗\n\nconst a = 1',
  )
  assert.equal(
    formatWechatMessage({
      status: 'waiting',
      title: '修登录页',
      project: '示例项目',
      pending: '要不要改成 A？',
      detail: '要不要改成 A？',
    }),
    '⏳ 待回答 · 修登录页\n示例项目 · 等待你的回复\n\n要不要改成 A？',
  )
  assert.equal(
    formatWechatMessage({
      status: 'stopped',
      title: '修登录页',
      project: '示例项目',
      error: 'Connection error.',
      detail: '已经改到一半。',
    }),
    '⚠️ 已停止 · 修登录页\n示例项目 · 任务已停止：Connection error.\n\n已经改到一半。',
  )
})

test('drops link targets and quote markers from the preview', () => {
  assert.equal(
    formatWechatMessage({
      status: 'completed',
      title: '发版',
      project: '示例项目',
      detail: '> 见 [发布页](https://example.com/x) 和 ![截图](https://example.com/y.png)',
    }),
    '✅ 完成 · 发版\n示例项目 · 本轮已结束\n\n见 发布页 和',
  )
})

test('bounds the assistant preview', () => {
  const message = formatWechatMessage({
    status: 'completed',
    title: '长任务',
    project: '示例项目',
    detail: '字'.repeat(5_000),
  })
  assert.ok(message.endsWith('…'))
  const body = message.split('\n\n')[1]
  assert.equal(body.length, 1_200)
})
