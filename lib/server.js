// 本机 HTTP 门面：让别的进程（SurfCore 桥接、AuraLife 之类的插件、任何 OpenAI 客户端）
// 不用接插件也能用同一张嘴。
//
//   GET  /health              —— 活着吗、voxd 通不通
//   GET  /v1/voices           —— 音色清单（转发 voxd）
//   POST /v1/audio/speech     —— OpenAI 兼容：{ model|voice, input, response_format } → 音频字节
//   POST /speak               —— 本插件自有：{ text, emotion, mouth } → JSON（含落盘路径与可播放 URL）
//   GET  /last.wav            —— 最近一次合成
//   GET  /files/<name>.wav    —— 任意一次的合成（给界面直接播）

import http from 'node:http'
import fs from 'node:fs'

const MAX_BODY = 1024 * 1024 // 这里只收文字，1MB 足够

function sendJson(res, code, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) return resolve({})
      try {
        resolve(JSON.parse(text))
      } catch (error) {
        reject(new Error(`请求体不是合法 JSON：${error?.message ?? error}`))
      }
    })
    req.on('error', reject)
  })
}

export function startServer({ host = '127.0.0.1', port = 8790, log = () => {}, handlers = {} }) {
  const { status, speak, voices, findFile, stackAction, diagnose } = handlers

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const route = url.pathname.replace(/\/+$/, '') || '/'
    try {
      if (req.method === 'GET' && route === '/health') {
        const base = { ok: true, ...(await status()) }
        // 诊断摘要塞进 health：别的进程想知道「这张嘴为什么不出声」时不用另开接口。
        if (diagnose) {
          try {
            const diag = await diagnose()
            base.diagnose = {
              ok: diag?.ok === true,
              problems: diag?.problems ?? 0,
              warnings: diag?.warnings ?? 0,
              summary: diag?.summary ?? '',
            }
          } catch (error) {
            base.diagnose = { ok: false, problems: 1, warnings: 0, summary: String(error?.message ?? error) }
          }
        }
        return sendJson(res, 200, base)
      }
      if (req.method === 'GET' && route === '/v1/voices') {
        return sendJson(res, 200, { voices: await voices() })
      }
      // 给本机的其它进程（比如 SurfCore 的 qq-meme / watchdog）用：声带归这个插件管，它们只管叫一声。
      if (route === '/stack') {
        if (!stackAction) return sendJson(res, 501, { ok: false, message: '这个版本没有 stack 接口' })
        const body = req.method === 'POST' ? await readBody(req) : {}
        const action = String(body.action ?? url.searchParams.get('action') ?? 'status')
        return sendJson(res, 200, { ok: true, ...(await stackAction(action)) })
      }
      if (req.method === 'POST' && route === '/v1/audio/speech') {
        const body = await readBody(req)
        const result = await speak({
          text: body.input ?? body.text,
          mouth: body.mouth,
          voice: body.voice ?? body.model,
          emotion: body.emotion,
          intensity: body.intensity,
          rate: body.speed,
        })
        res.writeHead(200, {
          'content-type': 'audio/wav',
          'content-length': result.wav.length,
          // 情绪标签是中文，HTTP 头只能放 latin1：这里 encode 之后再由调用方还原
          'x-voice-emotion': encodeURIComponent(result.tag || 'plain'),
          'x-file': encodeURIComponent(result.file),
          'access-control-allow-origin': '*',
        })
        return res.end(result.wav)
      }
      if (req.method === 'POST' && route === '/speak') {
        const body = await readBody(req)
        const result = await speak({
          text: body.text ?? body.input,
          mouth: body.mouth,
          voice: body.voice,
          emotion: body.emotion,
          intensity: body.intensity,
          rate: body.rate,
        })
        return sendJson(res, 200, {
          ok: true,
          mouth: result.mouth,
          voice: result.voice,
          file: result.file,
          url: `/files/${encodeURIComponent(result.file.split(/[\\/]/).pop())}`,
          seconds: result.seconds,
          bytes: result.wav.length,
          tag: result.tag,
        })
      }
      if (req.method === 'GET' && route.startsWith('/files/')) {
        const name = decodeURIComponent(route.slice('/files/'.length))
        const file = typeof findFile === 'function' ? findFile(name) : ''
        if (!file || !fs.existsSync(file)) return sendJson(res, 404, { ok: false, message: '找不到这个音频' })
        const buf = fs.readFileSync(file)
        res.writeHead(200, {
          'content-type': 'audio/wav',
          'content-length': buf.length,
          'access-control-allow-origin': '*',
          'cache-control': 'no-store',
        })
        return res.end(buf)
      }
      if (req.method === 'GET' && route === '/last.wav') {
        const info = await status()
        if (!info.lastFile || !fs.existsSync(info.lastFile)) return sendJson(res, 404, { ok: false, message: '还没有合成过' })
        const buf = fs.readFileSync(info.lastFile)
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': buf.length, 'access-control-allow-origin': '*' })
        return res.end(buf)
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET,POST,OPTIONS',
          'access-control-allow-headers': 'content-type',
        })
        return res.end()
      }
      return sendJson(res, 404, { ok: false, message: `没有这个接口：${route}` })
    } catch (error) {
      return sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
    }
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.removeListener('error', reject)
      server.on('error', (error) => log(`HTTP 服务出错：${error?.message ?? error}`))
      resolve({ port: server.address().port, close: () => server.close() })
    })
  })
}
