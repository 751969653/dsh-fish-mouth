# dsh-fish-mouth · 小鱼嘴巴

把小鱼现成的那张嘴（本地 `voxd` + Breeze 云端）接进 DSH 的插件。

以前「说话」只在 QQ 会话里能用——因为那是 SurfCore 的 MCP 工具 `voice_say`。装上这个插件之后：

- **任何会话都能发声**：B站、网页、其它插件，调 `mouth_speak` 就行；
- **一个插件养好几张嘴**：每张嘴自己的音色、自己的输出目录、自己的 QQ 投递目标（养多个角色不用装第二遍）；
- **设置里多一页「小鱼嘴巴」**：音色、补静音、端口、SnowLuma 投递都能点，试听合完直接在页面里播；
- **本机多一个 OpenAI 兼容接口**：`POST /v1/audio/speech`，只认 openai tts 协议的东西（AuraLife 之类）可以直接指过来。

## 它靠什么说话

```
mouth_speak  ──►  voxd 127.0.0.1:8767  ──►  Breeze 适配器 127.0.0.1:8770  ──►  api.breeze.blue
（本插件）        （编排 / 缓存 / 把情绪翻成 instruct）      （把 instruct 塞进 instructions）
```

这两个进程现在**由本插件自己管**（2026-12-03 从 SurfCore 搬过来）：插件负责拉起、探活、就绪等待和停止，端口没变（8767 / 8770），所以 QQ 那边原有的调用一行都没改。

- 适配器脚本放在插件目录的 `stack/adapter.mjs`，运行时复制到数据目录 `~/.dsh/fish-mouth/stack/`，**Breeze 的 key 只写进数据目录的 `config.json`，不进仓库**；
- voxd 的源码和虚拟环境仍在原处（默认 `C:/Users/jiang/surfcore/state/voice-packs/voice-cloud`，可在设置里改），插件只负责启动它，不复制那 400MB 的运行时；
- SurfCore 侧（`state/mcp/qq-meme.js`、`state/watchdog.cjs`）已经改成「探 8767 → 没在听就请插件 `POST /stack`」，不再自己 spawn `start-voice.cjs`。

## 别人装之前要先准备什么

这个插件**不自带声音引擎**——它是个调度器，真正出声的两样东西得你自己准备（插件不会替你下载或安装任何东西）：

| 缺什么 | 症状 | 怎么办 |
| --- | --- | --- |
| voxd（本地 TTS 编排服务） | `voxd-dir` / `voxd-runtime` 报红，合成时连不上 8767 | 有 voxd 源码就在它的目录里建好 `.venv` 装好依赖；装到别的路径就在设置页把「voxd 目录」和「voxd 的 Python」改成你的 |
| Breeze 的 API key（`brz_` 开头） | `breeze-key` 报红，适配器回 401 | 去 breezeblue.ai 登录拿一个，填进设置页「Breeze API Key」（只存进 `~/.dsh/fish-mouth/`，不进仓库） |
| Node ≥ 22 | 插件根本装不上 | 装 Node 22+ |

三样齐了以后打开设置页「小鱼嘴巴」，最上面那块**环境诊断**会逐项告诉你通不通；也可以直接问 DSH：`mouth_diagnose`。

> 只想「出声」不挑音色的话，也可以不用这套：本机接口 `POST /speak` 前面的部分不变，把 voxd 地址换成任何 OpenAI 兼容的 TTS 服务即可。但那**不是她的声音**，所以没做内置降级。

## 工具

| 工具 | 做什么 |
| --- | --- |
| `mouth_speak` | 说一句话 → 落盘 wav，返回可播 `url`；`deliver=true` 时当语音条发到 QQ |
| `mouth_status` | 语音链通不通、默认嘴、每张嘴的音色、端口、最近一次的文件、能不能发 QQ |
| `mouth_voices` | 列出 voxd 里能用的音色 |
| `mouth_stack` | 管这条语音链：`status` / `start` / `stop` / `restart`（只停本插件自己起的进程） |
| `mouth_diagnose` | 环境诊断：voxd 目录/Python、8767、适配器、Breeze key、目录权限、投递 —— 只报告，不装东西 |

情绪词表与 voxd 的 `TAG_TABLE` 一致：`笑 / 开心 / 兴奋 / 温柔 / 小声 / 敷衍 / 不耐烦 / 认真 / 惊讶 / 叹气 / 难过 / 平静`；「傲娇」「撒娇」「吐槽」这类会自动归到最接近的一个。

**情绪不设默认值**：该用什么语气，是她说这句话的那一刻判断的，跟着每次调用传进来（设置页只管「试听语气」和「强度」）。以前那种「在设置里选一个默认情绪」的做法等于让她每句话都端着同一种腔调，是错的。

## 多张嘴

养了好几个角色、但她们共用同一条语音链时，不用装第二份插件：在设置页「谁在说」里加几行就行。

```json
{
  "mouths": [
    { "id": "dayu", "label": "大肥鱼", "voice": "breeze", "deliverTo": "private:751969653" },
    { "id": "huayan", "label": "花颜", "voice": "huayan", "deliverTo": "" }
  ],
  "defaultMouth": "dayu"
}
```

- 调用时用名字或 id 指定：`mouth_speak({ text: "…", mouth: "花颜" })`；不传就用 `defaultMouth`（再没有就第一张）。
- 每张嘴的音频落在 `~/.dsh/fish-mouth/voice-out/<id>/`，互不覆盖；`default` 那张放在 `voice-out/` 根下。
- 每张嘴可以有自己的 `voxdBaseUrl`（比如另一个端口的第二套引擎），留空用顶层的。
- `mouths` 为空时插件自动合成一张 `{ id: "default", label: "默认" }`，老配置照旧能用。
- 名字写错会直接报「没有这张嘴：X（现有：…）」，不会悄悄换成别人。

## 试听与回放

试听（以及 `mouth_speak` 的返回）都给一个**同源可播 URL**，不用自己去翻 wav 文件：

- `GET /api/fish-mouth/file?f=<name>.wav` —— 设置页里 `<audio>` 用的就是这个；
- `GET /files/<name>.wav` —— 本机 HTTP 服务上的同一份音频；
- `GET /last.wav` —— 最近一次合成。

## 本机接口

```bash
# 活着吗
curl http://127.0.0.1:8790/health

# 说一句（OpenAI 兼容；mouth 可选）
curl -X POST http://127.0.0.1:8790/v1/audio/speech \
  -H 'content-type: application/json' \
  -d '{"input":"喂，听得到吗？","voice":"breeze","emotion":"温柔","mouth":"花颜"}' \
  --output hi.wav
```

- `POST /speak` 返回 JSON（落盘路径、时长、字节数、`url`、`mouth`）
- 情绪标签通过 `x-voice-emotion` 头返回（中文，已 URL 编码）
- `POST /stack` `{"action":"start|stop|restart"}` —— 给本机其它进程用：声带归这个插件管，SurfCore 之类的只要叫一声

## 配置

设置页写盘到 `~/.dsh/fish-mouth/config.json`，字段与 `index.js` 的 `Config` 一一对应。几个值得注意的：

- `padMs`（默认 300）：Breeze 的音频末尾不留白，补一小段静音才不会被听成「话没说完」。必须补在拿到音频之后——voxd 有缓存，补在适配器里会时有时无。
- `intensity`（默认 0.7）：只在这次调用带了情绪时才生效，>0.85 会加「情绪更强烈一些」，<0.35 会加「克制一些」。
- `deliverTo`：`private:QQ号` 或 `group:群号`；`snowlumaToken` 留空会自动从 SnowLuma 的 OneBot 配置里摸。
- 语音链相关：`autoStartStack`（合成前发现没在听就自动拉起）、`voxdDir`（voxd 源码 + `.venv` 在哪）、`voxdPython`（留空＝用 `<voxdDir>/.venv/Scripts/pythonw.exe`，再找不到就试 PATH 里的 `pythonw.exe`）、`adapterPort`（默认 8770）、`breezeApiKey` / `breezeVoiceId` / `breezeModelId` / `breezeProxy`（只落地到数据目录，不进 git）。
- 测试时可以设 `FISH_MOUTH_NO_SAVE=1`，插件就不会把测试参数写回真配置。

## 依赖

零 npm 依赖，只要求 DSH 自带的 `@deepseek-ai/schemastery`（peer）。语音链另需 voxd（Python，自带虚拟环境）与网络（Breeze 经由本机代理）。

## License

MIT
