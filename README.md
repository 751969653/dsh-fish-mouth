# dsh-fish-mouth · 小鱼嘴巴

把小鱼现成的那张嘴（本地 `voxd` + Breeze 云端）接进 DSH 的插件。

以前「说话」只在 QQ 会话里能用——因为那是 SurfCore 的 MCP 工具 `voice_say`。装上这个插件之后：

- **任何会话都能发声**：B站、网页、其它插件，调 `mouth_speak` 就行；
- **设置里多一页「小鱼嘴巴」**：音色、默认情绪、情绪强度、句尾补静音、端口、SnowLuma 投递，全都可以点；
- **本机多一个 OpenAI 兼容接口**：`POST /v1/audio/speech`，只认 openai tts 协议的东西（AuraLife 之类）可以直接指过来。

## 它靠什么说话

```
mouth_speak  ──►  voxd 127.0.0.1:8767  ──►  Breeze 适配器 127.0.0.1:8770  ──►  api.breeze.blue
（本插件）        （编排 / 缓存 / 把情绪翻成 instruct）      （把 instruct 塞进 instructions）
```

这两个进程由 SurfCore 的 `state/voice-breeze/start-voice.cjs` 拉起，DSH 重启不会带着它们。插件在合成前会探一下 8767，没在听就顺手叫醒（可在设置页关掉）。

## 工具

| 工具 | 做什么 |
| --- | --- |
| `mouth_speak` | 说一句话 → 落盘 wav；`deliver=true` 时当语音条发到 QQ |
| `mouth_status` | 语音链通不通、音色、端口、最近一次的文件、能不能发 QQ |
| `mouth_voices` | 列出 voxd 里能用的音色 |

情绪词表与 voxd 的 `TAG_TABLE` 一致：`笑 / 开心 / 兴奋 / 温柔 / 小声 / 敷衍 / 不耐烦 / 认真 / 惊讶 / 叹气 / 难过 / 平静`；「傲娇」「撒娇」「吐槽」这类会自动归到最接近的一个。

**情绪不设默认值**：该用什么语气，是她说这句话的那一刻判断的，跟着每次调用传进来（设置页只管「试听语气」和「强度」）。以前那种「在设置里选一个默认情绪」的做法等于让她每句话都端着同一种腔调，是错的。

## 本机接口

```bash
# 活着吗
curl http://127.0.0.1:8790/health

# 说一句（OpenAI 兼容）
curl -X POST http://127.0.0.1:8790/v1/audio/speech \
  -H 'content-type: application/json' \
  -d '{"input":"喂，听得到吗？","voice":"breeze","emotion":"温柔"}' \
  --output hi.wav
```

- `POST /speak` 返回 JSON（含落盘路径、时长、字节数）
- `GET /last.wav` 拿最近一次合成
- 情绪标签通过 `x-voice-emotion` 头返回（中文，已 URL 编码）

## 配置

设置页写盘到 `~/.dsh/fish-mouth/config.json`，字段与 `index.js` 的 `Config` 一一对应。几个值得注意的：

- `padMs`（默认 300）：Breeze 的音频末尾不留白，补一小段静音才不会被听成「话没说完」。必须补在拿到音频之后——voxd 有缓存，补在适配器里会时有时无。
- `emotion` / `intensity`：情绪经 voxd 翻成 `instruct`，是**真的**会改语气，不是标签。
- `deliverTo`：`private:QQ号` 或 `group:群号`；`snowlumaToken` 留空会自动从 SnowLuma 的 OneBot 配置里摸。

## 依赖

零 npm 依赖，只要求 DSH 自带的 `@deepseek-ai/schemastery`（peer）。

## License

MIT
