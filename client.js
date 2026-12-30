window.__ModuleLoader__.load({
  id: 'dsh-window-compaction',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useMemo, useSyncExternalStore } = React
    const PRIMARY = 'var(--dsw-alias-label-primary)'
    const SECONDARY = 'var(--dsw-alias-label-secondary)'
    const BORDER = 'var(--dsw-alias-border-l1)'
    const LAYER1 = 'var(--dsw-alias-bg-layer-1)'
    const LAYER2 = 'var(--dsw-alias-bg-layer-2)'
    const BRAND = 'var(--dsw-alias-brand-primary)'
    const SUCCESS = 'var(--dsw-alias-state-success-primary)'
    const WARN = 'var(--dsw-alias-state-warn-primary)'
    const ERROR = 'var(--dsw-alias-state-error-primary)'
    const muted = { fontSize: 12, lineHeight: 1.6, color: SECONDARY }
    const row = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10 }
    const spread = { ...row, justifyContent: 'space-between' }
    const card = { border: `1px solid ${BORDER}`, borderRadius: 12, background: LAYER1, padding: 16, marginBottom: 12 }
    const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 155px), 1fr))', gap: 12 }
    const control = { font: 'inherit', fontSize: 13, lineHeight: 1.5, borderRadius: 7, color: PRIMARY, border: `1px solid ${BORDER}`, padding: '6px 10px', background: LAYER2 }
    const num = value => Number.isFinite(value) ? Math.round(value).toLocaleString() : '—'
    const pct = value => Number.isFinite(value) ? `${Math.round(value * 1000) / 10}%` : '—'
    const time = at => new Date(at).toLocaleTimeString()
    let locale
    const t = (zh, en) => locale?.resolveText?.({ zh, en }) ?? (typeof document === 'undefined' || document.documentElement.lang.startsWith('zh') ? zh : en)
    const fields = [
      ['start', '后台起点 %', 'Precompute %', 6, 79],
      ['threshold', '换入阈值 %', 'Commit %', 10, 80],
      ['keep', '保留最近几轮', 'Turns to keep', 1, 100],
    ]
    const labels = {
      'background-wait': ['后台摘要生成中，当前对话照常继续', 'Summarizing in the background; the conversation continues'],
      'background-started': ['已启动后台摘要，当前对话不等待', 'Background summary started; the conversation is not waiting'],
      'near-native-threshold': ['接近原生自动压缩阈值，交由原生压缩处理', 'Near the native auto-compaction threshold; leaving it to native compaction'],
      'paused': ['已取消自动预摘要；可手动重新预摘要', 'Precompute cancelled; restart it manually when ready'],
      'circuit-open': ['连续失败，后台重试暂停中', 'Background retries paused after repeated failures'],
      'compaction-locked': ['正在进行其他压缩', 'Another compaction is active'],
      'compact-busy': ['原生压缩忙，稍后重试', 'Native compaction busy; will retry'],
      'compaction-started': ['原生压缩已开始，已清除预摘要', 'Native compaction started; cleared draft summary'],
      'compaction-finished': ['历史已更新，已清除预摘要', 'History updated; cleared draft summary'],
      'route-changed': ['模型或路由已改变，旧摘要不再复用', 'Model or route changed; discarded old summary'],
      'span-changed': ['历史区间已改变', 'History span changed'],
      'fingerprint-mismatch': ['消息或工具声明已改变，旧摘要作废并在后台重新生成', 'Messages or tools changed; discarded and rebuilding in the background'],
      'held-unusable': ['旧摘要已失效，后台重新生成', 'Summary is stale; rebuilding in the background'],
      'expired': ['预摘要已过期', 'Precomputed summary expired'],
      'no-routed-target': ['等待首个模型请求', 'Waiting for the first model request'],
      'no-preset-engine': ['当前预设没有可用的原生压缩引擎', 'Native engine unavailable for this preset'],
      'no-older-round': ['保留最近几轮后，没有更早的历史可压缩', 'No earlier history outside the protected turns'],
      'no-answered-history': ['还没有已回答的历史', 'No answered history yet'],
      'no-balanced-span': ['没有可以安全切分的完整旧回合', 'No safe boundary between complete turns'],
      'span-too-small': ['旧历史太短，暂不压缩', 'Not enough older history yet'],
      'cancelled': ['预摘要已取消，当前对话不受影响；可手动重新预摘要。', 'Precompute cancelled without blocking the conversation; restart it manually when ready.'],
      'aborted': ['操作已中止', 'Operation aborted'],
      'commit-failed': ['原生提交失败，原文未确认替换', 'Native commit not confirmed'],
      'unknown-capacity': ['暂时无法确定窗口容量', 'Context capacity unavailable'],
      'services-unavailable': ['计量服务暂不可用', 'Token meter unavailable'],
      'measurement-mismatch': ['历史正在变化，下一步重试', 'History is changing; will retry'],
    }
    const explain = code => !code ? '' : code.startsWith('pairing:') ? t('工具调用尚未配对，暂不压缩', 'Unpaired tool call; waiting') : labels[code] ? t(...labels[code]) : code
    async function request(method, payload, signal) {
      const response = await fetch(`/plugins/dsh-window-compaction/api/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal,
      })
      const result = await response.json().catch(() => null)
      if (!response.ok || !result?.ok) throw new Error(result?.error?.message ?? `HTTP ${response.status}`)
      return result.value
    }
    const values = data => ({
      start: String(Math.round(10000 * data.startRatio) / 100), threshold: String(Math.round(10000 * data.thresholdRatio) / 100),
      keep: String(data.keepTurns ?? 1),
    })
    function validate(draft) {
      for (const [key, zh, en, min, max] of fields) {
        const v = Number(draft[key])
        if (draft[key].trim() === '' || !Number.isInteger(v) || v < min || v > max) return t(`${zh}：请输入 ${min}–${max} 的整数`, `${en}: enter an integer from ${min} to ${max}`)
      }
      return +draft.start < +draft.threshold ? '' : t('后台起点必须低于换入阈值', 'Precompute must start below the commit threshold')
    }

    // One store per mounted session. Responses from an earlier poll, mutation,
    // or session never replace a newer state. A poll never assigns to draft.
    const drafts = new Map() // bounded, numeric form values only; never persist to the profile
    function createPanelStore(sessionId, send = request) {
      let state = { data: null, draft: drafts.get(sessionId) ?? null, busy: false, error: '', readError: '', saved: false }
      let ticket = 0, poll = null
      const listeners = new Set()
      const publish = patch => {
        if ('draft' in patch) {
          drafts.delete(sessionId)
          if (patch.draft) drafts.set(sessionId, patch.draft)
          if (drafts.size > 32) drafts.delete(drafts.keys().next().value)
        }
        state = { ...state, ...patch }
        for (const notify of listeners) notify()
      }
      const stop = () => { ++ticket; poll?.abort(); poll = null }
      async function refresh() {
        if (!sessionId || state.busy || poll) return
        const id = ++ticket
        poll = new AbortController()
        try {
          const data = await send('status', { sessionId }, poll.signal)
          if (ticket === id && data.sessionId === sessionId) publish({ data, readError: '' })
        } catch (e) {
          if (ticket === id) publish({ readError: e.message })
        } finally { if (ticket === id) poll = null }
      }
      function change(key, value) {
        if (!state.data || state.busy) return
        const draft = { ...(state.draft ?? values(state.data)), [key]: value }
        const saved = values(state.data)
        publish({ draft: fields.every(([k]) => draft[k] === saved[k]) ? null : draft, error: '', saved: false })
      }
      async function run(method, params = {}) {
        if (!sessionId || !state.data || state.busy) return
        if (method === 'set-enabled' && params.enabled && state.draft) return
        if (method === 'configure') {
          const d = state.draft
          if (!d) return
          const error = validate(d)
          if (error) { publish({ error }); return }
          params = { thresholdRatio: +d.threshold / 100, startRatio: +d.start / 100, keepTurns: +d.keep }
        }
        stop()
        const id = ticket
        publish({ busy: true, error: '', saved: false })
        try {
          const data = await send(method, { ...params, sessionId })
          if (ticket !== id) return
          if (data.sessionId !== sessionId) throw new Error(t('会话已切换，请重试', 'Session changed; please retry'))
          publish({ data, readError: '', ...(method === 'configure' ? { draft: null, saved: true } : {}) })
        } catch (e) { if (ticket === id) publish({ error: e.message }) }
        finally { if (ticket === id) publish({ busy: false }) }
      }
      return {
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
        snapshot: () => state, refresh, run, change, stop,
        revert: () => publish({ draft: null, error: '', saved: false }),
      }
    }

    function phase(data) {
      const rt = data.runtime
      if (data.subagent) return t('子代理不参与窗口压缩', 'Subagents are excluded')
      if (!data.enabled) return t('本窗口未开启', 'Disabled for this window')
      if (rt.committing || rt.activeCompactions) return t('原生压缩正在提交…', 'Committing through the native engine…')
      if (rt.circuitUntil > Date.now()) return t(`失败冷却至 ${time(rt.circuitUntil)}`, `Paused until ${time(rt.circuitUntil)}`)
      if (rt.forceSwap) return t('已安排下一步换入', 'Commit queued for the next step')
      if (rt.forced) return t('已安排下一步预摘要', 'Precompute queued for the next step')
      if (rt.held?.expired) return explain('expired')
      if (rt.held?.state === 'ready') return t(`摘要 #${rt.held.id} 已就绪，等待换入校验`, `Summary #${rt.held.id} ready, pending validation`)
      if (rt.held?.state === 'running') return t(`后台摘要 #${rt.held.id} 生成中，对话照常继续…`, `Background summary #${rt.held.id} running; the conversation continues…`)
      if (rt.lastError) return t('本次压缩未完成', 'Compaction did not complete')
      if (rt.paused) return t('已取消本次预摘要', 'Precompute cancelled')
      return t('已开启，等待可压缩的旧历史', 'Enabled, waiting for eligible history')
    }
    const button = (label, action, disabled, emphasis = false) => h('button', {
      type: 'button', disabled, onClick: action,
      style: { ...control, ...(emphasis ? { color: BRAND, borderColor: BRAND, fontWeight: 600 } : {}), cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.55 : 1 },
    }, label)
    function Panel({ sessionId }) {
      const store = useMemo(() => createPanelStore(sessionId), [sessionId])
      const { data, draft, busy, error, readError, saved } = useSyncExternalStore(store.subscribe, store.snapshot)
      useEffect(() => {
        if (!sessionId) return
        void store.refresh()
        const timer = setInterval(() => void store.refresh(), 3000)
        return () => { clearInterval(timer); store.stop() }
      }, [store, sessionId])
      if (!sessionId || !data) return h('div', { style: { ...muted, padding: 20 } }, !sessionId ? t('未选择会话', 'No active session') : readError || t('正在读取窗口状态…', 'Loading window…'))
      const { enabled, runtime: rt } = data
      const { held, lastSwap: last, lastMeasured: m } = rt
      const locked = busy || data.subagent || rt.committing || rt.activeCompactions
      const editing = draft ?? values(data)
      const warning = draft ? validate(draft) : ''
      const cooling = rt.circuitUntil > Date.now()
      const stat = (key, value) => h('div', { style: { background: LAYER2, borderRadius: 8, padding: '9px 12px' } }, h('div', { style: muted }, key), h('div', { style: { fontWeight: 600, marginTop: 4 } }, value))
      const marker = ratio => h('span', { style: { position: 'absolute', insetBlock: 0, left: pct(ratio), width: 2, background: PRIMARY, opacity: 0.7 } })
      const queued = rt.forced || rt.forceSwap
      const cancel = held || queued
      const diagnostic = rt.lastError || explain(rt.lastSkip)
      return h('div', { style: { height: '100%', overflowY: 'auto', boxSizing: 'border-box', color: PRIMARY, padding: '20px clamp(12px, 3vw, 32px) 140px', fontSize: 13 } },
        h('div', { style: { maxWidth: 900, margin: '0 auto' } },
          h('div', { style: { ...spread, marginBottom: 14 } },
            h('h2', { style: { margin: 0, fontSize: 18, fontWeight: 600 } }, t('窗口异步压缩', 'Window compaction')),
            h('div', { style: row }, h('span', { style: muted }, !enabled && draft ? t('请先保存或撤销修改', 'Save or revert changes first') : t('仅当前会话', 'This session only')), button(enabled ? t('停用', 'Disable') : t('为这个窗口开启', 'Enable for this window'), () => store.run('set-enabled', { enabled: !enabled }), locked || (!enabled && !!draft), !enabled)),
          ),
          h('section', { style: card },
            h('div', { style: spread },
              h('strong', { role: 'status', style: { fontSize: 14 } }, phase(data)),
              h('span', { style: muted }, m ? `${num(m.totalTokens)} / ${num(m.contextWindow)} · ${pct(m.percent)}` : t('等待首次计量', 'Waiting for the first measurement')),
            ),
            m && h('div', { style: { height: 8, position: 'relative', borderRadius: 6, overflow: 'hidden', margin: '14px 0 6px', background: LAYER2 } },
              h('div', { style: { height: '100%', width: pct(Math.max(0, Math.min(1, m.percent))), background: m.percent >= data.thresholdRatio ? WARN : BRAND } }), marker(data.startRatio), marker(data.thresholdRatio)),
            h('div', { style: muted }, t(`当前策略：${pct(data.startRatio)} 后台预摘要 · ${pct(data.thresholdRatio)} 换入 · 保留最近 ${data.keepTurns} 轮原文`, `Active settings: ${pct(data.startRatio)} precompute · ${pct(data.thresholdRatio)} commit · keep ${data.keepTurns} turn(s)`)),
            enabled && !data.subagent && h('div', { style: { ...row, marginTop: 12 } },
              (!held || held.expired) && !queued && button(t('下一步后台预摘要', 'Precompute next step'), () => store.run('precompute'), locked || cooling || !data.online || !!draft),
              held?.state === 'ready' && !held.expired && !queued && button(t('下一步换入', 'Commit next step'), () => store.run('swap-now'), locked || !data.online || !!draft, true),
              cancel && button(t('取消预摘要', 'Cancel precompute'), () => store.run('cancel'), locked),
              h('span', { style: muted }, t('手动操作在下个模型步骤执行，空闲时需再发一条消息。', 'Manual actions run at the next model step. When idle, send another message.')),
            ),
            !data.online && h('p', { style: muted }, t('会话离线，设置将在重新打开后生效。', 'Session offline. Settings apply when reopened.')),
            (diagnostic || readError || error) && h('div', { role: 'status', style: { ...muted, color: readError || error || rt.lastError ? ERROR : SECONDARY, overflowWrap: 'anywhere', marginTop: 10 } }, error || readError || diagnostic),
          ),
          h('section', { style: card },
            h('div', { style: { ...spread, marginBottom: 12 } }, h('strong', null, t('压缩范围与时机', 'History and thresholds')),
              h('span', { role: 'status', style: { ...muted, color: draft ? WARN : saved ? SUCCESS : SECONDARY } }, draft ? t('修改尚未保存', 'Unsaved changes') : saved ? t('已保存并应用', 'Saved') : '')),
            h('div', { style: grid }, ...fields.map(([key, zh, en, min, max]) => h('label', { key, style: { display: 'grid', gap: 5, minWidth: 0 } },
              h('span', null, t(zh, en)), h('input', { type: 'number', min, max, step: 1, value: editing[key], disabled: locked, style: { ...control, minWidth: 0, width: '100%', boxSizing: 'border-box' }, onChange: e => store.change(key, e.target.value) })))),
            h('div', { style: { ...muted, marginTop: 10 } }, t('保留 1–100 轮原文（含当前轮及工具记录），只压缩更早的完整历史。默认提前 3 个百分点在后台启动；后台没完成时对话照常继续，不会在前台补做同步摘要。', 'Keep 1–100 turns, including the current turn and its tool calls. Defaults: start 3 points early in the background; while it runs the conversation continues and the plugin never starts a foreground summary.')),
            warning && h('div', { role: 'alert', style: { ...muted, color: ERROR } }, warning),
            h('div', { style: { ...row, marginTop: 12 } },
              button(t('保存并应用', 'Apply'), () => store.run('configure'), locked || !draft || !!warning, true),
              draft && button(t('撤销修改', 'Revert changes'), store.revert, busy),
              draft && (held || queued) && h('span', { style: { ...muted, color: WARN } }, t('保存会取消现有预摘要和排队操作。', 'Saving cancels precomputed summaries and queued actions.'))),
          ),
          h('section', { style: card },
            h('div', { style: grid },
              stat(t('预摘要选中旧历史', 'Older history'), held ? `${num(held.shadowedTokens)} tokens` : '—'),
              stat(t('启动时保留原文', 'Raw tail at start'), held ? `${num(held.tailTokens)} tokens` : '—'),
              stat(t('上次成功提交', 'Last successful commit'), !last ? '—' : t('异步 · 换入新增 0 调用', 'Async · 0 extra calls')),
              stat(t('连续失败', 'Consecutive failures'), `${rt.failures} / ${data.maxFailures}`)),
            last && h('div', { style: { ...muted, marginTop: 10 } }, t(`${last.taskId ? `任务 #${last.taskId} · ` : ''}${time(last.at)} · 换入前 ${num(last.totalTokensBefore)} tokens · 摘要 ${num(last.summaryChars)} 字符 · 事件 ${last.startSeq} → ${last.endSeq}`, `${last.taskId ? `Task #${last.taskId} · ` : ''}${time(last.at)} · ${num(last.totalTokensBefore)} tokens before commit · ${num(last.summaryChars)} characters · events ${last.startSeq} → ${last.endSeq}`)),
          ),
          h('div', { style: muted }, t('后台摘要会调用模型。它没完成或失效时，对话继续使用原文，插件不会在当前步骤同步补摘要；接近 DSH 原生自动阈值时由原生压缩兜底。工具声明保持不变。', 'Precomputing uses a model call. If it is incomplete or stale, the conversation continues on existing history; the plugin never adds a foreground summary in the current step. Near DSH’s native auto-compaction threshold, native compaction takes over. Tool declarations are unchanged.')),
        ))
    }
    return {
      inject: ['slots', 'locale'],
      createPanelStore,
      apply(ctx) {
        locale = ctx.locale
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view', id: 'window-compaction', order: 46,
          label: () => t('压缩', 'Compaction'),
        }, Panel))
      },
    }
  },
})
