// dsh-fish-mouth：把小鱼现成的那张嘴（voxd 8767 + Breeze 适配器 8770）接进 DSH。
//
// 以前「说话」只有 QQ 会话里能用——因为 voice_say 是 SurfCore 的 MCP 工具。
// 做成插件之后：任何会话都能发声（B站、网页、别的插件），settings 里多一页「小鱼嘴巴」，
// 本机还多一个 OpenAI 兼容的 /v1/audio/speech，AuraLife 之类只认 openai 接口的插件也能直接用。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'

import {
  VOICE_TAGS,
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
import { DEFAULT_VOXD_DIR, createStack } from './lib/stack.js'
import { startServer } from './lib/server.js'
import { runDiagnostics, summarizeDiagnostics } from './lib/diagnose.js'

export const inject = ['tools', 'webServer']

export const Config = z.object({
  enabled: z.boolean().default(true).description('启用这张嘴（关掉后工具仍注册但会拒绝出声）'),
  voxdBaseUrl: z.string().default('http://127.0.0.1:8767').description('voxd 地址（SurfCore 的语音编排服务）'),
  voice: z.string().default('breeze').description('默认音色：没在 mouths 里写音色时用它；breeze = 机灵版'),
  mouths: z
    .array(
      z.object({
        id: z.string().default(''),
        label: z.string().default(''),
        voice: z.string().default(''),
        voxdBaseUrl: z.string().default(''),
        deliverTo: z.string().default(''),
      }),
    )
    .default([])
    .description('多张嘴：养几个角色就写几条，工具调用时用 mouth 指定；留空＝只有一张默认的嘴'),
  defaultMouth: z.string().default('').description('没指定 mouth 时用哪一张（填 id 或名字，留空=第一条）'),
  intensity: z.number().default(0.7).description('情绪强度 0–1：只在这一次调用带了情绪时生效，越高越外放'),
  rate: z.number().default(1).description('语速倍率'),
  pitch: z.number().default(0).description('音高偏移（半音）'),
  padMs: z.number().default(300).description('句尾补多少毫秒静音（Breeze 不留白，太短听着像被掐断）'),
  keepFiles: z.number().default(60).description('本机最多留多少个历史 wav'),
  autoStartStack: z.boolean().default(true).description('语音链不在时自动拉起（voxd + 适配器，由本插件负责）'),
  stackConfig: z.boolean().default(false).description('（旧字段，保留兼容）'),
  voxdDir: z.string().default(DEFAULT_VOXD_DIR).description('voxd 目录（含 .venv 与 config.toml）'),
  voxdPython: z.string().default('').description('voxd 用的 python 可执行文件，留空则用 <voxdDir>/.venv/Scripts/pythonw.exe'),
  adapterPort: z.number().default(8770).description('Breeze 适配器端口'),
  breezeApiKey: z.string().default('').description('Breeze API Key（brz_ 开头；只写进本机数据目录，不进仓库）'),
  breezeVoiceId: z.string().default('voc_u3nxkd5578wc').description('Breeze 音色 id'),
  breezeModelId: z.string().default('breeze-tts-2').description('Breeze 模型 id'),
  breezeProxy: z.string().default('http://127.0.0.1:7897').description('访问 Breeze 用的本机代理，留空=直连'),
  startScript: z.string().default('').description('（旧字段，不再使用：语音链改由本插件自己拉起）'),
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
  mouths: [],
  defaultMouth: '',
  intensity: 0.7,
  rate: 1,
  pitch: 0,
  padMs: 300,
  keepFiles: 60,
  autoStartStack: true,
  stackConfig: false,
  voxdDir: DEFAULT_VOXD_DIR,
  voxdPython: '',
  adapterPort: 8770,
  breezeApiKey: '',
  breezeVoiceId: 'voc_u3nxkd5578wc',
  breezeModelId: 'breeze-tts-2',
  breezeProxy: 'http://127.0.0.1:7897',
  startScript: '',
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
    // 情绪不设默认值：该说成什么语气，由说话的这一刻自己判断，跟着每次调用传进来。
    // 老配置里如果留着 emotion，直接丢掉，免得它悄悄套在每一句话上。
    delete cfg.emotion
    cfg.intensity = Math.min(1, Math.max(0, Number(cfg.intensity) || 0))
    cfg.padMs = Math.min(3000, Math.max(0, Number(cfg.padMs) || 0))
    cfg.serverPort = Math.min(65535, Math.max(1024, Number(cfg.serverPort) || 8790))
    cfg.keepFiles = Math.min(1000, Math.max(1, Number(cfg.keepFiles) || 60))
    cfg.mouths = normalizeMouths(cfg.mouths, cfg)
  }
  applyConfig({})

  const outDir = path.join(stateDir, 'voice-out')
  let lastFile = ''
  let lastAt = 0

  /** 多张嘴：每条 {id,label,voice,voxdBaseUrl,deliverTo}；没配就用顶层 voice 合成一张「默认」。 */
  function normalizeMouths(list, base) {
    const rows = Array.isArray(list) ? list : []
    const seen = new Set()
    const out = []
    rows.forEach((row) => {
      if (!row || typeof row !== 'object') return
      const label = String(row.label ?? '').trim()
      let id = String(row.id ?? '').trim()
      if (!id) id = label ? label.toLowerCase().replace(/\s+/g, '-') : ''
      if (!id) return
      if (seen.has(id)) return
      seen.add(id)
      out.push({
        id,
        label: label || id,
        voice: String(row.voice ?? '').trim() || String(base.voice ?? 'breeze'),
        voxdBaseUrl: String(row.voxdBaseUrl ?? '').trim(),
        deliverTo: String(row.deliverTo ?? '').trim(),
      })
    })
    if (out.length) {
      const wanted = String(base.defaultMouth ?? '').trim()
      if (wanted && !out.some((m) => m.id === wanted || m.label === wanted)) base.defaultMouth = ''
      return out
    }
    // 没配多张嘴：退回单张「默认」，音色沿用顶层 voice
    return [
      {
        id: 'default',
        label: '默认',
        voice: String(base.voice ?? 'breeze'),
        voxdBaseUrl: '',
        deliverTo: String(base.deliverTo ?? ''),
      },
    ]
  }

  /** 找一张嘴：按 id / 名字精确匹配，退化到默认、再退化到第一张。 */
  function resolveMouth(name) {
    const key = String(name ?? '').trim()
    if (key) {
      const hit = cfg.mouths.find((m) => m.id === key || m.label === key) ||
        cfg.mouths.find((m) => m.id.toLowerCase() === key.toLowerCase() || m.label.toLowerCase() === key.toLowerCase())
      if (hit) return hit
      throw new Error(`没有这张嘴：${key}（现有：${cfg.mouths.map((m) => m.id).join('、')}）`)
    }
    const wanted = String(cfg.defaultMouth ?? '').trim()
    if (wanted) {
      const hit = cfg.mouths.find((m) => m.id === wanted || m.label === wanted)
      if (hit) return hit
    }
    return cfg.mouths[0]
  }

  const mouthOutDir = (mouth) => path.join(outDir, mouth.id === 'default' ? '' : mouth.id)

  /** 按文件名在所有嘴的输出目录里找一段 wav（设置页播放用）。 */
  function findWavByName(name) {
    const dirs = [outDir, ...cfg.mouths.map((m) => mouthOutDir(m))]
    for (const dir of dirs) {
      const candidate = path.join(dir, name)
      if (path.dirname(candidate) === path.resolve(dir) && fs.existsSync(candidate)) return candidate
    }
    return ''
  }

  const saveCfgFile = () => {
    if (process.env.FISH_MOUTH_NO_SAVE === '1') return '' // 测试时别污染真配置
    try {
      fs.mkdirSync(stateDir, { recursive: true })
      fs.writeFileSync(cfgFile, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8')
      return ''
    } catch (error) {
      return String(error?.message ?? error)
    }
  }

  const stackDir = path.join(stateDir, 'stack')
  // 仓库里的适配器源码（无密钥）；运行时复制到数据目录再跑，密钥写进数据目录的 config.json。
  const sourceAdapter = fileURLToPath(new URL('./stack/adapter.mjs', import.meta.url))

  const stack = createStack({ log })
  const stackOptions = () => ({
    stackDir,
    sourceAdapter,
    adapterPort: Number(cfg.adapterPort) || 8770,
    voxdDir: expandHome(cfg.voxdDir) || DEFAULT_VOXD_DIR,
    voxdPython: expandHome(cfg.voxdPython),
    voxdBaseUrl: cfg.voxdBaseUrl,
    breeze: {
      apiKey: cfg.breezeApiKey,
      voiceId: cfg.breezeVoiceId,
      modelId: cfg.breezeModelId,
      proxy: cfg.breezeProxy,
    },
  })

  const ensureStack = async () => {
    const result = await stack.ensure(stackOptions())
    if (!result.ok) log(`语音链没起来：${result.detail}`)
    return result.ok
  }
  const stackStatus = () => stack.status(stackOptions())

  // 环境诊断：跑一次要 spawn python，所以缓存 15 秒；改配置/启停语音链后作废。
  const DIAG_TTL = 15000
  let diagCache = null
  let diagAt = 0
  const diagnose = async (force = false) => {
    if (!force && diagCache && Date.now() - diagAt < DIAG_TTL) return diagCache
    diagCache = await runDiagnostics({ cfg, stackDir, outDir })
    diagAt = Date.now()
    return diagCache
  }
  const dropDiagnose = () => {
    diagCache = null
    diagAt = 0
  }
  const diagBrief = async () => {
    const diag = await diagnose(false)
    return { ok: diag.ok, problems: diag.problems, warnings: diag.warnings, summary: summarizeDiagnostics(diag) }
  }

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

  async function speakText({ text, mouth, voice, emotion, intensity, rate } = {}) {
    if (cfg.enabled === false) throw new Error('这张嘴现在是关着的（设置页 → 小鱼嘴巴）')
    const content = String(text ?? '').trim()
    if (!content) throw new Error('没有要说的内容')
    if (content.length > 300) throw new Error(`太长了（${content.length} 字）：voxd 一次最多 300 字，分几句说`)
    const who = resolveMouth(mouth)
    const tag = resolveVoiceTag(emotion)
    const result = await synthesize({
      baseUrl: who.voxdBaseUrl || cfg.voxdBaseUrl,
      text: content,
      voice: voice || who.voice || cfg.voice,
      emotion: tag,
      intensity: intensity == null ? cfg.intensity : intensity,
      rate: rate == null ? cfg.rate : rate,
      pitch: cfg.pitch,
      ensureStack: cfg.autoStartStack ? ensureStack : undefined,
      log,
    })
    const wav = padWavTail(result.wav, cfg.padMs)
    const file = await saveWav(mouthOutDir(who), wav, { keep: cfg.keepFiles })
    lastFile = file
    lastAt = Date.now()
    return {
      wav,
      file,
      url: `http://127.0.0.1:${cfg.serverPort}/files/${path.basename(file)}`,
      mouth: who.id,
      voice: voice || who.voice || cfg.voice,
      tag: result.tag,
      seconds: wavSeconds(wav),
      chars: content.length,
    }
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
    const current = resolveMouth('')
    return {
      enabled: cfg.enabled !== false,
      voxd,
      voxdBaseUrl: cfg.voxdBaseUrl,
      voice: current.voice,
      voices,
      mouths: cfg.mouths.map((m) => ({
        id: m.id,
        label: m.label,
        voice: m.voice,
        voxdBaseUrl: m.voxdBaseUrl || cfg.voxdBaseUrl,
        deliverTo: m.deliverTo || cfg.deliverTo || '',
        current: m.id === current.id,
      })),
      defaultMouth: current.id,
      emotionMode: 'caller',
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
      stack: await stackStatus(),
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
          '语气由说这句话的此刻决定——想带情绪就传 emotion，不传就是平常说话。' +
          '养了几个角色就传 mouth 指定是谁在说（不传＝默认那张嘴）。' +
          'deliver=true 会真的发到 QQ（默认发给那张嘴配的 deliverTo）。',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '要说的话（1–300 字，口语一点）' },
            mouth: { type: 'string', description: '哪一张嘴（角色 id 或名字，见 mouth_status 的 mouths）；不传＝默认那张' },
            emotion: {
              type: 'string',
              description:
                '这一次要说的语气：笑/开心/兴奋/温柔/小声/敷衍/不耐烦/认真/惊讶/叹气/难过/平静（傲娇这类会自动归到最接近的）；不传＝平常说话',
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
          const who = cfg.mouths.find((m) => m.id === spoken.mouth)
          const out = {
            ok: true,
            mouth: spoken.mouth,
            voice: spoken.voice,
            file: spoken.file,
            url: spoken.url,
            seconds: spoken.seconds,
            chars: spoken.chars,
            emotion: spoken.tag || '',
          }
          if (args.deliver === true) {
            const target = String(args.to || who?.deliverTo || cfg.deliverTo || '').trim()
            if (!target) throw new Error(`没有投递目标：传 to，或在设置里给这张嘴填「投递目标」（已合成，文件在 ${spoken.file}）`)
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
        description: '看这些嘴的现状：voxd 通不通、每张嘴的音色、本机端口、最近一次合成的文件、能不能发 QQ。',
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

  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'mouth_stack',
        description:
          '管这张嘴背后的语音链（voxd 8767 + Breeze 适配器 8770）。' +
          'action="status" 看两个进程在不在、是不是本插件起的；"start" 拉起来；"stop" 停掉本插件起的；"restart" 重来一遍。',
        parameters: {
          type: 'object',
          properties: { action: { type: 'string', enum: ['status', 'start', 'stop', 'restart'] } },
          required: ['action'],
          additionalProperties: false,
        },
        output: stringOutput,
        execute: async (args) => {
          dropDiagnose()
          if (args.action === 'start') {
            const started = await stack.ensure(stackOptions())
            return JSON.stringify({ ...started, stack: await stackStatus() })
          }
          if (args.action === 'stop') {
            const stopped = await stack.stop(stackOptions())
            return JSON.stringify({ ...stopped, stack: await stackStatus() })
          }
          if (args.action === 'restart') {
            const stopped = await stack.stop(stackOptions())
            const started = await stack.ensure(stackOptions())
            return JSON.stringify({ stopped, ...started, stack: await stackStatus() })
          }
          return JSON.stringify(await stackStatus())
        },
      }),
    'fish-mouth: stack tool',
  )

  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'mouth_diagnose',
        description:
          '检查这张嘴现在缺什么：voxd 目录/它的 Python、voxd 端口、Breeze 适配器、Breeze API Key、目录权限、能不能发 QQ。' +
          '只报告不安装。声音出不来、或者别人刚装完不知道缺什么时用。',
        parameters: {
          type: 'object',
          properties: { force: { type: 'boolean', description: 'true = 跳过 15 秒缓存重新查' } },
          additionalProperties: false,
        },
        output: stringOutput,
        execute: async (args) => JSON.stringify(await diagnose(args?.force === true)),
      }),
    'fish-mouth: diagnose tool',
  )

  // ---------------- 设置页接口 /api/fish-mouth/* ----------------

  const WRITABLE = {
    enabled: 'boolean',
    voxdBaseUrl: 'string',
    voice: 'string',
    mouths: 'json',
    defaultMouth: 'string',
    intensity: 'number',
    rate: 'number',
    pitch: 'number',
    padMs: 'number',
    keepFiles: 'number',
    autoStartStack: 'boolean',
    voxdDir: 'string',
    voxdPython: 'string',
    adapterPort: 'number',
    breezeApiKey: 'string',
    breezeVoiceId: 'string',
    breezeModelId: 'string',
    breezeProxy: 'string',
    startScript: 'string',
    serverEnabled: 'boolean',
    serverPort: 'number',
    snowlumaHttpUrl: 'string',
    snowlumaToken: 'string',
    deliverTo: 'string',
  }
  const SECRET_KEYS = new Set(['snowlumaToken', 'breezeApiKey'])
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
        } else if (kind === 'json') next[key] = raw
        else next[key] = typeof raw === 'string' ? raw.trim() : String(raw ?? '')
        if (SECRET_KEYS.has(key) && String(next[key] ?? '').includes('****')) {
          delete next[key]
          continue
        }
        changed.push(key)
      }
      applyConfig(next)
      dropDiagnose()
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
    if (req.method === 'GET' && route === '/stack') {
      return sendJson(res, 200, { ok: true, stack: await stackStatus() })
    }
    if (req.method === 'GET' && route === '/diagnose') {
      const force = ['1', 'true', 'yes'].includes(String(url.searchParams.get('force') ?? '').toLowerCase())
      return sendJson(res, 200, { ok: true, diagnose: await diagnose(force) })
    }
    if (req.method === 'POST' && route === '/stack') {
      const body = await readBody(req)
      const action = String(body.action ?? 'status')
      dropDiagnose()
      if (action === 'start') return sendJson(res, 200, { ok: true, ...(await stack.ensure(stackOptions())), stack: await stackStatus() })
      if (action === 'stop') return sendJson(res, 200, { ok: true, ...(await stack.stop(stackOptions())), stack: await stackStatus() })
      if (action === 'restart') {
        const stopped = await stack.stop(stackOptions())
        const started = await stack.ensure(stackOptions())
        return sendJson(res, 200, { ok: started.ok, stopped, ...started, stack: await stackStatus() })
      }
      return sendJson(res, 400, { ok: false, message: `action 只能是 start / stop / restart，收到 ${action}` })
    }
    if (req.method === 'GET' && route === '/voices') {
      try {
        return sendJson(res, 200, { ok: true, voices: await listVoices(cfg.voxdBaseUrl) })
      } catch (error) {
        return sendJson(res, 200, { ok: false, message: String(error?.message ?? error), voices: [] })
      }
    }
    if (req.method === 'GET' && route === '/file') {
      // 让设置页能直接在浏览器里播：/api/fish-mouth/file?f=voice-xxx.wav
      const name = path.basename(String(url.searchParams.get('f') ?? ''))
      if (!name || !/^[\w.-]+\.wav$/i.test(name)) return sendJson(res, 400, { ok: false, message: '文件名不合法' })
      const found = findWavByName(name)
      if (!found) return sendJson(res, 404, { ok: false, message: '找不到这个音频' })
      const buf = fs.readFileSync(found)
      res.writeHead(200, {
        'content-type': 'audio/wav',
        'content-length': buf.length,
        'cache-control': 'no-store',
        'accept-ranges': 'none',
      })
      return res.end(buf)
    }
    if (req.method === 'POST' && route === '/test') {
      const body = await readBody(req)
      const started = Date.now()
      const spoken = await speakText({
        text: body.text || '喂，听得到吗？本鲸在写代码呢。',
        mouth: body.mouth,
        emotion: body.emotion,
        intensity: body.intensity,
      })
      return sendJson(res, 200, {
        ok: true,
        elapsedMs: Date.now() - started,
        mouth: spoken.mouth,
        voice: spoken.voice,
        file: spoken.file,
        url: `/api/fish-mouth/file?f=${encodeURIComponent(path.basename(spoken.file))}`,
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
            return {
              voxd: info.voxd,
              voice: info.voice,
              port: info.serverPort,
              mouth: info.defaultMouth,
              defaultMouth: info.defaultMouth,
              mouths: info.mouths,
              lastFile: info.lastFile,
            }
          },
          voices: () => listVoices(cfg.voxdBaseUrl),
          speak: async (args) => speakText(args),
          findFile: (name) => findWavByName(name),
          diagnose: async () => {
            const diag = await diagnose(false)
            return { ok: diag.ok, problems: diag.problems, warnings: diag.warnings, summary: summarizeDiagnostics(diag) }
          },
          stackAction: async (action) => {
            if (action === 'stop') return stack.stop(stackOptions())
            if (action === 'restart') {
              const stopped = await stack.stop(stackOptions())
              const started = await stack.ensure(stackOptions())
              return { stopped, ...started, stack: await stackStatus() }
            }
            const started = await stack.ensure(stackOptions())
            return { ...started, stack: await stackStatus() }
          },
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
