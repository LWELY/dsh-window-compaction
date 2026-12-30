/** DSH 0.4.0-rc.1 bridge. No changes to a shared preset, even during commit. */
import { fingerprint } from './core.js'

const original = Symbol.for('cordis.original')

export function engineFor(ctx, agent) {
  const service = ctx.get('agentPresets')?.serviceFor(agent, 'compaction')
  // serviceFor can return a fresh Cordis proxy at each lookup. The native
  // receiver owns the llm/tokenMeter injection site and stable identity.
  const engine = service?.[original] ?? service
  return typeof engine?.summarize === 'function' && typeof engine?.compactRegion === 'function' ? engine : null
}

const route = selection => [selection?.provider, selection?.model, selection?.reasoningEffort]

// A router can select a different logical name than the last durable header.
// Compare each of these with its own snapshot, never with the other one.
export function routeKey(agent, selection = agent.model?.current?.()) {
  return JSON.stringify([route(agent.session.requestHeader()?.config), route(selection)])
}

export function invalidReason(held, engine, agent, key, now = Date.now()) {
  if (held.engine !== engine || held.routeKey !== key) return 'route-changed'
  if (held.holdTtlMs && now - (held.readyAt ?? held.createdAt) >= held.holdTtlMs) return 'expired'
  const nodes = agent.session.surface.nodes
  const start = nodes.indexOf(held.startSeq)
  if (nodes[0] !== held.headSeq || start !== held.startIndex ||
      held.seqs.some((seq, i) => nodes[start + i] !== seq)) return 'span-changed'
  return null
}

/**
 * compactRegion -> compactRange -> regionDependencies() dispatches through
 * this.summarize in rc.1. Only this invocation gets an override. All methods,
 * injection context, lock checks, pressure counters and persistence are native.
 * Do not trust a summary hit as evidence of a successful checkpoint.
 */
export async function commitRegion(engine, agent, signal, range, ready, stillCurrent) {
  if (!ready) {
    const error = new Error('no precomputed summary')
    error.code = 'WINDOW_COMPACTION_MISS'
    error.reason = 'no-ready-summary'
    throw error
  }
  const session = agent.session
  let served = false, miss = null
  const receiver = Object.create(engine, {
    summarize: { value(input, owner, abort) {
      abort?.throwIfAborted()
      if (served) miss = 'held-unusable'
      if (!miss) {
        if (owner?.session !== session || !stillCurrent()) miss = 'held-unusable'
        else {
          miss = invalidReason(ready, engine, owner, routeKey(owner))
          if (!miss && fingerprint(input) !== ready.fingerprint) miss = 'fingerprint-mismatch'
        }
      }
      if (miss) {
        // Never turn a miss, a route/tool change, or native size-error recovery
        // into a paid foreground model call. Abort quickly and rebuild in the
        // background on a later step.
        const error = new Error(`precomputed summary rejected: ${miss}`)
        error.code = 'WINDOW_COMPACTION_MISS'
        error.reason = miss
        throw error
      }
      served = true
      return Promise.resolve(ready.result)
    } },
  })
  const result = await receiver.compactRegion(range.start, range.end, agent, signal)
  const end = result && session.eventAt(result.endSeq)
  if (end?.type !== 'compaction/end' || end.data.error != null ||
      end.data.compactionId !== result.compactionId || result.shadowedRange?.start !== range.start ||
      result.shadowedRange?.end !== range.end) throw new Error('native checkpoint was not confirmed')
  return { result }
}
