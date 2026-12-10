import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildWechatSendBody,
  cleanWechatText,
  describeWechatFailure,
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
    '⏳ 待回答 · 修一下登录页\n示例项目 · 要我改成 A 还是 B？',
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
    }),
    {
      botToken: 'bot:secret',
      botId: 'bot-1@im.bot',
      toUserId: 'user-1@im.wechat',
      baseurl: 'https://ilinkai.weixin.qq.com',
      contextToken: 'ctx',
    },
  )
  assert.equal(normalizeWechatCreds(null), null)
  assert.equal(normalizeWechatCreds({ ilink_user_id: 'u' }), null)
  assert.equal(normalizeWechatCreds({ bot_token: 'b' }), null)
  const defaults = normalizeWechatCreds({ bot_token: 'b', ilink_user_id: 'u' })
  assert.equal(defaults.baseurl, 'https://ilinkai.weixin.qq.com')
  assert.equal(defaults.contextToken, '')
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
