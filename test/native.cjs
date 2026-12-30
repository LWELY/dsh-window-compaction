// Run with Desktop's ELECTRON_RUN_AS_NODE=1. No provider, GUI, or live Session is used.
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const { Readable } = require('node:stream')
const req = require('node:module').createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
const lib = name => req('@deepseek-ai/' + name)
const { Context, Service } = lib('cordis')
const { BasicCompactionEngine } = lib('dsh-compaction-basic')
const { ToolResultPruner } = lib('dsh-compaction-tool-result-pruner')
const { Session } = lib('dsh-session-store')
const { ArraySessionData } = lib('dsh-session-data')
const { buildSessionHeader } = lib('dsh-session')
const { createUserMessage, createAssistantMessage, createSystemMessage, createToolResultMessage } = lib('dsh-llm')
const { estimateMessage, estimateToolsTokens } = lib('dsh-token-meter/estimate')
const { install } = require('../src/host/index.js')
const text = s => [{ type: 'text', text: s }]
const tick = () => new Promise(resolve => setImmediate(resolve))
const W = 100000
const meter = {
  estimateMessage,
  measure(s) {
    const nodes = s.surface.nodes.map(seq => {
      const m = s.deriveEventMessage(s.eventAt(seq))
      const tokens = m ? estimateMessage(m) : 0
      return { seq, tokens, heuristicTokens: tokens }
    })
    const surfaceTokens = nodes.reduce((sum, n) => sum + n.tokens, 0)
    return { nodes, surfaceTokens, totalTokens: surfaceTokens + estimateToolsTokens(s.requestHeader()) }
  },
}
async function scenario(mode, dir) {
  const app = new Context(), calls = [], hooks = {}, routes = {}, agents = new Map(), cleanup = [], forks = []
  const gate = Promise.withResolvers()
  const llm = {
    resolveModelInfo: () => ({ context: { contextWindow: W } }), fileRequestText: () => '',
    async *stream(o) {
      assert.equal(o.purpose, 'compaction')
      const tool = o.messages.find(m => m.role === 'tool')
      calls.push({ id: o.sessionId, model: o.model, chars: tool?.content[0]?.text.length })
      const n = calls.length
      if (n === 1) await gate.promise
      o.signal?.throwIfAborted()
      if (mode === 'error' && n === 1) throw Error('offline failure')
      yield { type: 'text-delta', index: 0, text: mode === 'oversized' ? 'z'.repeat(150000) : `summary ${n} ${o.sessionId}` }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const projections = { register: def => ({ stateOf: s => s.snapshotEvents().reduce(def.apply, def.init()) }) }
  for (const [key, value] of Object.entries({ llm, tokenMeter: meter, sessions: {}, sessionProjections: projections })) app.provide(key, value)
  const mount = async (plugin, config) => { const fork = app.plugin(plugin, config); forks.push(fork); await fork }
  try {
    if (mode === 'pruner') await mount(ToolResultPruner)
    await mount(BasicCompactionEngine, { auto: false })
    const engine = app.get('compaction')[Symbol.for('cordis.original')]
    const orig = engine.summarize
    await mount(class Presets extends Service {
      constructor(c) { super(c, 'agentPresets') }
      serviceFor() { return engine }
    })
    const ctx = {
      on(k, f) { hooks[k] = f }, inject(_, f) { f(ctx) },
      effect(f) { const d = f(); if (typeof d === 'function') cleanup.push(d) },
      webServer: { register(r) { routes[r.path.split('/').pop()] = r.handler } },
      get: k => k === 'agents' ? agents : k === 'loader' ? undefined : app.get(k),
      logger: { info() {}, warn() {} },
    }
    const file = path.join(dir, mode + '.json')
    fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: { A: { enabled: true } } }))
    install(ctx, file)
    async function api(method = 'status', patch = {}, id = 'A') {
      const input = Readable.from([Buffer.from(JSON.stringify({ ...patch, sessionId: id }))])
      input.headers = { host: '127.0.0.1' }; input.method = 'POST'
      let out
      await routes[method](input, { writeHead() {}, end(json) { out = JSON.parse(json) } })
      if (!out.ok) throw Error(out.error.message)
      return out.value
    }
    function make(id, depth = 0) {
      const data = new ArraySessionData({ header: buildSessionHeader(id, { delegationDepth: depth }), events: [], inheritedEventCount: 0 }, {})
      const s = Session.fromData(data, { mode: 'create' })
      const append = s.append.bind(s)
      s.append = (...args) => { const e = append(...args); hooks['session/event'](s, e); return e }
      const v = { header: { config: { provider: 'offline', model: 'm1' }, tools: [{ name: 'read', parameters: { type: 'object' } }] } }
      s.requestHeader = () => v.header; s.toolHistory = () => ({}); s.requestContext = () => undefined
      const agent = { id, session: s, model: { current: () => v.selection ?? v.header.config }, options: v.header.config }
      agents.set(id, agent)
      const add = (type, payload) => s.append(type, payload, { surfaceOp: 'append' })
      const user = t => add('user/message', createUserMessage({ content: text(t), source: { kind: 'user' } }))
      const as = (turn, step, content) => add('assistant/message', { turn, step, message: createAssistantMessage({ source: v.header.config, content }) })
      const pair = (turn, step, length) => {
        const callId = `call${turn}-${step}`
        as(turn, step, [{ type: 'tool-call', id: callId, name: 'read', arguments: '{}' }])
        add('tool/result', { turn, step, message: createToolResultMessage({ callId, isError: false, content: text('x'.repeat(length)) }) })
      }
      s.append('turn/start', { turn: 1 }); add('system/message', { turn: 1, step: 1, message: createSystemMessage('test') })
      user('u'.repeat(120000)); pair(1, 1, 5000); const end = as(1, 2, text('answer')).seq
      s.append('turn/end', { turn: 1, reason: { kind: 'completed' } }); s.append('turn/start', { turn: 2 })
      const protect = user('new request' + 'b'.repeat(6000)).seq; as(2, 1, text('current answer'))
      async function step() {
        let next = 0
        await hooks['agent/pre-step']({ agent, modelSelection: agent.model.current(), turn: 2, signal: new AbortController().signal }, () => ++next)
        assert.equal(next, 1); assert.equal(engine.summarize, orig); assert.equal(Object.hasOwn(engine, 'summarize'), false)
      }
      return { s, v, step, grow: () => pair(2, 2, 13000), growBig: () => pair(2, 2, 240000), end, protect }
    }
    const { s, v, step, grow, growBig, end, protect } = make('A', mode === 'child' ? 1 : 0)
    const rt = async () => (await api()).runtime
    const summaries = () => s.snapshotEvents().filter(e => e.type === 'compaction/summary')
    const finishes = () => s.snapshotEvents().filter(e => e.type === 'compaction/end')
    let backgroundTaskId = null
    assert.equal((await api()).keepTurns, 1)
    assert.ok(meter.measure(s).totalTokens >= 32000 && meter.measure(s).totalTokens < 35000)
    if (mode === 'child') { await step(); assert.equal((await rt()).lastSkip, 'subagent-session'); assert.equal(calls.length, 0); return }
    if (mode === 'settings') {
      await assert.rejects(api('configure', { keepTurns: 0 }))
      await assert.rejects(api('configure', { keepTurns: 101 }))
      await api('configure', { keepTurns: 2 }); await step()
      assert.equal(calls.length, 0); assert.equal(JSON.parse(fs.readFileSync(file)).sessions.A.keepTurns, 2)
      await api('precompute'); await api('cancel'); assert.equal((await rt()).forced, false)
      await api('configure', { keepTurns: 1, startRatio: .6, thresholdRatio: .7 }); await api('precompute'); await step(); gate.resolve(); await tick()
      assert.equal((await rt()).held.state, 'ready'); await api('swap-now'); await api('set-enabled', { enabled: false }); await step()
      assert.equal((await rt()).forceSwap, false); assert.equal((await rt()).held, null); assert.equal(summaries().length, 0); return
    }
    if (mode === 'late') {
      // A window enabled at/above its commit threshold has no ready summary.
      // It starts in the background and never falls back to a foreground call.
      await api('set-enabled', { enabled: false }); grow(); await api('set-enabled', { enabled: true })
      await step()
      assert.equal(calls.length, 1); assert.equal((await rt()).held?.state, 'running')
      backgroundTaskId = (await rt()).held.id
      assert.match(backgroundTaskId, /^[0-9a-f]{8}$/)
      assert.equal((await rt()).lastSkip, 'background-started'); assert.equal(summaries().length, 0)
      await step() // another model step while the background call is still blocked
      assert.equal(calls.length, 1); assert.equal((await rt()).held?.state, 'running')
      assert.equal((await rt()).lastSkip, 'background-wait'); assert.equal(summaries().length, 0)
      gate.resolve(); await tick()
      await step()
    } else if (mode === 'jump') {
      growBig(); gate.resolve(); await step()
      const state = await rt()
      assert.equal(calls.length, 0, 'do not start beside an imminent native compaction')
      assert.equal(state.held, null); assert.equal(state.lastSkip, 'near-native-threshold')
      assert.equal(s.snapshotEvents().some(e => e.type === 'compaction/start'), false)
      assert.equal(state.failures, 0); return
    }
    else {
      await step(); await tick()
      assert.equal((await rt()).held?.state, 'running', JSON.stringify(await rt()))
      assert.equal((await rt()).held.endSeq, end); assert.equal(calls[0].chars, 5000)
      if (mode === 'normal') {
        for (let i = 0; i < 100; i++) await step()
        const other = make('B'); other.grow(); await other.step(); assert.equal(other.s.surface.replaceGeneration, 0)
        assert.equal((await api('status', {}, 'B')).enabled, false)
      }
      assert.equal(calls.length, 1); assert.equal(s.snapshotEvents().some(e => e.type === 'compaction/start'), false)
      if (mode === 'cancel') {
        await api('cancel'); gate.resolve(); await tick(); await step(); assert.equal(calls.length, 1); assert.equal((await rt()).held, null); return
      }
      if (mode === 'concurrent') {
        const b = make('B'); await api('set-enabled', { enabled: true }, 'B'); await b.step(); await tick(); b.grow(); grow(); gate.resolve(); await tick()
        await Promise.all([b.step(), step()]); assert.equal(calls.length, 2)
        for (const sess of [s, b.s]) assert.ok(sess.snapshotEvents().find(e => e.type === 'compaction/summary').data.summary[0].text.endsWith(sess.id))
        return
      }
      grow(); assert.ok(meter.measure(s).totalTokens >= 35000)
      if (mode === 'slow') {
        // Far more than the old two-step grace allowance; no foreground call.
        for (let i = 0; i < 5; i++) await step()
        assert.equal(calls.length, 1); assert.equal((await rt()).held?.state, 'running')
        assert.equal((await rt()).lastSkip, 'background-wait'); assert.equal(summaries().length, 0)
        gate.resolve(); await tick(); await step()
      } else if (mode === 'error') {
        gate.resolve(); await tick()
        assert.equal((await rt()).failures, 1); assert.equal((await rt()).held, null)
        await step() // background retry, still not a foreground fallback
        assert.equal(calls.length, 2); await tick(); await step()
      } else {
        gate.resolve(); await tick()
        assert.equal((await rt()).held?.state, 'ready', JSON.stringify(await rt()))
        if (mode === 'selection') {
          v.selection = { provider: 'new', model: 'new' }; await step()
          assert.equal((await rt()).lastSkip, 'route-changed'); assert.equal((await rt()).held, null); assert.equal(summaries().length, 0); return
        }
        if (mode === 'switch') { v.header = { ...v.header, config: { provider: 'offline', model: 'm2' } }; asNewRoute(s, v.header.config) }
        if (mode === 'tools') v.header = { ...v.header, tools: [...v.header.tools, { name: 'write' }] }
        if (mode === 'switch' || mode === 'tools') {
          await step() // discard stale summary, regenerate in background, do not block
          assert.equal(calls.length, 2); assert.equal(summaries().length, 0)
          await tick(); await step()
        } else await step()
      }
    }
    const state = await rt()
    assert.ok(s.surface.nodes.includes(protect)); assert.equal(finishes().length, 1)
    if (mode === 'oversized') {
      assert.ok(finishes()[0].data.error); assert.equal(summaries().length, 0); assert.equal(state.lastSwap, null)
      assert.equal(state.failures, 1); assert.equal(calls.length, 1); return
    }
    assert.equal(summaries().length, 1, JSON.stringify(state)); assert.equal(summaries()[0].data.shadowedRange.end, end)
    assert.equal(state.lastSwap.compactionId, finishes()[0].data.compactionId)
    assert.equal(state.lastSwap.contextWindow, W); assert.equal(state.lastSwap.thresholdTokens, 35000)
    assert.ok(state.lastSwap.totalTokensBefore >= 35000); assert.equal(state.failures, 0)
    assert.equal(state.lastSwap.origin, 'async'); assert.equal(state.lastSwap.modelCalls, 0)
    if (backgroundTaskId) assert.equal(state.lastSwap.taskId, backgroundTaskId)
    assert.equal(s.deriveMessages()[1].source.kind, 'compact-checkpoint')
    if (['normal', 'pruner', 'slow', 'late'].includes(mode)) assert.equal(calls.length, 1)
    else assert.equal(calls.length, 2)
    if (mode === 'switch') assert.equal(summaries()[0].data.model, 'm2')
  } finally {
    gate.resolve()
    for (const dispose of cleanup.reverse()) dispose()
    for (const f of forks.reverse()) await f.dispose()
  }
}
function asNewRoute(s, source) {
  s.append('assistant/message', { turn: 2, step: 3, message: createAssistantMessage({ source, content: text('new model') }) }, { surfaceOp: 'append' })
}
async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'window-compaction-isolated-'))
  try {
    for (const mode of ['normal', 'pruner', 'switch', 'selection', 'tools', 'oversized', 'slow', 'error', 'jump', 'late', 'child', 'settings', 'cancel', 'concurrent']) {
      await scenario(mode, dir); console.log('PASS', mode)
    }
  } finally {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(dir).startsWith('window-compaction-isolated-'))
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1 })
