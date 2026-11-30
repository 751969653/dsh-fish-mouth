// 本地嘴的核心：探活 / 拉起语音链 / 合成 wav / 补静音 / 投递到 QQ。
//
// 语音链是 SurfCore 那边现成的两个进程：
//   voxd（127.0.0.1:8767，FastAPI）      —— 管编排、缓存、把 style.tags 翻成 instruct
//   Breeze 适配器（127.0.0.1:8770）      —— 把 instruct 塞进 Breeze 云端的 instructions
// 这里只做三件事：确保它在、把一段话变成 wav、必要时把 wav 发出去。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

// 与 voxd/engine/base.py 的 TAG_TABLE 完全一致；多一个少一个都会让 instruct 对不上。
export const VOICE_TAGS = ['笑', '开心', '兴奋', '温柔', '小声', '敷衍', '不耐烦', '认真', '惊讶', '叹气', '难过', '平静']

// 她嘴里更爱说「傲娇」「撒娇」「吐槽」，映射到最接近的官方标签，别因为一个词直接失败。
export const VOICE_TAG_ALIAS = {
  傲娇: '不耐烦',
  撒娇: '温柔',
  生气: '不耐烦',
  吐槽: '敷衍',
  高兴: '开心',
  激动: '兴奋',
  低落: '难过',
  累: '叹气',
  困: '叹气',
  疲倦: '叹气',
  耳语: '小声',
  害怕: '小声',
  轻笑: '笑',
  严肃: '认真',
  震惊: '惊讶',
  调皮: '开心',
  得意: '开心',
  无语: '敷衍',
  委屈: '难过',
  亲昵: '温柔',
  卖萌: '温柔',
  冷酷: '平静',
  正常: '平静',
}

export function resolveVoiceTag(raw) {
  const name = String(raw ?? '').trim()
  if (!name) return ''
  if (VOICE_TAGS.includes(name)) return name
  return VOICE_TAG_ALIAS[name] ?? ''
}

export function expandHome(value, home = os.homedir()) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  if (text === '~') return home
  return text.startsWith('~/') || text.startsWith('~\\') ? path.join(home, text.slice(2)) : text
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 探一下 voxd 在不在听。用 /v1/health（根路径是网页，返回 200 也说明不了问题）。 */
export async function probeVoxd(baseUrl, timeoutMs = 1200) {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/health`, { signal: AbortSignal.timeout(timeoutMs) })
    return res.ok
  } catch {
    return false
  }
}

/**
 * 语音链不在就拉起来。
 * voxd 是 pythonw 起的独立进程，DSH 重启不会带着它；它不在时合成会直接 fetch failed。
 */
export function createStackStarter({ baseUrl, startScript, log = () => {} }) {
  let inflight = null
  return async function ensureStack() {
    if (await probeVoxd(baseUrl)) return true
    if (!startScript) return false
    if (!inflight) {
      inflight = (async () => {
        try {
          const script = expandHome(startScript)
          if (!fs.existsSync(script)) {
            log(`没找到语音链启动脚本：${script}`)
            return false
          }
          const child = spawn(process.execPath, [script, 'all'], {
            cwd: path.dirname(script),
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          })
          child.unref()
        } catch (error) {
          log(`拉起语音链失败：${error?.message ?? error}`)
          return false
        }
        for (let i = 0; i < 30; i++) {
          await sleep(1000)
          if (await probeVoxd(baseUrl)) {
            // 适配器 8770 比 voxd 慢半拍，抢在它前面合成会拿到 502
            await sleep(2500)
            return true
          }
        }
        return false
      })().finally(() => {
        setTimeout(() => {
          inflight = null
        }, 10_000)
      })
    }
    return inflight
  }
}

/**
 * 给 wav 尾巴补一小段静音。
 * Breeze 的音频末尾不留白，最后一两个词又短，听起来像被掐断；QQ 转 silk 还会再吃掉几十毫秒。
 * 必须在「拿到音频之后」补，不能放到适配器里——voxd 有缓存，命中缓存时适配器那段根本不会执行。
 */
export function padWavTail(buf, padMs = 300) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 44) return buf
    if (buf.toString('latin1', 0, 4) !== 'RIFF') return buf
    let pos = 12
    let byteRate = 0
    let blockAlign = 0
    let dataStart = -1
    let dataSize = 0
    while (pos + 8 <= buf.length) {
      const id = buf.toString('latin1', pos, pos + 4)
      const size = buf.readUInt32LE(pos + 4)
      if (id === 'fmt ' && pos + 24 <= buf.length) {
        blockAlign = buf.readUInt16LE(pos + 20)
        byteRate = buf.readUInt32LE(pos + 16)
      } else if (id === 'data') {
        dataStart = pos + 8
        dataSize = Math.min(size, buf.length - dataStart)
        break
      }
      pos += 8 + size + (size % 2)
    }
    if (dataStart < 0 || !blockAlign || !byteRate || padMs <= 0) return buf
    const frames = Math.max(1, Math.round((byteRate * padMs) / 1000 / blockAlign))
    const out = Buffer.concat([buf.subarray(0, dataStart + dataSize), Buffer.alloc(frames * blockAlign)])
    out.writeUInt32LE(out.length - 8, 4)
    let q = 12
    while (q + 8 <= out.length) {
      const id = out.toString('latin1', q, q + 4)
      const size = out.readUInt32LE(q + 4)
      if (id === 'data') {
        out.writeUInt32LE(out.length - (q + 8), q + 4)
        break
      }
      q += 8 + size + (size % 2)
    }
    return out
  } catch {
    return buf
  }
}

/** wav 时长（秒），算不出来给 0。 */
export function wavSeconds(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 44) return 0
    let pos = 12
    let byteRate = 0
    let dataSize = 0
    while (pos + 8 <= buf.length) {
      const id = buf.toString('latin1', pos, pos + 4)
      const size = buf.readUInt32LE(pos + 4)
      if (id === 'fmt ' && pos + 24 <= buf.length) byteRate = buf.readUInt32LE(pos + 16)
      else if (id === 'data') {
        dataSize = Math.min(size, buf.length - (pos + 8))
        break
      }
      pos += 8 + size + (size % 2)
    }
    return byteRate ? Number((dataSize / byteRate).toFixed(2)) : 0
  } catch {
    return 0
  }
}

/**
 * 合成一段话。
 * style.tags 走 voxd 的 TAG_TABLE → instruct → Breeze 的 instructions，情绪是真的会改语气。
 */
export async function synthesize({
  baseUrl,
  text,
  voice = 'breeze',
  emotion = '',
  intensity = 0.7,
  rate = 1,
  pitch = 0,
  sr = 24000,
  timeoutMs = 150_000,
  ensureStack,
  log = () => {},
}) {
  const body = { text: String(text ?? '').trim(), voice, format: 'wav', sr }
  const tag = resolveVoiceTag(emotion)
  if (tag) body.style = { tags: [tag], intensity, rate, pitch }
  if (!body.text) throw new Error('没有要说的内容')
  if (ensureStack && !(await ensureStack())) {
    throw new Error('语音链没起来（voxd 8767），这次只能说不了')
  }

  const url = `${baseUrl.replace(/\/+$/, '')}/v1/speak/file`
  let lastErr = ''
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const buf = Buffer.from(await res.arrayBuffer())
      // 截断的 wav 也以 RIFF 开头，所以体积也要卡（正常 100 字 ≈ 200KB）
      if (res.ok && buf.length >= 60 * 1024 && buf.toString('latin1', 0, 4) === 'RIFF') {
        return { wav: buf, tag, attempts: attempt + 1 }
      }
      lastErr = res.ok
        ? `只回来 ${(buf.length / 1024).toFixed(0)}KB，像被截断了`
        : `voxd 返回 ${res.status}：${buf.toString('utf8').slice(0, 160)}`
    } catch (error) {
      lastErr = String(error?.message ?? error)
    }
    await sleep(1500 * (attempt + 1))
  }
  log(`合成失败：${lastErr}`)
  throw new Error(lastErr || '语音合成失败')
}

/** 落盘：<outDir>/voice-<ts>.wav，只留最近 keep 个。 */
export async function saveWav(outDir, wav, { keep = 60 } = {}) {
  await fsp.mkdir(outDir, { recursive: true })
  const file = path.join(outDir, `voice-${Date.now()}.wav`)
  await fsp.writeFile(file, wav)
  try {
    const files = (await fsp.readdir(outDir)).filter((name) => name.endsWith('.wav')).sort()
    const drop = files.slice(0, Math.max(0, files.length - keep))
    await Promise.all(drop.map((name) => fsp.rm(path.join(outDir, name), { force: true })))
  } catch {
    /* 清理失败不影响这次发声 */
  }
  return file
}

/** 从 SnowLuma 的 OneBot 配置里摸 access_token（用户没在设置页填时用）。 */
export function findSnowlumaToken(configDirs = []) {
  for (const dir of configDirs) {
    try {
      if (!dir || !fs.existsSync(dir)) continue
      const files = fs.readdirSync(dir).filter((name) => /^onebot_.*\.json$/i.test(name))
      for (const name of files) {
        const raw = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
        const servers = raw?.networks?.httpServers ?? raw?.httpServers ?? []
        for (const server of servers) {
          const token = String(server?.accessToken ?? '').trim()
          if (token) return { token, port: Number(server?.port) || 3000, file: path.join(dir, name) }
        }
      }
    } catch {
      /* 换下一个目录 */
    }
  }
  return null
}

const QQ_TARGET = /^(private|group):(\d{5,15})$/

export function parseTarget(target) {
  const match = QQ_TARGET.exec(String(target ?? '').trim())
  if (!match) return null
  return { kind: match[1], id: Number(match[2]) }
}

/** 把 wav 当语音条发到 QQ（SnowLuma OneBot HTTP）。 */
export async function deliverToQq({ file, target, httpUrl, token, timeoutMs = 30_000 }) {
  const parsed = parseTarget(target)
  if (!parsed) throw new Error('投递目标要写成 private:QQ号 或 group:群号')
  if (!token) throw new Error('没有 SnowLuma access_token：请在设置里填，或确认 SnowLuma 的 OneBot 配置在')
  const base = String(httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '')
  const action = parsed.kind === 'group' ? 'send_group_msg' : 'send_private_msg'
  const payload =
    parsed.kind === 'group'
      ? { group_id: parsed.id, message: [{ type: 'record', data: { file: file.replace(/\\/g, '/') } }] }
      : { user_id: parsed.id, message: [{ type: 'record', data: { file: file.replace(/\\/g, '/') } }] }
  const res = await fetch(`${base}/${action}?access_token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const json = await res.json().catch(() => ({}))
  if (json?.retcode !== 0) throw new Error(`SnowLuma 发送失败：${json?.wording ?? json?.retcode ?? res.status}`)
  return { action, id: parsed.id, messageId: json?.data?.message_id ?? null }
}

/** voxd 的音色清单（只留名字与引擎，别把整份 30KB 的 json 塞进上下文）。 */
export async function listVoices(baseUrl, timeoutMs = 8000) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/voices`, { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`voxd /v1/voices 返回 ${res.status}`)
  const json = await res.json()
  const rows = Array.isArray(json) ? json : Array.isArray(json?.voices) ? json.voices : []
  return rows.map((row) => ({
    name: String(row?.name ?? row?.id ?? ''),
    engine: String(row?.engine ?? ''),
    default: row?.default === true,
  }))
}
