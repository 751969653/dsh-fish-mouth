// dsh-fish-mouth：把小鱼现成的那张嘴（voxd 8767 + Breeze 适配器 8770）接进 DSH。
//
// 以前「说话」只有 QQ 会话里能用——因为 voice_say 是 SurfCore 的 MCP 工具。
// 做成插件之后：任何会话都能发声（B站、网页、别的插件），settings 里多一页「小鱼嘴巴」，
// 本机还多一个 OpenAI 兼容的 /v1/audio/speech，AuraLife 之类只认 openai 接口的插件也能直接用。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import z from '@deepseek-ai/schemastery'

import {
  VOICE_TAGS,
  createStackStarter,
  deliverToQq,
  expandHome,
  findSnowlumaToken,
  listVoices,
  padWavTail,
  parseTarget,
  resolveVoiceTag,
  saveWav,
  synthesize,
  wavSeconds,
} from './lib/mouth.js'
import { startServer } from './lib/server.js'

export const inject = ['tools', 'webServer']

export const Config = z.object({
  enabled: z.boolean().default(true).description('启用这张嘴（关掉后工具仍注册但会拒绝出声）'),
  voxdBaseUrl: z.string().default('http://127.0.0.1:8767').description('voxd 地址（SurfCore 的语音编排服务）'),
  voice: z.string().default('breeze').description('音色：breeze = 机灵版（默认）；也可填 voxd /v1/voices 里的其它名字'),
  emotion: z.string().default('').description('默认情绪：笑/开心/兴奋/温柔/小声/敷衍/不耐烦/认真/惊讶/叹气/难过/平静，留空=平时说话'),
  intensity: z.number().default(0.7).description('情绪强度 0–1：越高越外放，0.85 以上 voxd 会再加一句「情绪更强烈一些」'),
  rate: z.number().default(1).description('语速倍率'),
  pitch: z.number().default(0).description('音高偏移（半音）'),
  padMs: z.number().default(300).description('句尾补多少毫秒静音（Breeze 不留白，太短听着像被掐断）'),
  keepFiles: z.number().default(60).description('本机最多留多少个历史 wav'),
  autoStartStack: z.boolean().default(true).description('voxd 没在听时自动拉起语音链（start-voice.cjs）'),
  startScript: z
    .string()
    .default('C:/Users/jiang/surfcore/state/voice-breeze/start-voice.cjs')
    .description('语音链启动脚本（SurfCore 那份 start-voice.cjs）'),
  serverEnabled: z.boolean().default(true).description('开本机 HTTP 服务（/v1/audio/speech，给别的进程用）'),
  serverPort: z.number().default(8790).description('本机 HTTP 端口'),
  snowlumaHttpUrl: z.string().default('http://127.0.0.1:3000').description('SnowLuma OneBot HTTP 地址（发语音条到 QQ 时用）'),
  snowlumaToken: z.string().default('').description('SnowLuma access_token，留空自动从 OneBot 配置里摸'),
  deliverTo: z.string().default('').description('默认投递目标：private:QQ号 或 group:群号，留空则只落盘不发送'),
})

const stringOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

const FALLBACK_DEFAULTS = {
  enabled: true,
  voxdBaseUrl: 'http://127.0.0.1:8767',
  voice: 'breeze',
  emotion: '',
  intensity: 0.7,
  rate: 1,
  pitch: 0,
  padMs: 300,
  keepFiles: 60,
  autoStartStack: true,
  startScript: 'C:/Users/jiang/surfcore/state/voice-breeze/start-voice.cjs',
  serverEnabled: true,
  serverPort: 8790,
  snowlumaHttpUrl: 'http://127.0.0.1:3000',
  snowlumaToken: '',
  deliverTo: '',
}

export function apply(ctx, config) {
  const home = os.homedir()
  const stateDir = path.join(home, '.dsh', 'fish-mouth')
  const cfgFile = path.join(stateDir, 'config.json')
  const log = (message) => console.log(`[fish-mouth] ${message}`)

  const readCfgFile = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    } catch {
      return {}
    }
  }

  let cfg = { ...FALLBACK_DEFAULTS, ...(config ?? {}), ...readCfgFile() }
  const applyConfig = (next) => {
    cfg = { ...FALLBACK_DEFAULTS, ...cfg, ...(next ?? {}) }
    if (!VOICE_TAGS.includes(cfg.emotion)) cfg.emotion = resolveVoiceTag(cfg.emotion)
    cfg.intensity = Math.min(1, Math.max(0, Number(cfg.intensity) || 0))
    cfg.padMs = Math.min(3000, Math.max(0, Number(cfg.padMs) || 0))
    cfg.serverPort = Math.min(65535, Math.max(1024, Number(cfg.serverPort) || 8790))
    cfg.keepFiles = Math.min(1000, Math.max(1, Number(cfg.keepFiles) || 60))
  }
  applyConfig({})

  const outDir = path.join(stateDir, 'voice-out')
  let lastFile = ''
  let lastAt = 0

  const saveCfgFile = () => {
    try {
      fs.mkdirSync(stateDir, { recursive: true })
      fs.writeFileSync(cfgFile, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8')
      return ''
    } catch (error) {
      return String(error?.message ?? error)
    }
  }

  const ensureStack = createStackStarter({
    baseUrl: cfg.voxdBaseUrl,
    startScript: cfg.autoStartStack ? cfg.startScript : '',
    log,
  })

  const snowlumaDirs = [
    'C:/Users/jiang/surfcore/state',
    'D:/开源项目/SnowLuma-v2.4.2-win-x64/config',
    path.join(home, 'SnowLuma/config'),
  ]
  const tokenInfo = () => {
    const configured = String(cfg.snowlumaToken ?? '').trim()
    if (configured) return { token: configured, port: 3000, from: 'config' }
    const found = findSnowlumaToken(snowlumaDirs)
    return found ? { ...found, from: 'snowluma' } : { token: '', port: 3000, from: '' }
  }

  async function speakText({ text, voice, emotion, intensity, rate } = {}) {
    if (cfg.enabled === false) throw new Error('这张嘴现在是关着的（设置页 → 小鱼嘴巴）')
    const content = String(text ?? '').trim()
    if (!content) throw new Error('没有要说的内容')
    if (content.length > 300) throw new Error(`太长了（${content.length} 字）：voxd 一次最多 300 字，分几句说`)
    const tag = resolveVoiceTag(emotion || cfg.emotion)
    const result = await synthesize({
      baseUrl: cfg.voxdBaseUrl,
      text: content,
      voice: voice || cfg.voice,
      emotion: tag,
      intensity: intensity == null ? cfg.intensity : intensity,
      rate: rate == null ? cfg.rate : rate,
      pitch: cfg.pitch,
      ensureStack: cfg.autoStartStack ? ensureStack : undefined,
      log,
    })
    const wav = padWavTail(result.wav, cfg.padMs)
    const file = await saveWav(outDir, wav, { keep: cfg.keepFiles })
    lastFile = file
    lastAt = Date.now()
    return { wav, file, tag: result.tag, seconds: wavSeconds(wav), chars: content.length }
  }

  async function status() {
    const voxd = await ensureStackProbe()
    let voices = 0
    if (voxd) {
      try {
        voices = (await listVoices(cfg.voxdBaseUrl, 4000)).length
      } catch {
        voices = 0
      }
    }
    return {
      enabled: cfg.enabled !== false,
      voxd,
      voxdBaseUrl: cfg.voxdBaseUrl,
      voice: cfg.voice,
      voices,
      emotion: cfg.emotion || '',
      serverPort: cfg.serverEnabled === false ? null : cfg.serverPort,
      stateDir,
      outDir,
      lastFile,
      lastAt: lastAt || null,
      deliverTo: cfg.deliverTo || '',
      snowluma: (() => {
        const info = tokenInfo()
        return { configured: Boolean(info.token), from: info.from, httpUrl: cfg.snowlumaHttpUrl }
      })(),
      autoStartStack: cfg.autoStartStack !== false,
    }
  }

  async function ensureStackProbe() {
    try {
      const res = await fetch(`${cfg.voxdBaseUrl.replace(/\/+$/, '')}/v1/health`, { signal: AbortSignal.timeout(1200) })
      return res.ok
    } catch {
      return false
    }
  }

  // ---------------- 工具 ----------------

  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'mouth_speak',
        description:
          '用她自己的声音说一句话：合成成 wav，落盘，必要时当语音条发到 QQ。' +
          '想在网页/B站会话里「出声」、或需要递一个音频文件给别的工具时用它。' +
          'deliver=true 会真的发到 QQ（默认发给配置里的 deliverTo）。',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '要说的话（1–300 字，口语一点）' },
            emotion: {
              type: 'string',
              description: '情绪：笑/开心/兴奋/温柔/小声/敷衍/不耐烦/认真/惊讶/叹气/难过/平静（傲娇这类会自动归到最接近的）',
            },
            deliver: { type: 'boolean', description: 'true = 同时发到 QQ（需要配置 SnowLuma 与 deliverTo）' },
            to: { type: 'string', description: '只这一次的投递目标：private:QQ号 或 group:群号' },
          },
          required: ['text'],
          additionalProperties: false,
        },
        output: stringOutput,
        execute: async (args) => {
          const spoken = await speakText(args)
          const out = {
            ok: true,
            file: spoken.file,
            seconds: spoken.seconds,
            chars: spoken.chars,
            emotion: spoken.tag || '',
          }
          if (args.deliver === true) {
            const target = String(args.to || cfg.deliverTo || '').trim()
            if (!target) throw new Error(`没有投递目标：传 to，或在设置里填「默认投递目标」（已合成，文件在 ${spoken.file}）`)
            if (!parseTarget(target)) throw new Error('to 要写成 private:QQ号 或 group:群号')
            const info = tokenInfo()
            const sent = await deliverToQq({
              file: spoken.file,
              target,
              httpUrl: cfg.snowlumaHttpUrl,
              token: info.token,
            })
            out.delivered = { target, messageId: sent.messageId }
          }
          return JSON.stringify(out)
        },
      }),
    'fish-mouth: speak tool',
  )

  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'mouth_status',
        description: '看这张嘴的现状：voxd 通不通、用什么音色、本机端口、最近一次合成的文件、能不能发 QQ。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: stringOutput,
        execute: async () => JSON.stringify(await status()),
      }),
    'fish-mouth: status tool',
  )

  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'mouth_voices',
        description: '列出这张嘴能用的音色（voxd 的 /v1/voices），想知道除了 breeze 还能不能换别的时用。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: stringOutput,
        execute: async () => {
          try {
            const rows = await listVoices(cfg.voxdBaseUrl)
            return JSON.stringify({ ok: true, current: cfg.voice, voices: rows })
          } catch (error) {
            return JSON.stringify({ ok: false, error: String(error?.message ?? error) })
          }
        },
      }),
    'fish-mouth: voices tool',
  )

  // ---------------- 设置页接口 /api/fish-mouth/* ----------------

  const WRITABLE = {
    enabled: 'boolean',
    voxdBaseUrl: 'string',
    voice: 'string',
    emotion: 'string',
    intensity: 'number',
    rate: 'number',
    pitch: 'number',
    padMs: 'number',
    keepFiles: 'number',
    autoStartStack: 'boolean',
    startScript: 'string',
    serverEnabled: 'boolean',
    serverPort: 'number',
    snowlumaHttpUrl: 'string',
    snowlumaToken: 'string',
    deliverTo: 'string',
  }
  const SECRET_KEYS = new Set(['snowlumaToken'])
  const maskCfg = () => {
    const out = { ...cfg }
    for (const key of SECRET_KEYS) {
      const value = String(out[key] ?? '')
      out[key] = value ? `${value.slice(0, 4)}****${value.slice(-3)}` : ''
      out[`${key}Set`] = Boolean(value)
    }
    return out
  }
  const sendJson = (res, code, payload) => {
    const body = JSON.stringify(payload)
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  }
  const readBody = (req) =>
    new Promise((resolve, reject) => {
      let size = 0
      const chunks = []
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > 2 * 1024 * 1024) {
          reject(new Error('请求体太大'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8').trim()
          resolve(text ? JSON.parse(text) : {})
        } catch (error) {
          reject(new Error(`请求体不是合法 JSON：${error?.message ?? error}`))
        }
      })
      req.on('error', reject)
    })
  const sameOrigin = (req) => {
    const origin = req.headers.origin
    if (!origin) return true
    try {
      const { hostname } = new URL(origin)
      return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1'
    } catch {
      return false
    }
  }

  async function handleApi(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1')
    const route = url.pathname.replace(/^\/api\/fish-mouth/, '').replace(/\/+$/, '') || '/'

    if (req.method === 'GET' && route === '/status') {
      return sendJson(res, 200, { ok: true, ...(await status()), config: maskCfg() })
    }
    if (req.method === 'GET' && route === '/config') {
      return sendJson(res, 200, { ok: true, config: maskCfg(), emotions: VOICE_TAGS })
    }
    if (req.method === 'POST' && route === '/config') {
      const body = await readBody(req)
      const next = { ...cfg }
      const changed = []
      for (const [key, kind] of Object.entries(WRITABLE)) {
        if (!(key in body)) continue
        const raw = body[key]
        if (kind === 'boolean') next[key] = raw === true || raw === 'true'
        else if (kind === 'number') {
          const num = Number(raw)
          if (!Number.isFinite(num)) throw new Error(`${key} 需要是数字`)
          next[key] = num
        } else next[key] = typeof raw === 'string' ? raw.trim() : String(raw ?? '')
        if (SECRET_KEYS.has(key) && String(next[key] ?? '').includes('****')) {
          delete next[key]
          continue
        }
        changed.push(key)
      }
      applyConfig(next)
      const writeError = saveCfgFile()
      const restartRequired = ['serverEnabled', 'serverPort'].some((key) => changed.includes(key))
        ? ['改了本机服务端口或开关，重启 DSH 之后才会生效']
        : []
      return sendJson(res, 200, {
        ok: !writeError,
        message: writeError ? `配置已生效但没写进文件：${writeError}` : '已保存',
        changed,
        restartRequired,
        config: maskCfg(),
        status: await status(),
      })
    }
    if (req.method === 'GET' && route === '/voices') {
      try {
        return sendJson(res, 200, { ok: true, voices: await listVoices(cfg.voxdBaseUrl) })
      } catch (error) {
        return sendJson(res, 200, { ok: false, message: String(error?.message ?? error), voices: [] })
      }
    }
    if (req.method === 'POST' && route === '/test') {
      const body = await readBody(req)
      const started = Date.now()
      const spoken = await speakText({
        text: body.text || '喂，听得到吗？本鲸在写代码呢。',
        emotion: body.emotion,
        intensity: body.intensity,
      })
      return sendJson(res, 200, {
        ok: true,
        elapsedMs: Date.now() - started,
        file: spoken.file,
        seconds: spoken.seconds,
        emotion: spoken.tag || '',
        audio: `data:audio/wav;base64,${spoken.wav.toString('base64')}`,
      })
    }
    return sendJson(res, 404, { ok: false, message: `没有这个接口：${route}` })
  }

  try {
    ctx.effect(
      () =>
        ctx.webServer.register({
          kind: 'prefix',
          path: '/api/fish-mouth',
          handler: async (req, res) => {
            if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, message: '只接受本机同源请求' })
            try {
              await handleApi(req, res)
            } catch (error) {
              sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
            }
          },
        }),
      'fish-mouth: /api/fish-mouth 路由',
    )
  } catch (error) {
    log(`设置页接口没挂上：${error?.message ?? error}`)
  }

  // ---------------- 本机 HTTP（OpenAI 兼容） ----------------

  if (cfg.serverEnabled !== false) {
    ctx.effect(() => {
      let disposed = false
      let handle
      startServer({
        host: '127.0.0.1',
        port: cfg.serverPort,
        log,
        handlers: {
          status: async () => {
            const info = await status()
            return { voxd: info.voxd, voice: info.voice, port: info.serverPort, lastFile: info.lastFile }
          },
          voices: () => listVoices(cfg.voxdBaseUrl),
          speak: async (args) => speakText(args),
        },
      })
        .then((server) => {
          if (disposed) {
            server.close()
            return
          }
          handle = server
          log(`HTTP 服务已启动 http://127.0.0.1:${server.port}（POST /v1/audio/speech）`)
        })
        .catch((error) => log(`HTTP 服务启动失败（端口 ${cfg.serverPort}）：${error?.message ?? error}`))
      return () => {
        disposed = true
        handle?.close()
      }
    }, 'fish-mouth: http server')
  }

  const voiceInfo = cfg.voice === 'breeze' ? '机灵版' : cfg.voice
  log(`已就绪：音色 ${voiceInfo}，voxd ${cfg.voxdBaseUrl}，端口 ${cfg.serverEnabled === false ? '关' : cfg.serverPort}`)
  saveCfgFile()
}
