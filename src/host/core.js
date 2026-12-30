/**
 * Pure helpers for window-scoped async compaction.
 *
 * Replay-input/fingerprint arithmetic is adapted from dsh-background-compaction
 * 0.4.0 (MIT, Copyright (c) 2026 OZONGO); see THIRD-PARTY-NOTICES.md.
 * Tool-pairing semantics mirror @deepseek-ai/dsh-compaction 0.4.0-rc.1.
 */
import { createHash } from 'node:crypto'

export function stableStringify(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value !== 'object') return 'null'
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item === undefined ? null : item)).join(',')}]`
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

export function replayPayload(input) {
  return {
    ...(input?.tools === undefined ? {} : { tools: input.tools }),
    messages: input?.messages ?? [],
  }
}

export function fingerprint(input) {
  return createHash('sha256').update(stableStringify(replayPayload(input))).digest('hex')
}

export function shortFingerprint(fp) {
  return typeof fp === 'string' ? fp.slice(0, 12) : 'none'
}

export function nodeTokens(node) {
  return node?.tokens ?? node?.heuristicTokens ?? 0
}

/** Heuristic tool-schema price from @deepseek-ai/dsh-token-meter 0.4.0-rc.1. */
export function estimateToolsTokens(header) {
  const tools = header?.tools
  if (!Array.isArray(tools) || tools.length === 0) return 0
  return Math.ceil(JSON.stringify(tools).length / 4) + 4
}

export function buildSummarizationInput(session, shadowedSeqs) {
  const header = session.requestHeader()
  const headSeq = session.surface.nodes[0]
  const head = headSeq === undefined ? undefined : session.eventAt(headSeq)
  const system = head?.type === 'system/message' ? session.deriveEventMessage(head) : null
  const regionMessages = shadowedSeqs
    .map(seq => session.deriveEventMessage(session.eventAt(seq)))
    .filter(message => message !== null && message !== undefined)
  return {
    ...(header?.tools === undefined ? {} : { tools: header.tools }),
    messages: system === null ? regionMessages : [system, ...regionMessages],
  }
}

export function buildBackgroundInput(session, measurement, shadowedSeqs) {
  // The first native attempt replays full content. Only native size-error
  // recovery may shorten results or omit history; never pre-apply its budgets.
  const replay = buildSummarizationInput(session, shadowedSeqs)
  const nodes = Array.isArray(measurement?.nodes) ? measurement.nodes : []
  const surfaceNodes = session.surface?.nodes ?? []
  const startIdx = surfaceNodes.indexOf(shadowedSeqs[0])
  if (startIdx < 0 || !shadowedSeqs.length || shadowedSeqs.some((seq, i) =>
    surfaceNodes[startIdx + i] !== seq || nodes[startIdx + i]?.seq !== seq)) throw new Error('selected span changed')
  const selectedNodes = nodes.slice(startIdx, startIdx + shadowedSeqs.length)
  const toolsTokens = estimateToolsTokens(session.requestHeader())
  const headNode = nodes[0]
  const headSeq = surfaceNodes[0]
  const head = headSeq === undefined ? undefined : session.eventAt(headSeq)
  const fixedTokens = toolsTokens + (head?.type === 'system/message' ? nodeTokens(headNode) : 0)
  const selectedTokens = selectedNodes.reduce((total, node) => total + nodeTokens(node), 0)
  const surfaceTokens = Number.isFinite(measurement?.surfaceTokens)
    ? measurement.surfaceTokens
    : nodes.reduce((total, node) => total + nodeTokens(node), 0)
  const denominator = toolsTokens + surfaceTokens
  const totalTokens = Number.isFinite(measurement?.totalTokens) ? measurement.totalTokens : surfaceTokens + toolsTokens
  const inputScale = denominator > 0 ? Math.max(1, totalTokens / denominator) : 1
  const inputTokens = Math.max(1, Math.ceil(inputScale * (fixedTokens + selectedTokens)))
  return { ...replay, inputTokens }
}

function eventDelta(event) {
  if (event?.type === 'assistant/message') {
    return (event.data?.message?.content ?? []).filter(block => block?.type === 'tool-call').length
  }
  if (event?.type === 'tool/result') return -1
  return 0
}

function surfaceBalances(session) {
  const nodes = session.surface?.nodes ?? []
  const cutBalanced = [true]
  let open = 0
  for (const seq of nodes) {
    const event = session.eventAt(seq)
    if (event === undefined) throw new Error(`window-compaction: surface seq ${seq} has no event`)
    open += eventDelta(event)
    if (open < 0) throw new Error(`window-compaction: tool/result at ${seq} has no matching call`)
    cutBalanced.push(open === 0)
  }
  return cutBalanced
}

function isCheckpoint(event) {
  return event?.type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint'
}

const dialogueSources = new Set(['user', 'user-question-reply', 'im', 'agent-message', 'team-message', 'goal', 'schedule', 'webhook'])
function isRealUser(event) {
  const kind = event?.data?.source?.kind
  return event?.type === 'user/message' && (kind === undefined || dialogueSources.has(kind))
}

// A turn can contain many steps and injected user-role messages. Use the first
// response of each distinct turn and include everything after the prior turn's
// last response. This also protects prompts separated by developer/tool updates.
function protectedStart(session, nodes, firstIdx, keepTurns) {
  const starts = []
  let previousTurn, lastResponse = firstIdx - 1, pending = false
  for (let i = firstIdx; i < nodes.length; i++) {
    const event = session.eventAt(nodes[i])
    if (isRealUser(event)) pending = true
    if (event?.type !== 'assistant/message' && event?.type !== 'tool/result') continue
    const turn = event.data?.turn
    if (!Number.isInteger(turn)) return -1 // no reliable boundary: do not guess
    if (turn !== previousTurn) {
      let start = lastResponse + 1
      while (start < i && isCheckpoint(session.eventAt(nodes[start]))) start++
      starts.push(start)
      previousTurn = turn
    }
    lastResponse = i
    pending = false
  }
  if (pending) starts.push(lastResponse + 1)
  return starts.at(-keepTurns) ?? -1
}

/**
 * Select the stable old span before the current/latest user turn.
 * Everything from the protected turn onward stays as raw messages; native
 * compactRegion quotes only the selected shadowed span.
 */
export function selectWindowRange(session, measurement, options = {}) {
  const nodes = session.surface?.nodes ?? []
  const priced = Array.isArray(measurement?.nodes) ? measurement.nodes : []
  if (nodes.length === 0 || priced.length === 0) return { skip: 'empty-surface' }
  if (nodes.length !== priced.length || nodes.some((seq, i) => seq !== priced[i]?.seq)) return { skip: 'measurement-mismatch' }

  let firstIdx = 0
  const head = session.eventAt(nodes[0])
  if (head?.type === 'system/message') firstIdx = 1
  if (firstIdx >= nodes.length - 1) return { skip: 'no-answered-history' }

  const keepTurns = options.keepTurns ?? 1
  if (!Number.isSafeInteger(keepTurns) || keepTurns < 1) return { skip: 'invalid-keep-turns' }
  const protectIdx = protectedStart(session, nodes, firstIdx, keepTurns)
  if (protectIdx <= firstIdx) return { skip: 'no-older-round' }

  let balances
  try { balances = surfaceBalances(session) } catch (error) { return { skip: `pairing:${error.message}` } }
  const endIdx = protectIdx - 1
  const endType = session.eventAt(nodes[endIdx])?.type
  if (!balances[firstIdx] || !balances[protectIdx] || !['assistant/message', 'tool/result'].includes(endType)) return { skip: 'no-balanced-span' }

  const tokens = priced.slice(firstIdx, endIdx + 1).reduce((sum, node) => sum + nodeTokens(node), 0)
  const floor = Number.isFinite(options.minShadowedTokens) ? options.minShadowedTokens : 4096
  if (tokens < floor) return { skip: 'span-too-small' }
  const tailTokens = priced.slice(endIdx + 1).reduce((sum, node) => sum + nodeTokens(node), 0)
  return {
    start: nodes[firstIdx],
    end: nodes[endIdx],
    seqs: nodes.slice(firstIdx, endIdx + 1),
    shadowedTokens: tokens,
    tailTokens,
    protectedSeqs: nodes.slice(protectIdx),
    protectFromSeq: nodes[protectIdx],
  }
}
