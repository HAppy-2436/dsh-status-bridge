#!/usr/bin/env node
/**
 * One-time WeChat ClawBot login for the DSH Status bridge.
 *
 *   node scripts/wechat-login.mjs [--force]
 *
 * Opens a local page with the official bind QR code, waits for the scan, then
 * asks you to send the bot any message once (that creates the conversation the
 * bridge pushes to). Credentials are written to ~/.dsh-status/wechat.json with
 * mode 0600; the bridge picks the file up on its next notification.
 *
 * The QR is rendered with macOS CoreImage (swift). Without swift the page
 * falls back to showing the bind URL, which can be turned into a QR elsewhere.
 */
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { randomInt, randomUUID } from 'node:crypto'

const BASE = 'https://ilinkai.weixin.qq.com'
const DIR = process.env.DSH_STATUS_DIR || path.join(homedir(), '.dsh-status')
const CREDS = path.join(DIR, 'wechat.json')
const FORCE = process.argv.includes('--force')
const NO_OPEN = process.argv.includes('--no-open')
const UIN = Buffer.from(String(randomInt(0, 2 ** 32))).toString('base64')
const HEADERS = {
  'Content-Type': 'application/json',
  AuthorizationType: 'ilink_bot_token',
  'X-WECHAT-UIN': UIN,
  'iLink-App-Id': 'bot',
  'iLink-App-ClientVersion': '196609',
}
const APP_HEADERS = {
  'X-WECHAT-UIN': UIN,
  'iLink-App-Id': 'bot',
  'iLink-App-ClientVersion': '196609',
}
const MAX_QR_AGE_MS = 8 * 60 * 1000 // safety net; the QR itself expires in ~2.5 min

const state = {
  phase: 'starting',
  message: '正在获取二维码…',
  qr: null,
  qrAt: 0,
  qrPng: null,
  qrUrl: '',
  hasQr: false,
  creds: null,
}

const log = (message) => console.log(`[wechat-login] ${message}`)

const QR_SWIFT = String.raw`
import Foundation
import CoreImage
import ImageIO
let args = CommandLine.arguments
guard args.count >= 3 else { exit(2) }
guard let data = args[1].data(using: .utf8), let filter = CIFilter(name: "CIQRCodeGenerator") else { exit(1) }
filter.setValue(data, forKey: "inputMessage")
filter.setValue("H", forKey: "inputCorrectionLevel")
guard let base = filter.outputImage else { exit(1) }
let scaled = base.transformed(by: CGAffineTransform(scaleX: 12, y: 12))
let white = CIImage(color: CIColor.white).cropped(to: scaled.extent)
let composed = scaled.composited(over: white)
let ctx = CIContext()
guard let cg = ctx.createCGImage(composed, from: composed.extent) else { exit(1) }
guard let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: args[2]) as CFURL, "public.png" as CFString, 1, nil) else { exit(1) }
CGImageDestinationAddImage(dest, cg, nil)
guard CGImageDestinationFinalize(dest) else { exit(1) }
`

function renderQr(text, outPath) {
  if (process.platform !== 'darwin') return false
  const source = path.join(tmpdir(), `dsh-status-qr-${process.pid}.swift`)
  try {
    writeFileSync(source, QR_SWIFT)
    execFileSync('swift', [source, text, outPath], { stdio: 'ignore', timeout: 60_000 })
    return true
  } catch {
    return false
  } finally {
    try { rmSync(source, { force: true }) } catch {}
  }
}

function openBrowser(url) {
  try {
    if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()
    else if (process.platform === 'linux') spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
    else return
    log(`已尝试打开浏览器：${url}`)
  } catch {}
}

async function fetchQr() {
  const response = await fetch(`${BASE}/ilink/bot/get_bot_qrcode?bot_type=3`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ local_token_list: [] }),
    signal: AbortSignal.timeout(20_000),
  })
  const body = await response.json()
  if (body?.ret !== 0 || typeof body?.qrcode !== 'string' || typeof body?.qrcode_img_content !== 'string') {
    throw new Error(`获取二维码失败：${JSON.stringify(body).slice(0, 200)}`)
  }
  const pngPath = path.join(tmpdir(), `dsh-status-qr-${process.pid}.png`)
  const rendered = renderQr(body.qrcode_img_content, pngPath)
  state.qr = body.qrcode
  state.qrUrl = body.qrcode_img_content
  state.qrAt = Date.now()
  state.qrPng = rendered ? readFileSync(pngPath) : null
  state.hasQr = rendered
  state.phase = 'waiting'
  state.message = rendered ? '用手机微信扫码' : 'swift 不可用，请把页面里的链接生成二维码后扫描'
  try { rmSync(pngPath, { force: true }) } catch {}
  log(`二维码已生成${rendered ? '' : '（无图片，仅链接）'}`)
}

async function pollQr(qrcode) {
  const response = await fetch(
    `${BASE}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
    { headers: APP_HEADERS, signal: AbortSignal.timeout(40_000) },
  )
  return response.json()
}

function saveCreds({ botToken, botId, userId, baseurl, contextToken }) {
  mkdirSync(DIR, { recursive: true, mode: 0o700 })
  try { chmodSync(DIR, 0o700) } catch {}
  const payload = {
    version: 1,
    bot_token: botToken,
    ilink_bot_id: botId,
    ilink_user_id: userId,
    baseurl: baseurl || BASE,
    boundAt: new Date().toISOString(),
    enabled: true,
    ...(contextToken ? { contextToken, contextAt: Date.now() } : {}),
  }
  const temporary = `${CREDS}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(payload, null, 2), { mode: 0o600 })
    chmodSync(temporary, 0o600)
    renameSync(temporary, CREDS)
    chmodSync(CREDS, 0o600)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
  log(`凭据已写入 ${CREDS}（0600）`)
}

async function waitForActivation(botToken) {
  let buf = ''
  const deadline = Date.now() + 15 * 60 * 1000
  while (Date.now() < deadline) {
    let body
    try {
      const response = await fetch(`${BASE}/ilink/bot/getupdates`, {
        method: 'POST',
        headers: { ...HEADERS, Authorization: `Bearer ${botToken}` },
        body: JSON.stringify({
          get_updates_buf: buf,
          base_info: { channel_version: '3.0.1', bot_agent: 'openclaw-weixin' },
        }),
        signal: AbortSignal.timeout(45_000),
      })
      body = await response.json()
    } catch {
      continue
    }
    if (typeof body?.get_updates_buf === 'string' && body.get_updates_buf !== '') {
      buf = body.get_updates_buf
    }
    for (const message of Array.isArray(body?.msgs) ? body.msgs : []) {
      if (typeof message?.context_token === 'string' && message.context_token !== '') {
        return message.context_token
      }
    }
  }
  return null
}

async function sendMessage(botToken, userId, text, contextToken) {
  const message = {
    from_user_id: '',
    to_user_id: userId,
    client_id: randomUUID(),
    message_type: 2,
    message_state: 2,
    item_list: [{ type: 1, text_item: { text } }],
  }
  if (contextToken) message.context_token = contextToken
  const response = await fetch(`${BASE}/ilink/bot/sendmessage`, {
    method: 'POST',
    headers: { ...HEADERS, Authorization: `Bearer ${botToken}` },
    body: JSON.stringify({ msg: message, base_info: { channel_version: '3.0.1', bot_agent: 'openclaw-weixin' } }),
    signal: AbortSignal.timeout(20_000),
  })
  const raw = await response.text()
  let body = null
  try { body = JSON.parse(raw) } catch {}
  return { http: response.status, body, raw: raw.slice(0, 200) }
}

function sendOk(result) {
  if (result.http !== 200 || !result.body || typeof result.body !== 'object') return false
  if (typeof result.body.ret === 'number' && result.body.ret !== 0) return false
  if (typeof result.body.errcode === 'number' && result.body.errcode !== 0) return false
  return typeof result.body.message_id === 'number' || typeof result.body.message_id === 'string' || result.body.ret === 0
}

async function run(server) {
  if (existsSync(CREDS) && !FORCE) {
    log(`${CREDS} 已存在。重新绑定会覆盖现有绑定的推送目标，确认无误请加 --force。`)
    server.close()
    process.exit(1)
  }

  await fetchQr()
  const refresh = async () => {
    try { await fetchQr() } catch (error) { log(`刷新二维码失败：${error.message}`) }
  }

  while (true) {
    let body
    try {
      body = await pollQr(state.qr)
    } catch {
      continue
    }
    const status = body?.status
    if (status === 'confirmed') {
      if (typeof body.bot_token !== 'string' || typeof body.ilink_user_id !== 'string') {
        throw new Error('绑定成功但没有拿到凭据，请重试')
      }
      state.creds = { botToken: body.bot_token, botId: body.ilink_bot_id, userId: body.ilink_user_id }
      state.phase = 'activate'
      state.message = '绑定成功。请在手机微信里给这个 bot 发任意一句话（例如 hi），完成激活。'
      log('绑定成功，等待你给 bot 发第一条消息…')
      const contextToken = await waitForActivation(body.bot_token)
      if (!contextToken) {
        state.phase = 'timeout'
        state.message = '等待激活超时。可以重跑本脚本，或稍后手动给 bot 发消息后再试。'
        log('等待第一条入站消息超时')
        process.exitCode = 2
        return
      }
      saveCreds({
        botToken: body.bot_token,
        botId: typeof body.ilink_bot_id === 'string' ? body.ilink_bot_id : '',
        userId: body.ilink_user_id,
        baseurl: typeof body.baseurl === 'string' ? body.baseurl : BASE,
        contextToken,
      })
      const welcome = await sendMessage(
        body.bot_token,
        body.ilink_user_id,
        '✅ DSH Status 已接入微信。之后会话完成 / 待回答 / 出错停止时会在这里提醒你。',
        contextToken,
      )
      if (!sendOk(welcome)) {
        state.phase = 'failed'
        state.message = `已绑定，但欢迎消息发送失败：${JSON.stringify(welcome.body ?? welcome.raw).slice(0, 160)}`
        log(state.message)
        process.exitCode = 3
        return
      }
      state.phase = 'done'
      state.message = '完成：已在微信里发送测试消息。可以关闭此页面。'
      log('完成：凭据已保存，欢迎消息已发送')
      return
    }
    if (status === 'expired' || status === 'verify_code_blocked') {
      await refresh()
      continue
    }
    if (typeof status === 'string' && status.includes('need_verifycode')) {
      state.phase = 'failed'
      state.message = '微信要求输入绑定验证码，本脚本暂不支持，请重试或换用其他绑定方式。'
      log(state.message)
      process.exitCode = 4
      return
    }
    if (status === 'scaned' && state.phase === 'waiting') {
      state.phase = 'scanned'
      state.message = '已扫码，请在手机上确认'
    }
    if (Date.now() - state.qrAt > MAX_QR_AGE_MS) {
      await refresh()
    }
  }
}

function page() {
  const qr = state.hasQr
    ? `<img id="qr" alt="微信绑定二维码" src="/qr.png?t=${state.qrAt}">`
    : `<p class="hint">无法在本机渲染二维码。把下面的链接生成二维码后用微信扫描：<br><code id="url">${state.qrUrl || ''}</code></p>`
  return `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>DSH Status × 微信</title>
<style>
 body{font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;max-width:560px;margin:40px auto;padding:0 20px;color:#1d1d1f;background:#fff}
 h1{font-size:20px} .card{border:1px solid #e5e5e7;border-radius:12px;padding:20px;text-align:center}
 img{width:320px;height:320px;image-rendering:pixelated} #msg{margin-top:12px;font-weight:600}
 .hint{color:#6e6e73;font-size:13px;margin-top:8px} code{background:#f5f5f7;padding:2px 6px;border-radius:4px;word-break:break-all}
</style></head>
<body><h1>DSH Status × 微信</h1>
<div class="card">${qr}<div id="msg">${state.message}</div>
<div class="hint">二维码过期会自动换新，页面无需刷新。绑定后用手机微信给这个 bot 发一句话激活。</div></div>
<script>
let last=0;
async function tick(){
 try{
  const s=await (await fetch('/state',{cache:'no-store'})).json();
  if(s.qrAt!==last){ last=s.qrAt; const img=document.getElementById('qr'); if(img&&s.hasQr) img.src='/qr.png?t='+s.qrAt; }
  document.getElementById('msg').textContent=s.message;
  if(s.phase==='done'||s.phase==='failed'||s.phase==='timeout') return;
 }catch(e){}
 setTimeout(tick,1500);
}
tick();
</script></body></html>`
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (url.pathname === '/qr.png') {
    if (!state.qrPng) { res.writeHead(404); res.end('no qr'); return }
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' })
    res.end(state.qrPng)
    return
  }
  if (url.pathname === '/state') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({ phase: state.phase, message: state.message, qrAt: state.qrAt, hasQr: state.hasQr }))
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(page())
})

server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port
  const url = `http://127.0.0.1:${port}/`
  log(`打开这个页面扫码：${url}`)
  if (!NO_OPEN) openBrowser(url)
  try {
    await run(server)
  } catch (error) {
    state.phase = 'failed'
    state.message = `失败：${error.message}`
    log(state.message)
    process.exitCode = 1
  }
  setTimeout(() => {
    server.close()
    process.exit(process.exitCode ?? 0)
  }, 2_000)
})

process.on('SIGINT', () => {
  server.close()
  process.exit(130)
})
