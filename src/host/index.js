/**
 * Window-scoped asynchronous context compaction for DSH 0.4.
 *
 * This is a normal Host plugin: it never provides/replaces `ctx.compaction`.
 * A ready summary is offered only within one call to native compactRegion.
 * No mutation of the preset engine, on load, pre-step, commit or disposal.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  buildBackgroundInput,
  fingerprint,
  selectWindowRange,
  shortFingerprint,
} from './core.js'
import { engineFor, routeKey, invalidReason, commitRegion } from './native.js'

export const name = 'dsh-window-compaction'
export const inject = []

const API_PREFIX = '/plugins/dsh-window-compaction/api'
const LOG = 'window-compaction:'
const STATE_VERSION = 1
const DEFAULTS = Object.freeze({
  enabled: false,
  thresholdRatio: 0.35,
  startRatio: 0.32,
  keepTurns: 1,
  holdTtlMs: 15 * 60 * 1000,
  minShadowedTokens: 4096,
  maxFailures: 2,
  failureCooldownMs: 5 * 60 * 1000,
})
const MAX_HELD_TTL_MS = 24 * 60 * 60 * 1000

function stateFile() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'window-compaction', 'state.json')
}

function finiteNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function sanitizePolicy(raw) {
  const out = { ...DEFAULTS }
  if (typeof raw?.enabled === 'boolean') out.enabled = raw.enabled
  const threshold = finiteNumber(raw?.thresholdRatio, DEFAULTS.thresholdRatio)
  if (threshold >= 0.1 && threshold <= 0.8) out.thresholdRatio = threshold
  const start = finiteNumber(raw?.startRatio, DEFAULTS.startRatio)
  if (start > 0.05 && start < out.thresholdRatio) out.startRatio = start
  if (!(out.startRatio < out.thresholdRatio)) out.startRatio = Math.max(0.05, out.thresholdRatio - 0.03)
  if (Number.isInteger(raw?.keepTurns) && raw.keepTurns >= 1 && raw.keepTurns <= 100) out.keepTurns = raw.keepTurns
  if (Number.isInteger(raw?.holdTtlMs) && raw.holdTtlMs >= 0 && raw.holdTtlMs <= MAX_HELD_TTL_MS) out.holdTtlMs = raw.holdTtlMs
  if (Number.isInteger(raw?.minShadowedTokens) && raw.minShadowedTokens >= 512) out.minShadowedTokens = raw.minShadowedTokens
  if (Number.isInteger(raw?.maxFailures) && raw.maxFailures >= 1 && raw.maxFailures <= 10) out.maxFailures = raw.maxFailures
  if (Number.isInteger(raw?.failureCooldownMs) && raw.failureCooldownMs >= 1000 && raw.failureCooldownMs <= 60 * 60 * 1000) out.failureCooldownMs = raw.failureCooldownMs
  return out
}

function headerValue(headers, key) {
  const value = headers?.[key]
  return typeof value === 'string' ? value : undefined
}
function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return parts.length === 4 && parts[0] === '127' && parts.every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255)
}
function trustedHostsOf(ctx) {
  for (const entry of ctx.get('loader')?.entries?.() ?? []) {
    if (entry.options?.name === 'connection') return entry.options.config?.trustedHosts ?? []
  }
  return []
}
function isTrustedApiRequest(req, trustedHosts) {
  const host = headerValue(req.headers, 'host')
  if (host === undefined) return false
  let hostUrl
  try { hostUrl = new URL(`http://${host}`) } catch { return false }
  if (!isLoopbackHostname(hostUrl.hostname) && !trustedHosts.includes(hostUrl.host) && !trustedHosts.includes(hostUrl.hostname)) return false
  if (headerValue(req.headers, 'sec-fetch-site') === 'cross-site') return false
  const origin = headerValue(req.headers, 'origin')
  if (origin === undefined) return true
  try { return new URL(origin).host === hostUrl.host } catch { return false }
}
function writeJson(res, body) {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}
function writeError(res, code, message, status = 400) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify({ ok: false, error: { code, message } }))
}
async function readJsonBody(req) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > 16384) throw new Error('请求过大')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (raw.trim() === '') return {}
  try {
    const parsed = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null ? parsed : {}
  } catch { return {} }
}

function summaryText(result) {
  const blocks = Array.isArray(result?.summary) ? result.summary : []
  return blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
}

export function apply(ctx) {
  install(ctx, stateFile())
}

// Isolated tests supply a private file instead of writing the Desktop profile.
export function install(ctx, file) {
  let persisted = { version: STATE_VERSION, sessions: {} }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') persisted = parsed
  } catch (error) {
    if (error?.code !== 'ENOENT') ctx.logger?.warn?.(`${LOG} ignoring unreadable state file: ${error?.message ?? error}`)
  }
  const policyOf = sessionId => sanitizePolicy(persisted.sessions?.[sessionId])
  const setPolicy = (sessionId, patch) => {
    const next = sanitizePolicy({ ...policyOf(sessionId), ...patch })
    const updated = { ...persisted, sessions: { ...persisted.sessions, [sessionId]: next } }
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(updated, null, 2), 'utf8')
    renameSync(tmp, file)
    persisted = updated
    return next
  }

  const runtime = new Map()
  let disposed = false
  const empty = () => ({
    held: null, activeCompactions: false, committing: false, failures: 0,
    circuitUntil: 0, lastSkip: '', lastSkipAt: 0, lastError: '',
    lastMeasured: null, lastSwap: null, lastGeneratedAt: 0,
    forced: false, forceSwap: false, paused: false, revision: 0,
  })
  const runtimeOf = sid => {
    if (!runtime.has(sid)) runtime.set(sid, empty())
    return runtime.get(sid)
  }
  const skip = (st, reason) => {
    if (st.lastSkip !== reason) { st.lastSkip = reason; st.lastSkipAt = Date.now() }
  }
  const clearHeld = (st, reason = '') => {
    const old = st.held
    st.held = null
    st.forceSwap = false
    if (old?.state === 'running') old.abort.abort(new Error(reason || 'precompute cancelled'))
    if (reason) skip(st, reason)
  }
  const reset = (st, reason = '') => {
    st.revision++
    clearHeld(st, reason)
    st.forced = false
    st.paused = false
    st.lastSkip = reason
    st.lastError = ''
    st.failures = st.circuitUntil = 0
  }
  const fail = (st, policy, stage, error) => {
    st.lastError = `${stage}: ${error?.message ?? error}`.slice(0, 512)
    st.failures++
    if (st.failures >= policy.maxFailures) st.circuitUntil = Date.now() + policy.failureCooldownMs
    ctx.logger?.warn?.(`${LOG} ${st.lastError}`)
  }
  const measure = (measurement, W, policy) => ({
    totalTokens: measurement.totalTokens, contextWindow: W,
    thresholdTokens: Math.floor(W * policy.thresholdRatio), startTokens: Math.floor(W * policy.startRatio),
    percent: measurement.totalTokens / W, at: Date.now(),
  })

  async function generate(agent, st, policy, held, input) {
    try {
      const result = await held.engine.summarize(input, agent, held.abort.signal)
      if (disposed || st.held !== held) return
      const invalid = invalidReason(held, engineFor(ctx, agent), agent, routeKey(agent))
      if (invalid) { clearHeld(st, invalid); return }
      if (!summaryText(result).trim()) throw new Error('empty native summary')
      held.result = result
      held.state = 'ready'
      held.readyAt = Date.now()
      st.lastGeneratedAt = held.readyAt
      st.lastError = ''
      st.lastSkip = ''
      st.failures = st.circuitUntil = 0
    } catch (error) {
      if (disposed || st.held !== held) return
      st.held = null
      if (!held.abort.signal.aborted) fail(st, policy, `precompute #${held.id}`, error)
    }
  }

  function startBackground(agent, engine, st, policy, measurement, range, key) {
    const session = agent.session
    const input = buildBackgroundInput(session, measurement, range.seqs)
    const held = {
      id: randomUUID().slice(0, 8),
      state: 'running', startSeq: range.start, endSeq: range.end, seqs: range.seqs,
      startIndex: session.surface.nodes.indexOf(range.start), headSeq: session.surface.nodes[0],
      shadowedTokens: range.shadowedTokens, tailTokens: range.tailTokens,
      protectedCount: range.protectedSeqs.length, fingerprint: fingerprint(input),
      createdAt: Date.now(), abort: new AbortController(), holdTtlMs: policy.holdTtlMs,
      engine, routeKey: key,
    }
    st.held = held
    st.lastSkip = ''
    void generate(agent, st, policy, held, input)
  }

  async function commit(agent, signal, st, policy, engine, range, ready, measurement, reason) {
    if (!ready || ready.state !== 'ready') { clearHeld(st, 'no-ready-summary'); return }
    const revision = st.revision
    const sid = agent.session.id
    const current = () => !disposed && runtime.get(sid) === st && st.revision === revision
    st.committing = true
    try {
      const { result } = await commitRegion(engine, agent, signal, range, ready,
        () => current() && st.held === ready)
      if (!current()) return
      const at = Date.now()
      // No record until native shrink, stability, replacement and end all succeeded.
      st.lastSwap = {
        at, origin: 'async', modelCalls: 0, taskId: ready.id,
        compactionId: result.compactionId, summarySeq: result.summarySeq,
        startSeq: range.start, endSeq: range.end, shadowedTokens: range.shadowedTokens,
        tailTokens: range.tailTokens, summaryChars: summaryText(result).length,
        totalTokensBefore: measurement.totalTokens, thresholdTokens: st.lastMeasured.thresholdTokens,
        contextWindow: st.lastMeasured.contextWindow, reason: reason ?? null,
        fingerprint: shortFingerprint(ready.fingerprint),
      }
      st.lastError = ''
      st.failures = st.circuitUntil = 0
      clearHeld(st)
      st.lastSkip = reason ?? ''
      st.paused = false
      try {
        st.lastMeasured = measure(ctx.get('tokenMeter').measure(agent.session), st.lastMeasured.contextWindow, policy)
      } catch { /* a display refresh must never turn a committed checkpoint into a failure */ }
      ctx.logger?.info?.(`${LOG} committed ${st.lastSwap.origin} session=${sid} id=${result.compactionId}`)
    } catch (error) {
      if (!current()) return
      if (error?.code === 'busy' || signal?.aborted) {
        skip(st, signal?.aborted ? 'aborted' : 'compact-busy')
        return
      }
      // A miss or a native size/persistence failure aborts this attempt. Never
      // generate a replacement synchronously inside the conversation step.
      const missReason = error?.code === 'WINDOW_COMPACTION_MISS' ? error.reason : null
      clearHeld(st, missReason || 'commit-failed')
      fail(st, policy, `commit #${ready.id}`, error)
    } finally {
      st.committing = false
    }
  }

  async function handlePreStep({ agent, signal, modelSelection }) {
    const session = agent?.session
    const sid = session?.id
    if (!sid || disposed || signal?.aborted) return
    const policy = policyOf(sid)
    // Disabled windows do not patch, resolve providers, or measure per step.
    if (!policy.enabled) return
    const st = runtimeOf(sid)
    if (session.header?.delegationDepth > 0) { skip(st, 'subagent-session'); return }
    if (st.activeCompactions || st.committing) { skip(st, 'compaction-locked'); return }
    const engine = engineFor(ctx, agent)
    if (!engine) { clearHeld(st, 'no-preset-engine'); return }
    const target = session.requestHeader?.()?.config
    if (!target?.provider || !target?.model) { clearHeld(st, 'no-routed-target'); return }
    const selection = modelSelection ?? agent.model?.current?.()
    const key = routeKey(agent, selection)
    const revision = st.revision
    const meter = ctx.get('tokenMeter')
    if (!meter?.measure) { skip(st, 'services-unavailable'); return }
    let W = session.requestContext?.()?.contextWindow
    if (!Number.isSafeInteger(W) || W <= 0) {
      const info = await ctx.get('llm')?.resolveModelInfo?.(target.provider, target.model, signal)
      W = info?.context?.contextWindow ?? info?.contextWindow ?? meter.contextPressure?.(session)?.contextWindow
    }
    if (disposed || signal?.aborted || revision !== st.revision || runtime.get(sid) !== st) return
    if (!Number.isSafeInteger(W) || W <= 0) { skip(st, 'unknown-capacity'); return }
    const measurement = meter.measure(session)
    const pressure = measure(measurement, W, policy)
    st.lastMeasured = pressure
    const { totalTokens: total, thresholdTokens, startTokens } = pressure
    let reason = st.held && invalidReason(st.held, engine, agent, key)
    if (reason) clearHeld(st, reason)
    // The model the agent is about to enter can differ from the previous routed
    // header. Leave the native model-switch check in charge of that transition.
    if (selection?.provider && selection?.model &&
        (selection.provider !== target.provider || selection.model !== target.model)) {
      clearHeld(st, 'route-changed')
      return
    }
    if (st.circuitUntil > Date.now()) { skip(st, 'circuit-open'); return }
    if (st.circuitUntil) { st.circuitUntil = st.failures = 0; st.lastSkip = '' }
    if (total < startTokens) st.paused = false
    const manual = st.forced
    st.forced = false
    const submit = st.forceSwap && st.held?.state === 'ready'
    // Strictly non-blocking: a background call never turns into a foreground
    // model call because it is slow. The conversation proceeds on the old
    // history while it runs. Only a ready, replay-identical summary is offered
    // to the quick native commit below.
    if (st.held?.state === 'running') { skip(st, 'background-wait'); return }
    if (st.held?.state === 'ready') {
      if (!submit && (total < thresholdTokens || manual)) return
      let currentFingerprint = null
      try {
        currentFingerprint = fingerprint(buildBackgroundInput(session, measurement, st.held.seqs))
      } catch { /* history moved; discard and rebuild in the background */ }
      if (currentFingerprint !== st.held.fingerprint) {
        clearHeld(st, 'fingerprint-mismatch')
      } else {
        const ready = st.held
        const range = {
          start: ready.startSeq, end: ready.endSeq, shadowedTokens: ready.shadowedTokens,
          tailTokens: measurement.nodes.slice(ready.startIndex + ready.seqs.length)
            .reduce((sum, n) => sum + (n.tokens ?? n.heuristicTokens ?? 0), 0),
        }
        await commit(agent, signal, st, policy, engine, range, ready, measurement, reason)
        return
      }
    }
    if (st.paused) { skip(st, 'paused'); return }
    if (!manual && total < startTokens) return
    // Leave the final safety band to DSH's own compaction, so the plugin does
    // not launch a second paid summary next to an imminent native transaction.
    const nativeThreshold = Number.isFinite(engine.config?.thresholdRatio) ? engine.config.thresholdRatio : 0.9
    if (total / W >= nativeThreshold - 0.05) { skip(st, 'near-native-threshold'); return }
    const range = selectWindowRange(session, measurement, policy)
    if (range.skip) { skip(st, range.skip); return }
    try {
      startBackground(agent, engine, st, policy, measurement, range, key)
      skip(st, reason || 'background-started')
    } catch (error) { fail(st, policy, 'precompute', error) }
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    try { await handlePreStep(payload) } catch (error) {
      const st = runtime.get(payload.agent?.session?.id)
      if (st && !payload.signal?.aborted) st.lastError = `pre-step: ${error?.message ?? error}`.slice(0, 512)
      ctx.logger?.warn?.(`${LOG} pre-step failed: ${error?.message ?? error}; continuing turn`)
    }
    return next()
  }, { prepend: true })
  ctx.on('session/event', (session, event) => {
    const st = runtime.get(session?.id)
    if (!st) return
    if (event.type === 'compaction/start') {
      st.activeCompactions = true
      if (!st.committing && st.held) clearHeld(st, 'compaction-started')
    } else if (event.type === 'compaction/end' || event.type === 'session/end-seed') {
      st.activeCompactions = false
      if (!st.committing && st.held) clearHeld(st, 'compaction-finished')
    } else if (event.type === 'compaction/prune' && st.held && !st.committing) {
      clearHeld(st, 'span-changed')
    }
  })
  ctx.on('agent/disposed', payload => {
    const sid = (payload?.agent ?? payload)?.session?.id
    const st = runtime.get(sid)
    if (st) clearHeld(st, 'agent-disposed')
    runtime.delete(sid)
  })
  ctx.effect(() => () => {
    disposed = true
    for (const st of runtime.values()) clearHeld(st, 'plugin-disposed')
    runtime.clear()
  }, 'window-compaction: dispose')

  // Tiny same-origin API for the per-window panel.
  ctx.inject(['webServer'], sctx => {
    const snapshot = async sessionId => {
      const policy = policyOf(sessionId)
      const st = runtime.get(sessionId) ?? empty()
      const agent = sctx.get('agents')?.get?.(sessionId)
      let lastMeasured = st.lastMeasured
      if (agent?.session) {
        try {
          const meter = sctx.get('tokenMeter')
          const W = agent.session.requestContext?.()?.contextWindow ?? lastMeasured?.contextWindow ?? meter?.contextPressure?.(agent.session)?.contextWindow
          if (Number.isSafeInteger(W) && W > 0 && meter?.measure) lastMeasured = measure(meter.measure(agent.session), W, policy)
        } catch { /* status is advisory */ }
      }
      const h = st.held
      const held = h && {
        id: h.id, state: h.state, startSeq: h.startSeq, endSeq: h.endSeq, shadowedTokens: h.shadowedTokens,
        tailTokens: h.tailTokens, protectedCount: h.protectedCount, createdAt: h.createdAt,
        readyAt: h.readyAt, fingerprint: shortFingerprint(h.fingerprint), chars: summaryText(h.result).length,
        expired: !!h.holdTtlMs && Date.now() - (h.readyAt ?? h.createdAt) >= h.holdTtlMs,
      }
      return { sessionId, online: !!agent, subagent: agent?.session?.header?.delegationDepth > 0,
        ...policy, runtime: { ...st, held, lastMeasured } }
    }
    const route = (routeName, handler) => {
      sctx.effect(() => sctx.webServer.register({
        kind: 'prefix', path: `${API_PREFIX}/${routeName}`, auth: 'anonymous',
        handler: async (req, res) => {
          if (!isTrustedApiRequest(req, trustedHostsOf(sctx))) { writeError(res, 'forbidden', 'forbidden', 403); return }
          if (req.method !== 'POST') { writeError(res, 'method', 'method not allowed', 405); return }
          try {
            const payload = await readJsonBody(req)
            writeJson(res, { ok: true, value: await handler(payload) })
          } catch (error) { writeError(res, 'error', error instanceof Error ? error.message : String(error)) }
        },
      }))
    }
    const sidOf = payload => {
      const sid = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
      if (!sid || sid.length > 256 || Object.hasOwn(Object.prototype, sid)) throw new Error('无效的 sessionId')
      return sid
    }
    const editable = sid => {
      if (sctx.get('agents')?.get?.(sid)?.session?.header?.delegationDepth > 0) throw new Error('子代理不启用窗口压缩')
      const st = runtimeOf(sid)
      if (st.committing || st.activeCompactions) throw new Error('原生压缩正在进行，请等提交结束后再操作')
      return st
    }
    route('status', async payload => snapshot(sidOf(payload)))
    route('set-enabled', async payload => {
      const sid = sidOf(payload)
      if (typeof payload.enabled !== 'boolean') throw new Error('开关值无效')
      const st = editable(sid)
      if (policyOf(sid).enabled !== payload.enabled) {
        setPolicy(sid, { enabled: payload.enabled })
        reset(st)
      }
      return snapshot(sid)
    })
    route('configure', async payload => {
      const sid = sidOf(payload)
      const patch = {}
      for (const key of ['thresholdRatio', 'startRatio', 'keepTurns', 'holdTtlMs', 'minShadowedTokens', 'maxFailures']) {
        if (payload[key] === undefined) continue
        if (!Number.isFinite(payload[key])) throw new Error(`${key} 必须是数字`)
        patch[key] = payload[key]
      }
      const next = sanitizePolicy({ ...policyOf(sid), ...patch })
      if (patch.keepTurns !== undefined && next.keepTurns !== patch.keepTurns) throw new Error('保留轮数必须是 1–100 的整数')
      if (payload.thresholdRatio !== undefined && next.thresholdRatio !== Number(payload.thresholdRatio)) throw new Error('thresholdRatio 必须在 0.10–0.80')
      if (payload.startRatio !== undefined && next.startRatio !== Number(payload.startRatio)) throw new Error('startRatio 必须小于 thresholdRatio 且大于 0.05')
      if (payload.holdTtlMs !== undefined && next.holdTtlMs !== Number(payload.holdTtlMs)) throw new Error('holdTtlMs 超出允许范围')
      if (payload.minShadowedTokens !== undefined && next.minShadowedTokens !== Number(payload.minShadowedTokens)) throw new Error('minShadowedTokens 必须 ≥ 512 的整数')
      if (payload.maxFailures !== undefined && next.maxFailures !== Number(payload.maxFailures)) throw new Error('maxFailures 必须是 1–10 的整数')
      if (!(next.startRatio < next.thresholdRatio)) throw new Error('startRatio 必须小于 thresholdRatio')
      const st = editable(sid)
      setPolicy(sid, next)
      reset(st)
      return snapshot(sid)
    })
    route('cancel', async payload => {
      const sid = sidOf(payload); const st = editable(sid)
      st.revision++
      st.forced = false
      st.paused = true
      clearHeld(st, 'cancelled')
      return snapshot(sid)
    })
    route('precompute', async payload => {
      const sid = sidOf(payload); const st = editable(sid)
      if (!policyOf(sid).enabled) throw new Error('请先为这个窗口开启异步压缩')
      if (st.circuitUntil > Date.now()) throw new Error('连续失败冷却中，请稍后再试')
      if (st.held && st.held.holdTtlMs && Date.now() - (st.held.readyAt ?? st.held.createdAt) >= st.held.holdTtlMs) clearHeld(st, 'expired')
      if (st.held !== null) throw new Error('当前已有预摘要任务或就绪摘要')
      st.forced = true; st.paused = false; st.lastSkip = ''; st.lastError = ''
      return snapshot(sid)
    })
    route('swap-now', async payload => {
      const sid = sidOf(payload); const st = editable(sid)
      if (!policyOf(sid).enabled) throw new Error('此窗口未启用')
      if (st.held?.state !== 'ready') throw new Error('还没有就绪的预摘要；等生成完成后再点换入')
      if (st.held.holdTtlMs && Date.now() - st.held.readyAt >= st.held.holdTtlMs) {
        clearHeld(st, 'expired'); throw new Error('预摘要已过期，请重新生成')
      }
      st.forceSwap = true; st.lastSkip = ''
      return snapshot(sid)
    })
  })
}
