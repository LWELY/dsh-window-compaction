import test from 'node:test'
import assert from 'node:assert/strict'
import { buildBackgroundInput, fingerprint, selectWindowRange, stableStringify } from '../src/host/core.js'
import { commitRegion } from '../src/host/native.js'

function assistant(seq, calls = [], turn = 1) {
  return { seq, type: 'assistant/message', data: { turn, message: { role: 'assistant', content: calls.map(id => ({ type: 'tool-call', id })) } } }
}
function user(seq, text = 'u', source = { kind: 'user' }) {
  return { seq, type: 'user/message', data: { content: [{ type: 'text', text }], source, role: 'user' } }
}
function checkpoint(seq) {
  return user(seq, 'checkpoint', { kind: 'compact-checkpoint', compactionId: 'c' })
}
function toolResult(seq, turn = 1) {
  return { seq, type: 'tool/result', data: { turn, message: { role: 'tool', content: [] } } }
}
function makeSession(events) {
  const bySeq = new Map(events.map(e => [e.seq, e]))
  return {
    id: 's1',
    surface: { nodes: events.map(e => e.seq) },
    eventAt: seq => bySeq.get(seq),
    deriveEventMessage: event => event?.type === 'user/message' ? event.data : event?.data?.message ?? null,
    requestHeader: () => ({ config: { provider: 'p', model: 'm' }, tools: [{ name: 'read' }] }),
  }
}
const measurement = nodes => ({ totalTokens: nodes.length * 1000, surfaceTokens: nodes.length * 1000, nodes: nodes.map(seq => ({ seq, tokens: 1000, heuristicTokens: 1000 })) })

test('stableStringify sorts keys and handles arrays', () => {
  assert.equal(stableStringify({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}')
})

test('protects the latest pending turn including trailing injected user messages', () => {
  const events = [
    { seq: 1, type: 'system/message', data: { message: { role: 'system', content: [] } } },
    user(2, 'old question'), assistant(3), user(4, 'old answer'), assistant(5),
    user(6, 'new question'), user(7, 'reminder for new question', { kind: 'runtime-context' }),
  ]
  const session = makeSession(events)
  const range = selectWindowRange(session, measurement(events.map(e => e.seq)), { minShadowedTokens: 100 })
  assert.equal(range.skip, undefined)
  assert.deepEqual(range.seqs, [2, 3, 4, 5])
  assert.equal(range.start, 2)
  assert.equal(range.end, 5)
  assert.deepEqual(range.protectedSeqs, [6, 7])
  assert.equal(range.shadowedTokens, 4000)
  assert.equal(range.tailTokens, 2000)
})

test('inside an active tool loop the whole current turn is protected and only older history is selected', () => {
  const events = [
    { seq: 1, type: 'system/message', data: { message: { role: 'system', content: [] } } },
    user(2, 'old'), assistant(3, [], 1), user(4, 'current'), assistant(5, ['c1'], 2), toolResult(6, 2),
  ]
  const session = makeSession(events)
  const range = selectWindowRange(session, measurement(events.map(e => e.seq)), { minShadowedTokens: 100 })
  assert.equal(range.skip, undefined)
  assert.deepEqual(range.seqs, [2, 3])
  assert.deepEqual(range.protectedSeqs, [4, 5, 6])
})

test('does not split a tool call from its result', () => {
  const events = [
    { seq: 1, type: 'system/message', data: { message: { role: 'system', content: [] } } },
    user(2, 'old'), assistant(3, ['c1'], 1), toolResult(4, 1), assistant(5, [], 1),
    user(6, 'current'), assistant(7, [], 2),
  ]
  const session = makeSession(events)
  const range = selectWindowRange(session, measurement(events.map(e => e.seq)), { minShadowedTokens: 100 })
  assert.equal(range.skip, undefined)
  assert.deepEqual(range.seqs, [2, 3, 4, 5])
})

test('refuses to compact when only the current unanswered turn exists', () => {
  const events = [
    { seq: 1, type: 'system/message', data: { message: { role: 'system', content: [] } } },
    user(2, 'current'), assistant(3, ['c1'], 1), toolResult(4, 1),
  ]
  const range = selectWindowRange(makeSession(events), measurement([1, 2, 3, 4]), { minShadowedTokens: 100 })
  assert.equal(range.skip, 'no-older-round')
})

test('keeps protecting the current turn when native compaction replaced its user prompt mid-turn', () => {
  // Surface order is not numeric-seq order after a checkpoint is inserted.
  const events = [
    { seq: 1, type: 'system/message', data: { message: { role: 'system', content: [] } } },
    checkpoint(20),
    user(21, 'fresh workspace reminder', { kind: 'agent-instructions' }),
    assistant(22, ['c1'], 248),
    toolResult(23, 248),
  ]
  const range = selectWindowRange(makeSession(events), measurement([1, 20, 21, 22, 23]), { minShadowedTokens: 100 })
  assert.equal(range.skip, 'no-balanced-span')
})

test('fingerprint ignores derived inputTokens but changes with replay content', () => {
  const session = makeSession([
    { seq: 1, type: 'system/message', data: { message: { role: 'system', content: [] } } },
    user(2), assistant(3),
  ])
  const a = buildBackgroundInput(session, measurement([1, 2, 3]), [2, 3])
  const b = { ...a, inputTokens: 123456 }
  assert.equal(fingerprint(a), fingerprint(b))
  assert.ok(a.inputTokens > 0)
  const c = { ...a, messages: [...a.messages, { role: 'user', content: 'x' }] }
  assert.notEqual(fingerprint(a), fingerprint(c))
})

test('first replay retains the entire tool result, just like native compactRegion', () => {
  const session = makeSession([
    { seq: 1, type: 'system/message', data: { message: { role: 'system', content: [] } } },
    user(2), assistant(3, ['c1'], 1),
    { seq: 4, type: 'tool/result', data: { turn: 1, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'x'.repeat(5000) }] } } },
  ])
  const raw = buildBackgroundInput(session, measurement([1, 2, 3, 4]), [2, 3, 4])
  assert.equal(raw.messages[1].role, 'user')
  assert.equal(raw.messages.at(-1).content[0].text.length, 5000)
  assert.throws(() => buildBackgroundInput(session, measurement([1, 2, 4]), [2, 4]), /span changed/)
})

test('keeps N distinct turns, not N tool steps or reminders; honors surface positions', () => {
  const events = [checkpoint(97), user(2), assistant(3), user(4), assistant(5, ['a'], 2), toolResult(6, 2),
    user(7, 'reminder', { kind: 'time-context' }), assistant(8, [], 2), user(9),
    { seq: 10, type: 'developer/message' }, assistant(11, ['b'], 3), toolResult(12, 3)]
  const select = keepTurns => selectWindowRange(makeSession(events), measurement(events.map(e => e.seq)), { minShadowedTokens: 1, keepTurns })
  assert.deepEqual(select(1).protectedSeqs, [9, 10, 11, 12])
  assert.deepEqual(select(2).seqs, [97, 2, 3])
  assert.equal(select(3).skip, 'no-balanced-span')
  assert.equal(select(4).skip, 'no-older-round')
  assert.equal(select(0).skip, 'invalid-keep-turns')
  events.push(user(13), user(14, 'system', { kind: 'runtime-context' }))
  assert.equal(select(2).protectFromSeq, 9)
})

test('an unfinished pair crossing a proposed cut prevents submission', () => {
  const events = [user(1), assistant(2, ['x']), user(3), toolResult(4, 2)]
  const r = selectWindowRange(makeSession(events), measurement([1, 2, 3, 4]), { minShadowedTokens: 1 })
  assert.equal(r.skip, 'no-balanced-span')
})

test('commit wrapper aborts on mismatch or a repeat summarize; it never calls a foreground model', async () => {
  const input = { messages: [{ role: 'user', content: 'x' }] }
  const route = [['p', 'm', undefined], ['p', 'm', undefined]]
  const events = new Map([[3, { type: 'compaction/end', data: { compactionId: 'c', error: null } }]])
  const session = {
    id: 's', surface: { nodes: [1, 2] }, eventAt: seq => events.get(seq),
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
  }
  const agent = { session, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  const ready = {
    engine: null, routeKey: JSON.stringify(route), startSeq: 1, endSeq: 2, seqs: [1, 2],
    startIndex: 0, headSeq: 1, holdTtlMs: 0, fingerprint: fingerprint(input),
    result: { summary: [{ type: 'text', text: 'ok' }] },
  }
  const range = { start: 1, end: 2 }
  let foregroundCalls = 0
  const repeat = {
    summarize() { foregroundCalls++; throw Error('foreground model called') },
    async compactRegion() {
      await this.summarize(input, agent)
      await this.summarize(input, agent) // native size recovery must not become a paid call
      return { compactionId: 'c', endSeq: 3, shadowedRange: range }
    },
  }
  ready.engine = repeat
  await assert.rejects(commitRegion(repeat, agent, new AbortController().signal, range, ready, () => true),
    error => error.code === 'WINDOW_COMPACTION_MISS' && error.reason === 'held-unusable')
  assert.equal(foregroundCalls, 0)

  ready.fingerprint = 'not-the-current-input'
  const changed = {
    summarize() { foregroundCalls++; throw Error('foreground model called') },
    async compactRegion() { await this.summarize(input, agent) },
  }
  ready.engine = changed
  await assert.rejects(commitRegion(changed, agent, new AbortController().signal, range, ready, () => true),
    error => error.code === 'WINDOW_COMPACTION_MISS' && error.reason === 'fingerprint-mismatch')
  assert.equal(foregroundCalls, 0)
})
