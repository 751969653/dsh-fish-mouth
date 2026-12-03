// Breeze Blue → voxd 适配器（v2）
//
// 作用：voxd 支持「通用 HTTP 引擎」契约（POST {url}/say，返回 wav 字节），
// 而 Breeze 是云端 API。这个进程只做一件事：把 voxd 的 /say 请求翻译成
// 一次 Breeze 合成调用，再把 wav 原样交回去。
//
//   voxd(8767) → 本进程(8770) → https://api.breeze.blue/v1/text-to-speech/{voiceId}
//
// 为什么用 curl 而不是 node fetch：
//   这台机器到 api.breeze.blue（Cloudflare）有一半机会卡在某个边缘 IP 上
//   （undici 10s 连接超时 / curl 25s 才通），而走本机代理或指定可用 IP 都是 1~2 秒。
//   所以这里用 curl 子进程，并做「代理 → 直连」双路 + 重试。
//
// 配置（同目录 config.json，首次没有就自动生成模板）：
//   { "apiKey": "brz_...", "voiceId": "voc_...", "modelId": "breeze-tts-2",
//     "outputFormat": "wav_24000", "maxChars": 300, "proxy": "http://127.0.0.1:7897" }
// 环境变量可覆盖：BREEZE_API_KEY / BREEZE_VOICE_ID / BREEZE_MODEL_ID / BREEZE_PORT / BREEZE_PROXY

import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = path.join(HERE, 'config.json');
const API_BASE = 'https://api.breeze.blue/v1';

const TEMPLATE = {
  apiKey: '',
  voiceId: 'voc_u3nxkd5578wc',
  modelId: 'breeze-tts-2',
  outputFormat: 'wav_24000',
  maxChars: 300,
  proxy: 'http://127.0.0.1:7897',
};

function loadConfig() {
  let saved = {};
  try {
    if (fs.existsSync(CONFIG_FILE)) saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    saved = {};
  }
  const cfg = { ...TEMPLATE, ...saved };
  if (process.env.BREEZE_API_KEY) cfg.apiKey = process.env.BREEZE_API_KEY;
  if (process.env.BREEZE_VOICE_ID) cfg.voiceId = process.env.BREEZE_VOICE_ID;
  if (process.env.BREEZE_MODEL_ID) cfg.modelId = process.env.BREEZE_MODEL_ID;
  if (process.env.BREEZE_PROXY) cfg.proxy = process.env.BREEZE_PROXY;
  return cfg;
}

if (!fs.existsSync(CONFIG_FILE)) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(TEMPLATE, null, 2) + '\n', 'utf8');
  console.log(`[breeze] 已生成配置模板：${CONFIG_FILE}（填 apiKey 后重启本进程）`);
}

const cfg = loadConfig();

// 代理是否真的在监听：启动查一次，请求失败时再查（Clash 可能中途开/关）
let proxyAlive = false;
function probeProxy() {
  const p = String(cfg.proxy || '').trim();
  if (!p) return Promise.resolve(false);
  let host = '127.0.0.1';
  let port = 0;
  try {
    const u = new URL(p.includes('://') ? p : `http://${p}`);
    host = u.hostname;
    port = Number(u.port || 80);
  } catch {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const sock = net.connect({ host, port, timeout: 600 });
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    const done = () => resolve(false);
    sock.once('error', done);
    sock.once('timeout', () => {
      sock.destroy();
      done();
    });
  });
}

function health() {
  return {
    ok: Boolean(cfg.apiKey),
    key: cfg.apiKey ? cfg.apiKey.slice(0, 6) + '…' : '',
    hasKey: Boolean(cfg.apiKey),
    voiceId: cfg.voiceId,
    modelId: cfg.modelId,
    proxy: proxyAlive ? cfg.proxy : '',
    hint: cfg.apiKey ? '' : '还没有填 Breeze API Key（brz_ 开头），填到 config.json 的 apiKey 再重启',
  };
}

// 一次 curl 调用：返回 { code, buf }
function curlOnce(args) {
  const r = spawnSync('curl.exe', args, { timeout: 150000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  const code = Number(String((r.stdout || '').toString()).trim()) || 0;
  const buf = fs.existsSync(args[2]) ? fs.readFileSync(args[2]) : Buffer.alloc(0);
  try { fs.unlinkSync(args[2]); } catch {}
  return { code, buf, stderr: String((r.stderr || '').toString()).slice(0, 200), status: r.status };
}

// 给 wav 尾巴补一小段静音。
// 原因（2026-11-26 用户反馈「群里那条语音没说完就断了」）：Breeze 的音频末尾没有留白，
// 最后一个字一收就结束；voxd 逐句合成后会直接拼下一句，QQ 转 amr 也可能吃掉最后几十毫秒，
// 听感上就像被掐断。补 260ms 静音既能当句间停顿，也能兜住转码的尾部损耗。
function padWavTail(buf, padMs = 260) {
  try {
    if (buf.length < 44 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') return buf;
    // 找 fmt 拿采样率 / 声道 / 位深，再找 data
    let pos = 12;
    let byteRate = 0;
    let blockAlign = 0;
    let dataStart = -1;
    let dataSize = 0;
    while (pos + 8 <= buf.length) {
      const id = buf.toString('latin1', pos, pos + 4);
      const size = buf.readUInt32LE(pos + 4);
      if (id === 'fmt ' && pos + 8 + 16 <= buf.length) {
        blockAlign = buf.readUInt16LE(pos + 8 + 12);
        byteRate = buf.readUInt32LE(pos + 8 + 8);
      } else if (id === 'data') {
        dataStart = pos + 8;
        dataSize = Math.min(size, buf.length - dataStart);
        break;
      }
      pos += 8 + size + (size % 2);
    }
    if (dataStart < 0 || !blockAlign || !byteRate) return buf;
    const frames = Math.max(1, Math.round((byteRate * padMs) / 1000 / blockAlign));
    const pad = Buffer.alloc(frames * blockAlign); // 全 0 = 静音
    const head = buf.subarray(0, dataStart + dataSize);
    const out = Buffer.concat([head, pad]);
    // 修正两个长度字段：RIFF 总长、data 块长
    out.writeUInt32LE(out.length - 8, 4);
    let p = 12;
    while (p + 8 <= out.length) {
      const id = out.toString('latin1', p, p + 4);
      const size = out.readUInt32LE(p + 4);
      if (id === 'data') {
        out.writeUInt32LE(out.length - (p + 8), p + 4);
        break;
      }
      p += 8 + size + (size % 2);
    }
    return out;
  } catch {
    return buf;
  }
}

async function synthesize(text, voiceHint, instruct, lang) {
  if (!cfg.apiKey) {
    const err = new Error('还没填 Breeze API Key（brz_ 开头）：填本目录 config.json 的 apiKey 后重启适配器');
    err.status = 503;
    throw err;
  }
  // voxd 会把音色条目 id（比如 "breeze"）一起塞进来，但 Breeze 只认它自己的 voc_xxx
  const raw = String(voiceHint || '').trim();
  const voiceId = /^voc_[a-z0-9]+$/i.test(raw) ? raw : String(cfg.voiceId || '').trim();
  if (!voiceId) {
    const err = new Error('没有音色 id：config.json 的 voiceId 或 voice.preset 至少给一个');
    err.status = 400;
    throw err;
  }

  const url = new URL(`${API_BASE}/text-to-speech/${encodeURIComponent(voiceId)}`);
  url.searchParams.set('output_format', cfg.outputFormat || 'wav_24000');
  url.searchParams.set('delivery', 'sync');

  const body = { text, model_id: cfg.modelId || 'breeze-tts-2' };
  if (lang) body.language_code = String(lang).slice(0, 5);
  // 固定后缀：让模型把话说完整、句尾收住。
  // 2026-11-26 用户反馈「语音没说完就结束了」——实测音频里最后一个词只分到 0.3 秒，
  // 加上 Breeze 本身不留尾部静音，听起来就像被掐断。没情绪时也要带，保证句子完整。
  const FINISH_HINT = '自然语速，把每个字说完整，句末不要突然切断。';
  body.instructions = instruct ? `${String(instruct).slice(0, 240)}。${FINISH_HINT}` : FINISH_HINT;

  const bodyFile = path.join(HERE, `.body-${process.pid}-${Date.now()}.json`);
  const outFile = path.join(HERE, `.out-${process.pid}-${Date.now()}.bin`);
  fs.writeFileSync(bodyFile, JSON.stringify(body), 'utf8');

  const base = [
    '-s', '-o', outFile, '-w', '%{http_code}',
    '--max-time', '45',
    '-H', `xi-api-key: ${cfg.apiKey}`,
    '-H', 'content-type: application/json',
    '-H', 'accept: audio/*',
    '--data-binary', `@${bodyFile}`,
    url.toString(),
  ];
  const withProxy = ['-x', String(cfg.proxy || 'http://127.0.0.1:7897'), ...base];

  proxyAlive = await probeProxy();
  // 顺序：代理（快且稳）→ 直连；各试两次
  const plans = proxyAlive ? [withProxy, base, withProxy, base] : [base, base, base];
  let last = null;
  try {
    for (const args of plans) {
      const r = curlOnce(args);
      if (r.code === 200 && r.buf.length >= 44 && r.buf.subarray(0, 4).toString('ascii') === 'RIFF') {
        return padWavTail(r.buf, Number(cfg.padTailMs ?? 260));
      }
      if (r.code === 200 && r.buf.length) {
        last = `Breeze 返回的不是 wav（${r.buf.subarray(0, 32).toString('utf8').replace(/[^\x20-\x7e]/g, '.')}）`;
      } else if (r.code && r.code !== 0) {
        last = `Breeze 合成失败 ${r.code}: ${r.buf.toString('utf8').slice(0, 240)}`;
      } else {
        last = `连不上 Breeze（curl ${r.status ?? '?'}${r.stderr ? `: ${r.stderr}` : '，网络到 Cloudflare 抖动'}）`;
      }
      await new Promise((res) => setTimeout(res, 400));
    }
    const err = new Error(last || 'Breeze 合成失败（未知原因）');
    err.status = 502;
    throw err;
  } finally {
    try { fs.unlinkSync(bodyFile); } catch {}
    try { fs.unlinkSync(outFile); } catch {}
  }
}

const PORT = Number(process.env.BREEZE_PORT || 8770);

const server = http.createServer((req, res) => {
  const sendJson = (code, obj) => {
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': payload.length });
    res.end(payload);
  };

  if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
    return sendJson(200, health());
  }

  if (req.method === 'POST' && req.url?.startsWith('/say')) {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 2_000_000) req.destroy();
    });
    req.on('end', async () => {
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        return sendJson(400, { error: 'body 必须是 JSON' });
      }
      const text = String(body.text ?? '').trim();
      if (!text) return sendJson(400, { error: 'text 不能为空' });
      const voice = body.voice || {};
      const voiceHint = voice.preset || voice.id || '';
      try {
        const t0 = Date.now();
        const wav = await synthesize(text, voiceHint, body.instruct || null, body.lang || 'zh');
        console.log(
          `[breeze] ${text.length} 字 → ${voiceHint || cfg.voiceId} | ${(wav.length / 1024).toFixed(0)}KB | ${Date.now() - t0}ms`,
        );
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length });
        res.end(wav);
      } catch (e) {
        const code = e?.status || 500;
        console.log(`[breeze] 失败 ${code}: ${e?.message || e}`);
        sendJson(code, { error: String(e?.message || e) });
      }
    });
    return undefined;
  }

  return sendJson(404, { error: '只有 GET /health 和 POST /say' });
});

probeProxy().then((alive) => {
  proxyAlive = alive;
  server.listen(PORT, '127.0.0.1', () => {
    const h = health();
    console.log(
      `[breeze] 适配器已启动 http://127.0.0.1:${PORT} | key ${h.hasKey ? '已配置' : '未配置'} | 音色 ${h.voiceId} | 代理 ${h.proxy || '不用（直连）'}`,
    );
  });
});
