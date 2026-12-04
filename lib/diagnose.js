// 「环境诊断」——只报告，不代劳。
//
// 这张嘴要出声，得靠插件外面三样东西：voxd 的运行时（Python + 那个包）、Breeze 的 API Key、
// 还有能跑 node 的宿主。缺一样时不该是「点了没反应」或者一句英文报错，而是明确告诉用户
// 缺什么、去哪儿弄、弄完点一下「重新检查」。
//
// 所以这里只做检查：不下载、不安装、不改别人的环境。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { expandHome } from './mouth.js'
import { probeAdapter, probePort } from './stack.js'

const STATUS = { ok: 'ok', warn: 'warn', fail: 'fail', skip: 'skip' }

/** 跑一条命令，拿 stdout；超时/非零退出都当失败，但把 stderr 带回来。 */
function run(exe, args, { cwd, timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    let settled = false
    const done = (payload) => {
      if (settled) return
      settled = true
      resolve(payload)
    }
    let child
    try {
      child = spawn(exe, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      done({ ok: false, out: '', err: String(error?.message ?? error) })
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      done({ ok: false, out: out.trim(), err: `超过 ${timeoutMs}ms 没响应` })
    }, timeoutMs)
    child.stdout?.on('data', (chunk) => {
      out += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      err += String(chunk)
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      done({ ok: false, out: out.trim(), err: String(error?.message ?? error) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      done({ ok: code === 0, out: out.trim(), err: err.trim() })
    })
  })
}

/** voxd 的运行时在哪：配置的 → 虚拟环境的 → PATH 里的 python。和 stack.js 保持同一顺序。 */
export function pythonCandidates({ voxdDir, python }) {
  const list = []
  if (python) list.push(expandHome(python))
  const dir = expandHome(voxdDir || '')
  if (dir) {
    list.push(path.join(dir, '.venv', 'Scripts', process.platform === 'win32' ? 'pythonw.exe' : 'python'))
  }
  list.push(process.platform === 'win32' ? 'python.exe' : 'python3')
  return [...new Set(list.filter(Boolean))]
}

async function checkVoxdDir({ voxdDir }) {
  const dir = expandHome(voxdDir || '')
  const base = {
    id: 'voxd-dir',
    label: 'voxd 运行时目录',
    reference: 'voxd 是这张嘴自己的语音服务（Python）。它不随插件发布，需要单独放一份。',
  }
  if (!dir) {
    return {
      ...base,
      status: STATUS.fail,
      detail: '没有配置「voxd 目录」',
      hint: '在设置里把「voxd 目录」填成你放 voxd 的那个文件夹（里面应该有 config.toml 和 voxd/）。',
    }
  }
  if (!fs.existsSync(dir)) {
    return {
      ...base,
      status: STATUS.fail,
      detail: `目录不存在：${dir}`,
      hint: '这个默认路径是插件作者机器上的。换成你自己的 voxd 目录；没有 voxd 的话，这张嘴只能合成不了声音。',
    }
  }
  const hasConfig = fs.existsSync(path.join(dir, 'config.toml'))
  const hasPkg = fs.existsSync(path.join(dir, 'voxd'))
  if (!hasConfig || !hasPkg) {
    const missing = [!hasConfig ? 'config.toml' : '', !hasPkg ? 'voxd/' : ''].filter(Boolean).join('、')
    return {
      ...base,
      status: STATUS.fail,
      detail: `目录在，但缺 ${missing}：${dir}`,
      hint: '确认「voxd 目录」指的是 voxd 的根目录（config.toml 就在它下面）。',
    }
  }
  return { ...base, status: STATUS.ok, detail: dir }
}

async function checkVoxdRuntime({ voxdDir, voxdPython }) {
  const base = {
    id: 'voxd-runtime',
    label: 'voxd 的 Python',
    reference: '插件用这个解释器执行：python -m voxd --config config.toml',
  }
  const candidates = pythonCandidates({ voxdDir, python: voxdPython })
  const wantedCwd = expandHome(voxdDir || '')
  // cwd 不存在时 spawn 会直接 ENOENT，看起来像「解释器坏了」，所以先确认目录在不在。
  const cwd = wantedCwd && fs.existsSync(wantedCwd) ? wantedCwd : undefined
  const tried = []
  for (const exe of candidates) {
    const version = await run(exe, ['-c', 'import sys;print(sys.version.split()[0])'], { timeoutMs: 6000 })
    if (!version.ok) {
      tried.push(`${exe}（跑不起来：${version.err || '无输出'}）`)
      continue
    }
    const voxd = await run(exe, ['-c', 'import voxd;print(getattr(voxd,"__version__","voxd"))'], {
      cwd,
      timeoutMs: 8000,
    })
    if (!voxd.ok) {
      tried.push(`${exe}（Python ${version.out} 能跑，但 import voxd 失败：${voxd.err || '无输出'}）`)
      continue
    }
    return { ...base, status: STATUS.ok, detail: `Python ${version.out} · voxd ${voxd.out || '?' } · ${exe}` }
  }
  return {
    ...base,
    status: STATUS.fail,
    detail: tried.length ? `都不行：${tried.join('；')}` : '没找到可用的 python',
    hint:
      '优先用 voxd 目录里的虚拟环境（.venv/Scripts/pythonw.exe）。实在没有就在设置里把「voxd 的 Python」' +
      '填成那个能 import voxd 的解释器；voxd 没装的话，在 voxd 目录里装一次。',
  }
}

async function checkVoxdPort({ cfg }) {
  const raw = String(cfg.voxdBaseUrl || '').trim()
  let port = 8767
  try {
    port = Number(new URL(raw).port) || 8767
  } catch {
    port = 8767
  }
  const url = raw || `http://127.0.0.1:${port}`
  const up = await probePort(port)
  const auto = cfg.autoStartStack !== false
  const base = { id: 'voxd-port', label: `voxd 端口 ${port}`, reference: '插件会在这里等 voxd 起来。' }
  if (up) return { ...base, status: STATUS.ok, detail: `在听（${url}）` }
  return {
    ...base,
    status: auto ? STATUS.warn : STATUS.fail,
    detail: '没在听',
    hint: auto
      ? '不用管：第一次说话（或点「启动」）时插件会自己把它拉起来。'
      : '「自动拉起语音链」是关着的，得手动点面板上的「启动」。',
  }
}

async function checkAdapter({ cfg, stackDir }) {
  const port = Number(cfg.adapterPort) || 8770
  const base = {
    id: 'adapter',
    label: `Breeze 适配器 ${port}`,
    reference: 'Node 小服务，把语气塞进 Breeze 的 instructions。脚本从插件目录复制到数据目录再跑。',
  }
  const up = await probePort(port)
  const healthy = up ? await probeAdapter(`http://127.0.0.1:${port}`) : false
  const script = fs.existsSync(path.join(stackDir, 'adapter.mjs'))
  if (healthy) return { ...base, status: STATUS.ok, detail: `在听/${port}，/health 正常` }
  if (up) {
    return {
      ...base,
      status: STATUS.warn,
      detail: `端口 ${port} 在听，但 /health 没答上来`,
      hint: `看日志：${path.join(stackDir, 'adapter.err.log')}`,
    }
  }
  return {
    ...base,
    status: cfg.autoStartStack !== false ? STATUS.warn : STATUS.fail,
    detail: script ? '没在听（脚本已铺好，等拉起）' : '没在听（脚本还没铺）',
    hint:
      cfg.autoStartStack !== false
        ? '第一次说话（或点「启动」）时插件会把它拉起来。'
        : '「自动拉起语音链」关着，得手动点「启动」。',
  }
}

function checkBreezeKey({ cfg }) {
  const base = {
    id: 'breeze-key',
    label: 'Breeze 的 API Key',
    reference: '音色是 Breeze 云端的；请求时要带上你自己的 key（不随插件发布，也不进仓库）。',
  }
  const key = String(cfg.breezeApiKey ?? '').trim()
  if (!key) {
    return {
      ...base,
      status: STATUS.fail,
      detail: '没填',
      hint: '去 breezeblue.ai 登录拿一个 key（brz_ 开头），粘到设置页「Breeze API Key」；没有 key 就合成不了声音。',
    }
  }
  const voiceId = String(cfg.breezeVoiceId ?? '').trim()
  const modelId = String(cfg.breezeModelId ?? '').trim()
  if (!voiceId || !modelId) {
    return {
      ...base,
      status: STATUS.warn,
      detail: `key 已填；${!voiceId ? '音色 id 空' : ''}${!voiceId && !modelId ? '、' : ''}${!modelId ? '模型 id 空' : ''}`,
      hint: '留空会用插件默认值（breeze-tts-2 + 默认音色）；换别人的音色就填他自己的 voice id。',
    }
  }
  return { ...base, status: STATUS.ok, detail: `key 已填（${key.slice(0, 4)}****${key.slice(-3)}）· ${voiceId} · ${modelId}` }
}

function checkWritable({ dir, id, label, reference, hint }) {
  const base = { id, label, reference }
  try {
    fs.mkdirSync(dir, { recursive: true })
    const probe = path.join(dir, '.write-test')
    fs.writeFileSync(probe, 'ok')
    const back = fs.readFileSync(probe, 'utf8')
    fs.rmSync(probe, { force: true })
    if (back !== 'ok') throw new Error('读回来不一样')
    return { ...base, status: STATUS.ok, detail: dir }
  } catch (error) {
    return { ...base, status: STATUS.fail, detail: `${dir}（${String(error?.message ?? error)}）`, hint }
  }
}

function checkDeliver({ cfg }) {
  const base = {
    id: 'deliver',
    label: '发到 QQ（可选）',
    reference: '只合成声音不需要它；要让 mouth_speak 顺手发到 QQ 才需要。',
  }
  const target = String(cfg.deliverTo ?? '').trim()
  if (target) return { ...base, status: STATUS.ok, detail: target }
  return {
    ...base,
    status: STATUS.warn,
    detail: '没设投递目标：默认只合成 wav，不发出去',
    hint: '想直接发 QQ，就在设置里填「投递目标」（private:QQ号 或 group:群号），并确认 SnowLuma 那边有 token。',
  }
}

export async function runDiagnostics({ cfg, stackDir, outDir }) {
  const checks = []
  checks.push({
    id: 'node',
    label: '宿主 Node',
    status: STATUS.ok,
    detail: `${process.version} · ${process.platform}${process.arch ? ' / ' + process.arch : ''}`,
    reference: '适配器是 node 脚本，用宿主自己（或 PATH 里的 node）跑。',
  })
  checks.push(await checkVoxdDir({ voxdDir: cfg.voxdDir }))
  checks.push(await checkVoxdRuntime({ voxdDir: cfg.voxdDir, voxdPython: cfg.voxdPython }))
  checks.push(await checkVoxdPort({ cfg }))
  checks.push(await checkAdapter({ cfg, stackDir }))
  checks.push(checkBreezeKey({ cfg }))
  checks.push(
    checkWritable({
      dir: stackDir,
      id: 'stack-dir',
      label: '数据目录可写',
      reference: '适配器脚本、它的 config.json、两个 pid 和日志都放这儿。',
      hint: '换个可写的位置（一般在 ~/.dsh/fish-mouth 下）。',
    }),
  )
  checks.push(
    checkWritable({
      dir: outDir,
      id: 'out-dir',
      label: '音频输出目录可写',
      reference: '合成好的 wav 落到这里，QQ 语音条也从这里取。',
      hint: '检查磁盘权限或换个数据目录。',
    }),
  )
  checks.push(checkDeliver({ cfg }))

  const problems = checks.filter((c) => c.status === STATUS.fail)
  const warnings = checks.filter((c) => c.status === STATUS.warn)
  return {
    ok: problems.length === 0,
    problems: problems.length,
    warnings: warnings.length,
    checkedAt: new Date().toISOString(),
    checks,
  }
}

export function summarizeDiagnostics(diag) {
  if (!diag) return ''
  const clean = (text) => String(text ?? '').replace(/[。；，]\s*$/, '')
  const bad = diag.checks.filter((c) => c.status === STATUS.fail).map((c) => c.label)
  const warn = diag.checks.filter((c) => c.status === STATUS.warn).map((c) => c.label)
  if (bad.length) return `${bad.length} 项不通：${bad.map(clean).join('、')}`
  if (warn.length) return `能用；${warn.length} 项要注意：${warn.map(clean).join('、')}`
  return '全部正常'
}
