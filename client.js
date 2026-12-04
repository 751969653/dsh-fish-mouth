/**
 * dsh-fish-mouth —— 浏览器半端（设置里新增「小鱼嘴巴」一页）
 *
 * client bundle 不是 ESM，是自注册脚本：window.__ModuleLoader__.load({ id, factory })。
 * 进「设置」的方式：slots.inject('settings.section', () => slots.register({...}, () => h(Panel)))。
 * 读写配置走 host 半端的 /api/fish-mouth/* 接口。
 */
window.__ModuleLoader__.load({
  id: 'dsh-fish-mouth',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const API = '/api/fish-mouth'

    const asJson = async (res) => {
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`)
      return data
    }
    const jget = async (p) => asJson(await fetch(API + p, { credentials: 'same-origin' }))
    const jpost = async (p, body) =>
      asJson(
        await fetch(API + p, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body || {}),
        }),
      )

    const line = 'var(--dsw-alias-line-1, rgba(0,0,0,.1))'
    const box = { border: `1px solid ${line}`, borderRadius: 10, padding: '14px 16px', marginBottom: 14 }
    const rowStyle = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '7px 0' }
    const labelStyle = { opacity: 0.75, fontSize: 13 }
    const inputStyle = {
      width: 300,
      padding: '6px 8px',
      borderRadius: 8,
      border: `1px solid ${line}`,
      background: 'transparent',
      color: 'inherit',
      fontSize: 13,
      boxSizing: 'border-box',
    }
    const hint = { opacity: 0.55, fontSize: 12, marginTop: 6 }
    const btnStyle = {
      padding: '5px 10px',
      borderRadius: 8,
      border: `1px solid ${line}`,
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
      fontSize: 12,
    }
    const sectionTitle = { fontSize: 13, fontWeight: 600, margin: '0 0 6px', opacity: 0.9 }
    const badge = (ok, text) => ({
      display: 'inline-flex',
      alignItems: 'center',
      gap: 6,
      fontSize: 12,
      padding: '2px 8px',
      borderRadius: 999,
      background: ok ? 'rgba(46,160,67,.12)' : 'rgba(220,80,80,.12)',
      color: ok ? '#2ea043' : '#d04b4b',
    })

    function Switch({ on, onChange }) {
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': !!on,
          onClick: () => onChange(!on),
          style: {
            width: 40,
            height: 23,
            borderRadius: 999,
            border: 0,
            cursor: 'pointer',
            position: 'relative',
            background: on ? 'var(--dsw-alias-accent-1, #2f6df6)' : 'rgba(0,0,0,.18)',
          },
        },
        h('span', {
          style: {
            position: 'absolute',
            top: 3,
            left: on ? 20 : 3,
            width: 17,
            height: 17,
            borderRadius: '50%',
            background: '#fff',
            transition: 'left .15s',
          },
        }),
      )
    }

    function Text({ value, onSave, placeholder, type, style }) {
      const [draft, setDraft] = React.useState(value ?? '')
      React.useEffect(() => setDraft(value ?? ''), [value])
      return h('input', {
        type: type || 'text',
        value: draft,
        placeholder: placeholder || '',
        onChange: (e) => setDraft(e.target.value),
        onBlur: () => {
          if (draft !== (value ?? '')) onSave(draft)
        },
        style: style ? { ...inputStyle, ...style } : inputStyle,
      })
    }

    function Select({ value, options, onSave, style }) {
      return h(
        'select',
        {
          value: value ?? '',
          onChange: (e) => onSave(e.target.value),
          style: { ...inputStyle, width: 180, ...(style || {}) },
        },
        options.map((opt) => h('option', { key: opt.value, value: opt.value }, opt.label)),
      )
    }

    function Slider({ value, min, max, step, onSave }) {
      const [draft, setDraft] = React.useState(value)
      React.useEffect(() => setDraft(value), [value])
      return h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 10 } },
        h('input', {
          type: 'range',
          min,
          max,
          step,
          value: draft ?? min,
          onChange: (e) => setDraft(Number(e.target.value)),
          onMouseUp: () => onSave(Number(draft)),
          onTouchEnd: () => onSave(Number(draft)),
          style: { width: 180 },
        }),
        h('span', { style: { fontSize: 12, opacity: 0.7, width: 34 } }, String(Number(draft ?? min).toFixed(2))),
      )
    }

    // 语音链：voxd（8767）+ Breeze 适配器（8770），由本插件负责拉起与停止。
    function StackBox({ cfg, patch }) {
      const [stack, setStack] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const [err, setErr] = React.useState('')

      const refresh = async () => {
        try {
          const data = await jget('/stack')
          setStack(data.stack)
          setErr('')
        } catch (e) {
          setErr(String(e.message || e))
        }
      }

      React.useEffect(() => {
        refresh()
      }, [])

      const act = async (action) => {
        setBusy(action)
        try {
          const data = await jpost('/stack', { action })
          setStack(data.stack)
          setErr(data.ok ? '' : String(data.detail || data.message || '没成功'))
        } catch (e) {
          setErr(String(e.message || e))
        } finally {
          setBusy('')
        }
      }

      const dot = (up) => h('span', {
        style: {
          display: 'inline-block',
          width: 8,
          height: 8,
          borderRadius: 4,
          marginRight: 6,
          background: up ? '#2ea043' : '#d04b4b',
        },
      })
      const who = (row) => {
        if (!row) return ''
        if (row.listening && row.ours) return '在跑（本插件起的）'
        if (row.listening) return '在跑（别的进程起的）'
        return '没在跑'
      }

      return h(
        'div',
        { style: box },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 } },
          h('p', { style: { ...sectionTitle, margin: 0 } }, '语音链（这个插件自己管）'),
          h(
            'div',
            { style: { display: 'flex', gap: 8 } },
            h('button', { type: 'button', style: btnStyle, onClick: refresh, disabled: !!busy }, '刷新'),
            h(
              'button',
              { type: 'button', style: btnStyle, onClick: () => act('start'), disabled: !!busy },
              busy === 'start' ? '启动中…' : '启动',
            ),
            h(
              'button',
              { type: 'button', style: btnStyle, onClick: () => act('restart'), disabled: !!busy },
              busy === 'restart' ? '重启中…' : '重启',
            ),
            h('button', { type: 'button', style: btnStyle, onClick: () => act('stop'), disabled: !!busy }, '停止'),
          ),
        ),
        h(
          'div',
          { style: { ...rowStyle, justifyContent: 'flex-start', gap: 18, flexWrap: 'wrap' } },
          h('span', { style: labelStyle }, dot(stack?.voxd?.listening), `voxd 8767：${who(stack?.voxd)}`),
          h('span', { style: labelStyle }, dot(stack?.adapter?.listening), `适配器 ${cfg.adapterPort || 8770}：${who(stack?.adapter)}`),
        ),
        err ? h('div', { style: { fontSize: 12, color: '#d04b4b', margin: '4px 0' } }, err) : null,
        h(
          'div',
          { style: rowStyle },
          h('span', { style: labelStyle }, '没在跑时自动拉起'),
          h(Switch, { on: cfg.autoStartStack !== false, onChange: (v) => patch({ autoStartStack: v }) }),
        ),
        h(
          'div',
          { style: rowStyle },
          h('span', { style: labelStyle }, 'voxd 目录'),
          h(Text, { value: cfg.voxdDir, placeholder: '含 .venv 与 config.toml 的目录', onSave: (v) => patch({ voxdDir: v }) }),
        ),
        h(
          'div',
          { style: rowStyle },
          h('span', { style: labelStyle }, 'voxd 的 Python'),
          h(Text, { value: cfg.voxdPython, placeholder: '留空＝<voxd 目录>/.venv/Scripts/pythonw.exe', onSave: (v) => patch({ voxdPython: v }) }),
        ),
        h(
          'div',
          { style: rowStyle },
          h('span', { style: labelStyle }, '适配器端口'),
          h(Text, { value: String(cfg.adapterPort ?? 8770), onSave: (v) => patch({ adapterPort: Number(v) || 8770 }) }),
        ),
        h(
          'div',
          { style: rowStyle },
          h('span', { style: labelStyle }, 'Breeze API Key'),
          h(Text, {
            value: cfg.breezeApiKey,
            type: 'password',
            placeholder: 'brz_…（只存本机，不进 git）',
            onSave: (v) => patch({ breezeApiKey: v }),
          }),
        ),
        h(
          'div',
          { style: rowStyle },
          h('span', { style: labelStyle }, 'Breeze 音色 id'),
          h(Text, { value: cfg.breezeVoiceId, onSave: (v) => patch({ breezeVoiceId: v }) }),
        ),
        h(
          'div',
          { style: rowStyle },
          h('span', { style: labelStyle }, 'Breeze 代理'),
          h(Text, { value: cfg.breezeProxy, placeholder: '留空＝直连', onSave: (v) => patch({ breezeProxy: v }) }),
        ),
        h(
          'p',
          { style: hint },
          '适配器脚本来自插件目录的 stack/adapter.mjs，运行时复制到数据目录、密钥写进那里的 config.json。' +
            '如果 SurfCore 的 watchdog 先把它俩拉起来了，这里会显示「别的进程起的」，不会起第二个。',
        ),
      )
    }

    // 环境诊断：缺 voxd、缺 key、端口没起，都在这里说清楚。只报告，不替人装东西。
    function DiagnoseBox() {
      const [diag, setDiag] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [err, setErr] = React.useState('')
      const [showAll, setShowAll] = React.useState(false)

      const load = async (force) => {
        setBusy(true)
        try {
          const data = await jget(`/diagnose${force ? '?force=1' : ''}`)
          setDiag(data.diagnose)
          setErr('')
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally {
          setBusy(false)
        }
      }

      React.useEffect(() => {
        load(false)
      }, [])

      const checks = (diag && diag.checks) || []
      const bad = checks.filter((c) => c.status === 'fail' || c.status === 'warn')
      const rest = checks.filter((c) => c.status === 'ok' || c.status === 'skip')
      const shown = showAll ? checks : bad
      const tone = (s) => (s === 'fail' ? '#d04b4b' : s === 'warn' ? '#c98700' : s === 'ok' ? '#2ea043' : 'inherit')
      const word = (s) => (s === 'fail' ? '不通' : s === 'warn' ? '注意' : s === 'ok' ? '正常' : '跳过')
      const head = diag
        ? diag.ok
          ? diag.warnings
            ? '能用，有几处要注意'
            : '全部正常'
          : `${diag.problems} 项不通`
        : busy
          ? '检查中…'
          : '还没检查'

      return h(
        'div',
        { style: box },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 } },
          h('p', { style: { ...sectionTitle, margin: 0 } }, '环境诊断'),
          h(
            'div',
            { style: { display: 'flex', gap: 8 } },
            h(
              'button',
              { type: 'button', style: btnStyle, disabled: busy, onClick: () => load(true) },
              busy ? '检查中…' : '重新检查',
            ),
            checks.length
              ? h(
                  'button',
                  { type: 'button', style: btnStyle, onClick: () => setShowAll((v) => !v) },
                  showAll ? '只看问题' : `看其它 ${rest.length} 项`,
                )
              : null,
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10, padding: '4px 0 2px' } },
          h('span', { style: badge(diag ? diag.ok : false, '') }, head),
          diag && diag.checkedAt
            ? h('span', { style: hint }, `上次检查 ${new Date(diag.checkedAt).toLocaleTimeString()}`)
            : null,
        ),
        err ? h('div', { style: { fontSize: 12, color: '#d04b4b', marginTop: 4 } }, err) : null,
        shown.length
          ? h(
              'div',
              { style: { marginTop: 4 } },
              shown.map((c) =>
                h(
                  'div',
                  { key: c.id, style: { padding: '8px 0', borderTop: `1px solid ${line}` } },
                  h(
                    'div',
                    { style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' } },
                    h('span', { style: { fontSize: 12, color: tone(c.status), minWidth: 32 } }, word(c.status)),
                    h('span', { style: { fontSize: 13 } }, c.label || c.id),
                    h('span', { style: { fontSize: 12, opacity: 0.6 } }, c.detail || ''),
                  ),
                  c.hint ? h('div', { style: { fontSize: 12, marginTop: 4, color: tone(c.status) } }, c.hint) : null,
                  c.reference
                    ? h('div', { style: { fontSize: 12, opacity: 0.45, marginTop: 2 } }, c.reference)
                    : null,
                ),
              ),
            )
          : h('p', { style: hint }, diag ? '没有需要处理的项目。' : '点「重新检查」看看缺什么。'),
        h(
          'p',
          { style: hint },
          '这里只报告：voxd 的运行时和 Breeze 的 key 都要自己准备（设置页里填目录、Python 和 key），插件不会替你下载或安装任何东西。',
        ),
      )
    }

    function Panel() {
      const [state, setState] = React.useState({ cfg: null, status: null, emotions: [], note: '', busy: '', tryEmotion: '', tryMouth: '', lastAudio: null })
      const [error, setError] = React.useState('')

      const load = async () => {
        try {
          const data = await jget('/status')
          let emotions = []
          try {
            emotions = (await jget('/config')).emotions || []
          } catch {
            /* 情绪词表只是附加信息 */
          }
          setState((prev) => ({ ...prev, cfg: data.config, status: data, emotions }))
          setError('')
        } catch (e) {
          setError(String(e.message || e))
        }
      }

      React.useEffect(() => {
        load()
      }, [])

      const flash = (note) => {
        setState((prev) => ({ ...prev, note }))
        setTimeout(() => setState((prev) => ({ ...prev, note: '' })), 4000)
      }

      const patch = async (body) => {
        try {
          const data = await jpost('/config', body)
          setState((prev) => ({ ...prev, cfg: data.config, status: data.status }))
          const extra = data.restartRequired && data.restartRequired.length ? `；${data.restartRequired[0]}` : ''
          flash(`${data.message || '已保存'}${extra}`)
          setError('')
        } catch (e) {
          setError(String(e.message || e))
        }
      }

      const listen = async () => {
        setState((prev) => ({ ...prev, busy: '正在合成…' }))
        try {
          const data = await jpost('/test', {
            text: '喂，听得到吗？本鲸在写代码呢。',
            emotion: state.tryEmotion || '',
            mouth: state.tryMouth || '',
          })
          setState((prev) => ({
            ...prev,
            lastAudio: {
              url: data.url || data.audio,
              seconds: data.seconds,
              emotion: data.emotion,
              mouth: data.mouth,
            },
          }))
          flash(`合好了：${data.seconds}s${data.emotion ? ` · ${data.emotion}` : ''}（${data.elapsedMs}ms）`)
          await load()
        } catch (e) {
          setError(String(e.message || e))
        } finally {
          setState((prev) => ({ ...prev, busy: '' }))
        }
      }

      const cfg = state.cfg
      const st = state.status
      if (!cfg) {
        return h('div', { style: { padding: 8 } }, error ? `加载失败：${error}` : '正在读取小鱼嘴巴的配置…')
      }

      const emotionOptions = [{ value: '', label: '平时说话（不带情绪）' }].concat(
        (state.emotions.length ? state.emotions : ['笑', '开心', '温柔', '不耐烦']).map((name) => ({ value: name, label: name })),
      )
      const mouths = Array.isArray(cfg.mouths) ? cfg.mouths : []
      const mouthOptions = mouths.map((m) => ({ value: m.id, label: m.label || m.id }))
      const saveMouths = (next) => patch({ mouths: next })
      const editMouth = (index, key, value) => {
        const next = mouths.map((m, i) => (i === index ? { ...m, [key]: value } : m))
        saveMouths(next)
      }
      const mouthCard = {
        borderTop: `1px solid ${line}`,
        padding: '10px 0 12px',
      }
      const mouthGrid = {
        display: 'grid',
        gridTemplateColumns: '64px minmax(0, 320px)',
        alignItems: 'center',
        gap: '8px 12px',
      }
      const wideInput = { width: '100%', maxWidth: 320, boxSizing: 'border-box' }

      return h(
        'div',
        { style: { padding: '4px 2px 20px' } },
        h('h2', { style: { fontSize: 16, margin: '0 0 4px' } }, '小鱼嘴巴'),
        h(
          'p',
          { style: { ...hint, marginBottom: 14 } },
          '本地 voxd + Breeze 云端的语音链。任何会话都能通过 mouth_speak 工具发声；开着本机接口时，别的进程还能用 /v1/audio/speech。',
        ),

        h(
          'div',
          { style: box },
          h('p', { style: sectionTitle }, '现在怎么样'),
          h(
            'div',
            { style: { ...rowStyle, justifyContent: 'flex-start', gap: 10, flexWrap: 'wrap' } },
            h('span', { style: badge(!!st?.voxd, st?.voxd ? '语音链在跑' : '语音链没起') }, st?.voxd ? '语音链在跑' : '语音链没起'),
            h('span', { style: badge(!!st?.snowluma?.configured, st?.snowluma?.configured ? '能发 QQ' : '发不了 QQ') },
              st?.snowluma?.configured ? `能发 QQ（token 来自 ${st.snowluma.from}）` : '发不了 QQ（没找到 token）'),
            h('span', { style: hint }, `音色 ${st?.voice || cfg.voice} · 可用音色 ${st?.voices ?? 0} 个`),
          ),
          st?.lastFile ? h('p', { style: hint }, `最近一次：${st.lastFile}`) : null,
          h(
            'div',
            { style: { marginTop: 10, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
            h(
              'button',
              {
                type: 'button',
                onClick: listen,
                disabled: !!state.busy,
                style: {
                  padding: '7px 14px',
                  borderRadius: 8,
                  border: `1px solid ${line}`,
                  background: 'transparent',
                  color: 'inherit',
                  cursor: state.busy ? 'wait' : 'pointer',
                  fontSize: 13,
                },
              },
              state.busy || '试听一句',
            ),
            h(
              'span',
              { style: { display: 'flex', alignItems: 'center', gap: 6 } },
              h('span', { style: { ...hint, whiteSpace: 'nowrap' } }, '试听语气'),
              h(Select, {
                value: state.tryEmotion || '',
                style: { width: 140 },
                options: emotionOptions,
                onSave: (v) => {
                  setState((prev) => ({ ...prev, tryEmotion: v }))
                  return null
                },
              }),
            ),
            mouthOptions.length > 1
              ? h(
                  'span',
                  { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                  h('span', { style: { ...hint, whiteSpace: 'nowrap' } }, '哪张嘴'),
                  h(Select, {
                    value: state.tryMouth || st?.defaultMouth || '',
                    style: { width: 140 },
                    options: mouthOptions,
                    onSave: (v) => {
                      setState((prev) => ({ ...prev, tryMouth: v }))
                      return null
                    },
                  }),
                )
              : null,
            state.note ? h('span', { style: { fontSize: 12, opacity: 0.7 } }, state.note) : null,
          ),
          state.lastAudio
            ? h(
                'div',
                { style: { marginTop: 10 } },
                h('audio', {
                  controls: true,
                  autoPlay: true,
                  src: state.lastAudio.url,
                  style: { width: '100%', maxWidth: 420, height: 34 },
                }),
                h(
                  'p',
                  { style: hint },
                  `${state.lastAudio.mouth || st?.defaultMouth || '默认'} · ${state.lastAudio.seconds}s` +
                    `${state.lastAudio.emotion ? ` · ${state.lastAudio.emotion}` : ''} · `,
                  h('a', { href: state.lastAudio.url, target: '_blank', rel: 'noreferrer', style: { color: 'inherit' } }, '在新标签打开'),
                ),
              )
            : null,
        ),

        h(
          'div',
          { style: box },
          h('p', { style: sectionTitle }, '怎么说'),
          h(
            'div',
            { style: rowStyle },
            h('span', { style: labelStyle }, '用这张嘴'),
            h(Switch, { on: cfg.enabled !== false, onChange: (v) => patch({ enabled: v }) }),
          ),
          h(
            'div',
            { style: rowStyle },
            h('span', { style: labelStyle }, '语音服务地址'),
            h(Text, { value: cfg.voxdBaseUrl, placeholder: 'http://127.0.0.1:8767', onSave: (v) => patch({ voxdBaseUrl: v }) }),
          ),
          h(
            'div',
            { style: rowStyle },
            h('span', { style: labelStyle }, '默认音色'),
            h(Text, { value: cfg.voice, placeholder: 'breeze', onSave: (v) => patch({ voice: v }) }),
          ),
          h(
            'div',
            { style: rowStyle },
            h('span', { style: labelStyle }, '情绪强度'),
            h(Slider, { value: cfg.intensity ?? 0.7, min: 0, max: 1, step: 0.05, onSave: (v) => patch({ intensity: v }) }),
          ),
          h(
            'p',
            { style: hint },
            '这里不设「默认情绪」——该用什么语气，是她说这句话的那一刻自己判断的，每次调用带 emotion 就行；这个强度只在带了情绪时生效。',
          ),
          h(
            'div',
            { style: rowStyle },
            h('span', { style: labelStyle }, '句尾补静音（毫秒）'),
            h(Text, { value: String(cfg.padMs ?? 300), onSave: (v) => patch({ padMs: Number(v) || 0 }) }),
          ),
          h('p', { style: hint }, 'Breeze 的音频末尾不留白，补一小段静音才不会被听成「话没说完」。'),
        ),

        h(
          'div',
          { style: box },
          h('p', { style: sectionTitle }, '谁在说（多张嘴）'),
          h(
            'p',
            { style: hint },
            '养几个角色就在这里写几张嘴，各自用各自的音色；工具调用时 mouth 填名字，不填就用下面选的「默认」。',
          ),
          mouths.map((m, index) =>
            h(
              'div',
              { key: `${m.id}-${index}`, style: mouthCard },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 } },
                h('span', { style: { ...labelStyle, fontWeight: 600, minWidth: 22 } }, `#${index + 1}`),
                h(Text, {
                  value: m.label,
                  placeholder: '小肥鱼',
                  style: { width: 200 },
                  onSave: (v) => editMouth(index, 'label', v),
                }),
                h(
                  'span',
                  { style: { ...labelStyle, fontSize: 11, opacity: 0.45 } },
                  m.id ? `id: ${m.id}` : '（用名字当 id）',
                ),
                h('span', { style: { flex: 1 } }),
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => saveMouths(mouths.filter((_, i) => i !== index)),
                    style: { ...btnStyle, borderColor: 'rgba(217,83,79,.45)', color: '#d9534f' },
                  },
                  '删掉',
                ),
              ),
              h(
                'div',
                { style: mouthGrid },
                h('span', { style: labelStyle }, '音色'),
                h(Text, {
                  value: m.voice,
                  placeholder: cfg.voice || 'breeze',
                  style: wideInput,
                  onSave: (v) => editMouth(index, 'voice', v),
                }),
                h('span', { style: labelStyle }, '发 QQ 到'),
                h(Text, {
                  value: m.deliverTo,
                  placeholder: 'private:751969653（留空就只出声不发）',
                  style: wideInput,
                  onSave: (v) => editMouth(index, 'deliverTo', v),
                }),
                h('span', { style: labelStyle }, '地址'),
                h(Text, {
                  value: m.voxdBaseUrl,
                  placeholder: '跟默认一样就留空',
                  style: wideInput,
                  onSave: (v) => editMouth(index, 'voxdBaseUrl', v),
                }),
              ),
            ),
          ),
          h(
            'div',
            { style: { ...rowStyle, justifyContent: 'flex-start', gap: 10, marginTop: 10, borderTop: `1px solid ${line}`, paddingTop: 12 } },
            h(
              'button',
              {
                type: 'button',
                onClick: () =>
                  saveMouths(mouths.concat([{ id: '', label: '', voice: cfg.voice || 'breeze', voxdBaseUrl: '', deliverTo: '' }])),
                style: btnStyle,
              },
              '再加一张嘴',
            ),
            mouths.length > 1
              ? h(
                  'span',
                  { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                  h('span', { style: labelStyle }, '默认'),
                  h(Select, {
                    value: cfg.defaultMouth || mouths[0]?.id || '',
                    options: mouthOptions,
                    onSave: (v) => patch({ defaultMouth: v }),
                  }),
                )
              : null,
          ),
          h(
            'p',
            { style: { ...hint, marginTop: 8 } },
            `每张嘴的音频放在 ${st?.outDir || '~/.dsh/fish-mouth/voice-out'}\\<嘴的名字>\\ 下，互不覆盖。`,
          ),
        ),

        h(DiagnoseBox),
        h(StackBox, { cfg, patch }),

        h(
          'div',
          { style: box },
          h('p', { style: sectionTitle }, '发到 QQ'),
          h(
            'div',
            { style: rowStyle },
            h('span', { style: labelStyle }, 'SnowLuma 地址'),
            h(Text, { value: cfg.snowlumaHttpUrl, onSave: (v) => patch({ snowlumaHttpUrl: v }) }),
          ),
          h(
            'div',
            { style: rowStyle },
            h('span', { style: labelStyle }, 'access_token'),
            h(Text, {
              value: cfg.snowlumaToken,
              placeholder: '留空自动从 SnowLuma 的 OneBot 配置里摸',
              onSave: (v) => patch({ snowlumaToken: v }),
            }),
          ),
          h(
            'div',
            { style: rowStyle },
            h('span', { style: labelStyle }, '默认投递目标'),
            h(Text, { value: cfg.deliverTo, placeholder: 'private:751969653', onSave: (v) => patch({ deliverTo: v }) }),
          ),
          h('p', { style: hint }, '写成 private:QQ号 或 group:群号。留空的话 mouth_speak 只落盘，不往 QQ 发。'),
        ),

        h(
          'div',
          { style: box },
          h('p', { style: sectionTitle }, '本机接口'),
          h(
            'div',
            { style: rowStyle },
            h('span', { style: labelStyle }, '开着 HTTP 接口'),
            h(Switch, { on: cfg.serverEnabled !== false, onChange: (v) => patch({ serverEnabled: v }) }),
          ),
          h(
            'div',
            { style: rowStyle },
            h('span', { style: labelStyle }, '端口'),
            h(Text, { value: String(cfg.serverPort ?? 8790), onSave: (v) => patch({ serverPort: Number(v) || 8790 }) }),
          ),
          h('p', { style: hint }, 'POST /v1/audio/speech 是 OpenAI 兼容的（input + voice），别的插件可以直接指过来。改端口要重启 DSH。'),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) return
        slots.inject('settings.section', () =>
          slots.register({ name: 'settings.section', id: 'fish-mouth', order: 43, label: '小鱼嘴巴' }, () => h(Panel)),
        )
      },
    }
  },
})
