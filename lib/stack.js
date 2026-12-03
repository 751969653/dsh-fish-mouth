// 语音链的两个进程——**由小嘴插件自己管**，不再归 SurfCore。
//
//   voxd（127.0.0.1:8767，Python）  —— 编排 / 缓存 / 把 style.tags 翻成 instruct
//   Breeze 适配器（127.0.0.1:8770，Node） —— 把 instruct 塞进 Breeze 云端的 instructions
//
// 插件只做「确保它在 / 把它拉起来 / 需要时停下来」这三件事：
//   · 端口已经在听 → 什么都不做（SurfCore 的 watchdog 万一先起了，也不会起第二个）
//   · 适配器从插件目录里的 stack/adapter.mjs 复制到数据目录再跑，密钥写进数据目录的 config.json，不进仓库
//   · voxd 的源码和虚拟环境仍在原处（默认 C:/Users/jiang/surfcore/state/voice-packs/voice-cloud），
//     路径可配；本插件只负责启动它，不复制 400MB 的运行时。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'

import { expandHome } from './mouth.js'

export const DEFAULT_ADAPTER_PORT = 8770
export const DEFAULT_VOXD_PORT = 8767
export const DEFAULT_VOXD_DIR = 'C:/Users/jiang/surfcore/state/voice-packs/voice-cloud'

export function probePort(port, host = '127.0.0.1', timeoutMs = 900) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    const done = (value) => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(value)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.setTimeout(timeoutMs, () => done(false))
  })
}

/** 适配器在不在：它只挂了 /health 和 /say。 */
export async function probeAdapter(baseUrl, timeoutMs = 1200) {
  try {
    const res = await fetch(`${String(baseUrl).replace(/\/+$/, '')}/health`, { signal: AbortSignal.timeout(timeoutMs) })
    return res.ok
  } catch {
    return false
  }
}

const openLog = (file) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  return fs.openSync(file, 'a')
}

const readPid = (file) => {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8').trim())
    return Number.isFinite(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

const writePid = (file, pid) => {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, String(pid), 'utf8')
  } catch {
    /* pid 文件写不进去不影响运行 */
  }
}

/** 进程还活着吗（Windows 上 process.kill(pid, 0) 也能用来探活）。 */
export function pidAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * 把适配器脚本和它的配置铺到数据目录。
 * 仓库里只有 adapter.mjs（无密钥）；真正的 apiKey 每次从插件配置写进数据目录的 config.json。
 */
export async function prepareAdapter({ stackDir, sourceAdapter, breeze = {} }) {
  await fsp.mkdir(stackDir, { recursive: true })
  const target = path.join(stackDir, 'adapter.mjs')
  let needCopy = true
  try {
    const src = await fsp.readFile(sourceAdapter)
    const cur = await fsp.readFile(target).catch(() => null)
    if (cur && Buffer.compare(src, cur) === 0) needCopy = false
    if (needCopy) await fsp.writeFile(target, src)
  } catch (error) {
    throw new Error(`适配器脚本不在：${sourceAdapter}（${String(error?.message ?? error)}）`)
  }
  const cfgFile = path.join(stackDir, 'config.json')
  const next = {
    apiKey: String(breeze.apiKey ?? '').trim(),
    voiceId: String(breeze.voiceId ?? 'voc_u3nxkd5578wc').trim(),
    modelId: String(breeze.modelId ?? 'breeze-tts-2').trim(),
    outputFormat: String(breeze.outputFormat ?? 'wav_24000').trim(),
    maxChars: Number(breeze.maxChars) || 300,
    proxy: String(breeze.proxy ?? '').trim(),
  }
  const prev = await fsp.readFile(cfgFile, 'utf8').then((t) => JSON.parse(t)).catch(() => null)
  if (!prev || JSON.stringify(prev) !== JSON.stringify(next)) {
    await fsp.writeFile(cfgFile, JSON.stringify(next, null, 2) + '\n', 'utf8')
  }
  return { adapter: target, config: cfgFile, copied: needCopy }
}

/** 该用哪个 node 跑适配器：宿主自己的 execPath 在 Electron 里可能是 app 可执行文件，优先找真 node。 */
function nodeBinary() {
  const explicit = String(process.env.FISH_MOUTH_NODE ?? '').trim()
  if (explicit) return explicit
  const exec = process.execPath || 'node'
  if (/(^|[\\/])node(\.exe)?$/i.test(exec)) return exec
  const candidates = [
    process.env.DSH_RUNTIME_NODE,
    process.env.NODE_BINARY,
    process.platform === 'win32' ? 'node.exe' : 'node',
    'node',
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (candidate === 'node' || candidate === 'node.exe') return candidate // 交给 PATH
    if (fs.existsSync(candidate)) return candidate
  }
  return exec
}

/** 拉起适配器（已经在听就不管）。 */
function spawnAdapter({ stackDir, port, log }) {
  const out = openLog(path.join(stackDir, 'adapter.log'))
  const err = openLog(path.join(stackDir, 'adapter.err.log'))
  const node = nodeBinary()
  const child = spawn(node, [path.join(stackDir, 'adapter.mjs')], {
    cwd: stackDir,
    detached: true,
    stdio: ['ignore', out, err],
    windowsHide: true,
    env: { ...process.env, BREEZE_PORT: String(port), ELECTRON_RUN_AS_NODE: '1' },
  })
  child.unref()
  writePid(path.join(stackDir, 'adapter.pid'), child.pid)
  log(`适配器已启动 pid ${child.pid}（端口 ${port}，node=${node}）`)
  return child.pid
}

/** 拉起 voxd（Python）。候选顺序：配置的 → 虚拟环境的 → PATH 里的 pythonw。 */
function voxdPythons({ voxdDir, python }) {
  const list = []
  if (python) list.push(expandHome(python))
  const venv = path.join(expandHome(voxdDir), '.venv', 'Scripts', process.platform === 'win32' ? 'pythonw.exe' : 'python')
  list.push(venv)
  list.push(process.platform === 'win32' ? 'pythonw.exe' : 'python3')
  return [...new Set(list)]
}

function spawnVoxd({ stackDir, voxdDir, python, log }) {
  const out = openLog(path.join(stackDir, 'voxd.out.log'))
  const err = openLog(path.join(stackDir, 'voxd.err.log'))
  const child = spawn(python, ['-m', 'voxd', '--config', 'config.toml'], {
    cwd: expandHome(voxdDir),
    detached: true,
    stdio: ['ignore', out, err],
    windowsHide: true,
  })
  child.unref()
  writePid(path.join(stackDir, 'voxd.pid'), child.pid)
  log(`voxd 已启动 pid ${child.pid}（${python} @ ${expandHome(voxdDir)}）`)
  return child.pid
}

/** 在 Windows 上把整棵进程树干掉（voxd 会自己开线程池/子进程）。 */
function killTree(pid) {
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } else {
      process.kill(pid) 
    }
    return true
  } catch {
    return false
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 确保两个进程都在。
 * 返回 { ok, started: [], waitedMs, detail }
 */
export function createStack({ log = () => {} } = {}) {
  let inflight = null

  async function status(options) {
    const { stackDir, adapterPort, voxdBaseUrl } = options
    const adapterUp = await probePort(adapterPort)
    const voxdUp = await probePort(Number(new URL(voxdBaseUrl).port || DEFAULT_VOXD_PORT))
    const adapterPid = readPid(path.join(stackDir, 'adapter.pid'))
    const voxdPid = readPid(path.join(stackDir, 'voxd.pid'))
    return {
      adapter: { port: adapterPort, listening: adapterUp, pid: adapterPid, ours: pidAlive(adapterPid) },
      voxd: { url: voxdBaseUrl, listening: voxdUp, pid: voxdPid, ours: pidAlive(voxdPid) },
      both: adapterUp && voxdUp,
      stackDir,
    }
  }

  async function ensure(options) {
    const { stackDir, adapterPort, voxdDir, voxdPython, breeze, voxdBaseUrl } = options
    const voxdPort = Number(new URL(voxdBaseUrl).port || DEFAULT_VOXD_PORT)
    const adapterUp = await probePort(adapterPort)
    const voxdUp = await probePort(voxdPort)
    if (adapterUp && voxdUp) return { ok: true, started: [], detail: '两个进程都在' }
    if (inflight) return inflight

    inflight = (async () => {
      const started = []
      try {
        // voxd 先起：适配器一上来就会去探它
        let voxdOk = voxdUp
        if (!voxdOk) {
          const candidates = voxdPythons({ voxdDir, python: voxdPython })
          for (const exe of candidates) {
            spawnVoxd({ stackDir, voxdDir, python: exe, log })
            started.push(`voxd:${exe}`)
            const dl = Date.now() + 20_000
            while (Date.now() < dl) {
              await sleep(700)
              if (await probePort(voxdPort)) {
                voxdOk = true
                break
              }
            }
            if (voxdOk) break
            log(`voxd 用 ${exe} 20 秒还没在听，换下一个候选`)
          }
          if (!voxdOk) {
            return {
              ok: false,
              started,
              detail: `voxd 起不来（试过 ${candidates.join(' → ')}），看 ${path.join(stackDir, 'voxd.err.log')}`,
            }
          }
        }
        await prepareAdapter({ stackDir, sourceAdapter: options.sourceAdapter, breeze })
        let adapterOk = adapterUp
        if (!adapterOk) {
          spawnAdapter({ stackDir, port: adapterPort, log })
          started.push('adapter')
        }
        // 适配器起来后还要探一次 Breeze 的代理，给它点时间就绪
        const deadline = Date.now() + 40_000
        while (Date.now() < deadline) {
          await sleep(700)
          adapterOk = adapterOk || (await probePort(adapterPort))
          if (adapterOk && voxdOk) {
            // 端口开 ≠ 就绪：/health 能答才算真起来
            for (let i = 0; i < 8; i++) {
              if (await probeAdapter(`http://127.0.0.1:${adapterPort}`)) {
                return { ok: true, started, detail: '刚拉起来' }
              }
              await sleep(600)
            }
            return { ok: true, started, detail: '端口都在听，但适配器的 /health 还没答上来' }
          }
        }
        return {
          ok: false,
          started,
          detail: `等超时了，适配器没在听（看 ${path.join(stackDir, 'adapter.err.log')}）`,
        }
      } catch (error) {
        return { ok: false, started, detail: String(error?.message ?? error) }
      } finally {
        setTimeout(() => {
          inflight = null
        }, 8000)
      }
    })()
    return inflight
  }

  /** 停掉我们自己起的进程（不是我们起的就不动，免得把 SurfCore 的进程误杀）。 */
  async function stop(options) {
    const { stackDir, adapterPort, voxdBaseUrl } = options
    const stopped = []
    const voxdPort = Number(new URL(voxdBaseUrl).port || DEFAULT_VOXD_PORT)
    for (const [name, file, port] of [
      ['adapter', 'adapter.pid', adapterPort],
      ['voxd', 'voxd.pid', voxdPort],
    ]) {
      const pid = readPid(path.join(stackDir, file))
      if (pid && pidAlive(pid)) {
        if (killTree(pid)) stopped.push(name)
        else log(`停 ${name} 失败（pid ${pid}）`)
      }
      try {
        fs.rmSync(path.join(stackDir, file), { force: true })
      } catch {
        /* ignore */
      }
    }
    // 给系统一点时间释放端口
    for (let i = 0; i < 10; i++) {
      await sleep(400)
      const a = await probePort(adapterPort)
      const v = await probePort(voxdPort)
      if (!a && !v) break
    }
    return {
      stopped,
      adapterListening: await probePort(adapterPort),
      voxdListening: await probePort(voxdPort),
    }
  }

  return { ensure, status, stop }
}