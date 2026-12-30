import test from 'node:test'
import assert from 'node:assert/strict'

// Only the plain state store is exercised here, not a fake DOM or React render.
let moduleDefinition
globalThis.window = { __ModuleLoader__: { load(definition) { moduleDefinition = definition } } }
await import('../client.js')
delete globalThis.window
const { createPanelStore } = moduleDefinition.factory(() => ({}))
const sample = { sessionId: 'A', keepTurns: 1, startRatio: .32, thresholdRatio: .35 }

test('poll, failed save and enable toggle do not erase edits; valid save clears them', async () => {
  let count = 0
  const store = createPanelStore('A', async (method, args) => {
    assert.equal(args.sessionId, 'A')
    if (method === 'configure') {
      if (++count === 1) throw Error('save failed')
      return { ...sample, ...args }
    }
    return sample
  })
  await store.refresh()
  store.change('keep', '4')
  await store.refresh()
  await store.run('set-enabled', { enabled: false })
  await store.run('configure')
  await store.refresh()
  assert.equal(store.snapshot().draft.keep, '4')
  assert.equal(store.snapshot().error, 'save failed')
  await store.run('configure')
  assert.equal(store.snapshot().data.keepTurns, 4)
  assert.equal(store.snapshot().draft, null)
  assert.ok(store.snapshot().saved)
})

test('stale poll cannot undo a save or deliver state to a different session', async () => {
  const wait = Promise.withResolvers()
  let first = true
  const a = createPanelStore('A', async (method, args) => {
    if (first) { first = false; return sample }
    return method === 'status' ? wait.promise : { ...sample, ...args }
  })
  await a.refresh()
  const old = a.refresh()
  a.change('keep', '9')
  await a.run('configure')
  wait.resolve(sample)
  await old
  assert.equal(a.snapshot().data.keepTurns, 9)
  a.stop()
  const b = createPanelStore('B', async () => sample)
  await b.refresh()
  assert.equal(b.snapshot().data, null)
  assert.equal(b.snapshot().draft, null)
})

test('invalid fields do not submit; revert restores applied settings', async () => {
  let requests = 0
  const store = createPanelStore('A', async () => { requests++; return sample })
  await store.refresh()
  for (const [name, value] of [['keep', '101'], ['keep', '0'], ['start', '35'], ['keep', ''], ['keep', '1.5']]) {
    store.change(name, value)
    await store.run('configure')
    assert.ok(store.snapshot().error)
    store.revert()
    assert.equal(store.snapshot().draft, null)
  }
  assert.equal(requests, 1)
})

test('unsaved settings survive switching away and back, but cannot enable the old policy', async () => {
  let enabled = false
  const send = async (method, { sessionId }) => {
    if (method === 'set-enabled') enabled = true
    return { ...sample, sessionId, enabled }
  }
  const a = createPanelStore('remember', send)
  await a.refresh()
  a.change('keep', '6')
  await a.run('set-enabled', { enabled: true })
  assert.equal(enabled, false)
  a.stop()
  const b = createPanelStore('different', send)
  await b.refresh()
  assert.equal(b.snapshot().draft, null)
  const again = createPanelStore('remember', send)
  await again.refresh()
  assert.equal(again.snapshot().draft.keep, '6')
  again.revert()
  await again.run('set-enabled', { enabled: true })
  assert.equal(enabled, true)
})
