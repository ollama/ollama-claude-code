import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { DEFAULT_PREFERENCES, forgetInheritedPreferences, loadPreferences, savePreferences } from '../hooks/settings'

// Keep the external store boundary deterministic, while exercising the real
// validation, initialization, serialization, and persistence logic.
function storage() {
  forgetInheritedPreferences()
  const values = new Map<string, unknown>()
  const writes: string[] = []
  let failedKey = ''
  let unreadableKey = ''
  const engine = {
    store: {
      async get(key: string): Promise<unknown> {
        if (key === unreadableKey) throw new Error('Cannot read preferences')
        const value = values.get(key)
        return structuredClone(value)
      },
      async set(key: string, value: unknown): Promise<void> {
        if (key === failedKey) throw new Error('Cannot save preferences')
        writes.push(key)
        values.set(key, structuredClone(value))
      },
    },
  }
  return {
    engine: engine as EngineInterface, store: engine.store, values, writes,
    fail: (key: string) => { failedKey = key },
    unreadable: (key: string) => { unreadableKey = key },
  }
}

async function rejected(promise: Promise<unknown>): Promise<boolean> {
  try {
    await promise
    return false
  } catch {
    return true
  }
}

test('automatic models follow the mode through Off, other edits, and new or branched chats', async () => {
  const { engine, values } = storage()
  expect(await loadPreferences(engine, 'source')).toEqual({ enabled: true, mode: 'subagent', model: 'inkling-2-small:cloud' })
  await savePreferences(engine, 'source', { subagentEffort: 'low' })
  expect((await savePreferences(engine, 'source', { mode: 'full' })).model).toBe('kimi-k3.1-pro:cloud')
  expect((await savePreferences(engine, 'source', { enabled: false })).model).toBe('kimi-k3.1-pro:cloud')
  expect(values.has('preferences:source:model')).toBe(false)
  const source = await loadPreferences(engine, 'source')
  expect(await loadPreferences(engine, 'fresh')).toEqual(source)
  expect(await loadPreferences(engine, 'branch', 'source')).toEqual(source)
  for (const id of ['fresh', 'branch', 'source']) {
    expect((await savePreferences(engine, id, { enabled: true, mode: 'subagent' })).model).toBe('inkling-2-small:cloud')
  }
})

test('choosing the suggested model pins it across mode changes and older sessions', async () => {
  const store = storage()
  const $ = store.engine
  const kimi = 'kimi-k3.1-pro:cloud'
  await savePreferences($, 'one', { enabled: true, mode: 'full', fullEffort: 'max' })
  expect(store.values.get('preference-defaults-v1')).toEqual({ version: 1, value: { enabled: true, mode: 'full', full: '', subagent: '', fullEffort: 'max' } })
  await savePreferences($, 'one', { model: kimi })
  expect(store.values.get('preference-defaults-v1')).toEqual({ version: 1, value: { enabled: true, mode: 'full', full: kimi, subagent: kimi, fullEffort: 'max' } })
  const chosen = { enabled: true, mode: 'full', model: kimi, fullEffort: 'max' }
  expect(await loadPreferences($, 'one')).toEqual(chosen)
  expect(await loadPreferences($, 'next')).toEqual(chosen)
  expect((await savePreferences($, 'next', { mode: 'subagent' })).model).toBe(kimi)
})

test('reading per-mode settings leaves them untouched until the user selects one model', async () => {
  const { engine, values, writes } = storage()
  const legacy = { enabled: false, mode: 'full', full: 'old-main', subagent: 'old-worker', fullEffort: 'high', subagentEffort: 'low' }
  values.set('preferences:old', { version: 1, value: legacy })
  values.set('preferences:old:mode', { version: 1, value: 'subagent' })
  values.set('preferences:old:subagent', { version: 1, value: 'edited-worker' })
  values.set('preference-defaults-v1', { version: 1, value: legacy })
  expect(await loadPreferences(engine, 'old')).toEqual({ enabled: false, mode: 'subagent', model: 'edited-worker', fullEffort: 'high', subagentEffort: 'low' })
  expect(writes).toEqual([])
  expect(await loadPreferences(engine, 'fresh')).toMatchObject({ enabled: false, model: 'old-main' })
  expect(writes).toEqual([])
  expect((await savePreferences(engine, 'old', { mode: 'full' })).model).toBe('old-main')
  await savePreferences(engine, 'old', { model: 'shared-choice' })
  await savePreferences(engine, 'old', { mode: 'subagent' })
  expect((await loadPreferences(engine, 'old')).model).toBe('shared-choice')
  expect((await loadPreferences(engine, 'next')).model).toBe('shared-choice')
})

test('an older chat keeps its only saved model or follows its mode when both were empty', async () => {
  const { engine, values } = storage()
  values.set('preference-defaults-v1', { version: 1, value: { enabled: true, mode: 'subagent', subagent: 'my-default' } })
  values.set('preferences:partial', { version: 1, value: { enabled: true, mode: 'full', full: ' ', subagent: 'only-choice' } })
  values.set('preferences:partial:full', { version: 1, value: '' })
  values.set('preferences:empty', { version: 1, value: { enabled: true, mode: 'full' } })
  expect((await loadPreferences(engine, 'partial')).model).toBe('only-choice')
  expect((await loadPreferences(engine, 'empty')).model).toBe('kimi-k3.1-pro:cloud')
  expect((await savePreferences(engine, 'empty', { mode: 'subagent' })).model).toBe('inkling-2-small:cloud')
})

test('concurrent edits preserve independent fields and the last saved choice', async () => {
  const { engine: $ } = storage()
  await Promise.all([
    savePreferences($, 'one', { model: 'first' }),
    savePreferences($, 'one', { mode: 'full' }),
    savePreferences($, 'one', { model: 'last' }),
    savePreferences($, 'one', { subagentEffort: 'high' }),
  ])
  expect(await loadPreferences($, 'one')).toEqual({ ...DEFAULT_PREFERENCES, model: 'last', mode: 'full', subagentEffort: 'high' })
  expect(await loadPreferences($, 'new')).toEqual(await loadPreferences($, 'one'))
  await savePreferences($, 'one', { subagentEffort: undefined })
  expect((await loadPreferences($, 'one')).subagentEffort).toBeUndefined()
})

test('damaged, unknown-version, and unreadable records are never replaced', async () => {
  const store = storage()
  const $ = store.engine
  const damaged = [
    null,
    { version: 3, value: DEFAULT_PREFERENCES },
    { version: 2, value: { enabled: true, mode: 'subagent' } },
    { version: 2, value: { ...DEFAULT_PREFERENCES, model: 1 } },
    { version: 1, value: { ...DEFAULT_PREFERENCES, mode: 'router' } },
    { version: 1, value: { ...DEFAULT_PREFERENCES, credentials: 'must not be accepted' } },
  ]
  for (const value of damaged) {
    store.values.set('preferences:broken', value)
    expect(await rejected(loadPreferences($, 'broken'))).toBe(true)
    expect(await rejected(savePreferences($, 'broken', { enabled: true }))).toBe(true)
    expect(store.values.get('preferences:broken')).toEqual(value)
  }
  store.unreadable('preferences:unreadable')
  expect(await rejected(loadPreferences($, 'unreadable'))).toBe(true)
  expect(await rejected(savePreferences($, 'unreadable', { enabled: true }))).toBe(true)
  store.values.set('preferences:orphan:full', { version: 1, value: 'orphaned' })
  expect(await rejected(loadPreferences($, 'orphan'))).toBe(true)
  store.values.set('preferences:orphan-model:model', { version: 1, value: 'orphaned' })
  expect(await rejected(loadPreferences($, 'orphan-model'))).toBe(true)
  store.values.set('preferences:edited', { version: 2, value: DEFAULT_PREFERENCES })
  store.values.set('preferences:edited:fullEffort', { version: 1, value: 'unrecognized' })
  expect(await rejected(savePreferences($, 'edited', { enabled: false }))).toBe(true)
  expect(store.writes).toEqual([])
})

test('the latest explicit chat configuration seeds new chats without mixing other chats', async () => {
  const { engine: $ } = storage()
  const first = { ...DEFAULT_PREFERENCES, enabled: true, model: 'first-choice' }
  const second = { ...DEFAULT_PREFERENCES, model: 'second-choice', subagentEffort: 'high' as const }
  await savePreferences($, 'first', first)
  await savePreferences($, 'second', second)
  await Promise.all([
    savePreferences($, 'first', { model: 'first-edited' }),
    savePreferences($, 'second', { mode: 'subagent' }),
  ])
  const latest = { ...second, mode: 'subagent' as const }
  expect(await loadPreferences($, 'first')).toEqual({ ...first, model: 'first-edited' })
  expect(await loadPreferences($, 'new')).toEqual(latest)
  await savePreferences($, 'second', { enabled: false, subagentEffort: 'medium' })
  expect(await loadPreferences($, 'new')).toEqual(latest)
  forgetInheritedPreferences()
  expect(await loadPreferences($, 'new')).toEqual({ ...latest, enabled: false, subagentEffort: 'medium' })
})

test('a late read from another chat cannot change the active model before the first edit', async () => {
  const { engine, store, values } = storage()
  const read = store.get
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  store.get = async key => {
    if (key === 'preferences:previous') await pending
    return read(key)
  }
  const previous = loadPreferences(engine, 'previous')
  expect(await loadPreferences(engine, 'active')).toEqual(DEFAULT_PREFERENCES)
  values.set('preference-defaults-v1', { version: 2, value: { ...DEFAULT_PREFERENCES, model: 'unrelated' } })
  release()
  await previous
  expect((await savePreferences(engine, 'active', { mode: 'full' })).model).toBe('kimi-k3.1-pro:cloud')
})

test('a branch inherits the source in memory until its first edit', async () => {
  const { engine, values, writes } = storage()
  const old = { ...DEFAULT_PREFERENCES, model: 'old-chat' }
  await savePreferences(engine, 'old', old)
  await savePreferences(engine, 'chosen', { model: 'new-worker' })
  const before = writes.length
  expect(await loadPreferences(engine, 'branch', 'old')).toEqual(old)
  expect(writes).toHaveLength(before)
  await savePreferences(engine, 'old', { model: 'new-choice' })
  expect(await loadPreferences(engine, 'branch')).toEqual(old)
  expect(values.has('preferences:branch')).toBe(false)
  await savePreferences(engine, 'branch', { enabled: false })
  forgetInheritedPreferences()
  expect(await loadPreferences(engine, 'branch')).toEqual({ ...old, enabled: false })
  expect((await loadPreferences(engine, 'old')).model).toBe('new-choice')
})

test('a failed defaults update reports the saved chat and preserves prior new-chat defaults', async () => {
  const store = storage()
  const $ = store.engine
  await savePreferences($, 'one', { model: 'before' })
  store.fail('preference-defaults-v1')
  let message = ''
  try { await savePreferences($, 'one', { model: 'after', mode: 'full' }) }
  catch (error) { message = error instanceof Error ? error.message : String(error) }
  expect(message).toContain('Saved this chat')
  expect(message).toContain('could not update defaults')
  expect((await loadPreferences($, 'one')).model).toBe('after')
  expect(await loadPreferences($, 'new')).toEqual({ ...DEFAULT_PREFERENCES, model: 'before' })
  store.fail('')
  await savePreferences($, 'one', { mode: 'full' })
  expect(await loadPreferences($, 'next')).toEqual({ ...DEFAULT_PREFERENCES, mode: 'full', model: 'after' })
})

test('malformed or unreadable defaults cannot be overwritten by explicit saves', async () => {
  const store = storage()
  const $ = store.engine
  const own = { ...DEFAULT_PREFERENCES, model: 'own-chat' }
  store.values.set('preferences:one', { version: 2, value: own })
  for (const damaged of [null, { version: 3, value: own }, { version: 1, value: { ...own, mode: 'router' } }]) {
    store.values.set('preference-defaults-v1', damaged)
    expect(await rejected(savePreferences($, 'one', { model: 'replacement' }))).toBe(true)
    expect(await rejected(loadPreferences($, 'new'))).toBe(true)
    expect(store.values.get('preference-defaults-v1')).toEqual(damaged)
    expect(await loadPreferences($, 'one')).toEqual(own)
  }
  store.unreadable('preference-defaults-v1')
  expect(await rejected(savePreferences($, 'one', { enabled: true }))).toBe(true)
  expect(await rejected(loadPreferences($, 'unreadable'))).toBe(true)
  expect(await loadPreferences($, 'explicit-copy', 'one')).toEqual(own)
  expect(store.writes).toEqual([])
})

test('invalid patches are rejected before writing any valid field', async () => {
  const store = storage()
  const $ = store.engine
  await loadPreferences($, 'one')
  store.writes.length = 0
  expect(await rejected(savePreferences($, 'one', {}))).toBe(true)
  expect(await rejected(savePreferences($, 'one', { enabled: true, model: '  ' }))).toBe(true)
  expect(await rejected(savePreferences($, 'one', { enabled: true, mode: 'router' } as never))).toBe(true)
  expect(await rejected(savePreferences($, 'one', { enabled: true, credentials: 'invalid' } as never))).toBe(true)
  expect(store.writes).toEqual([])
  expect(await loadPreferences($, 'one')).toEqual(DEFAULT_PREFERENCES)
})

test('a partial patch failure preserves successful fields without publishing partial defaults', async () => {
  const store = storage()
  const $ = store.engine
  await savePreferences($, 'one', { model: 'native-choice' })
  store.fail('preferences:one:mode')
  let message = ''
  try { await savePreferences($, 'one', { enabled: false, mode: 'full', model: 'worker' }) }
  catch (error) { message = error instanceof Error ? error.message : String(error) }
  expect(message).toContain('Some chat changes were saved')
  expect(message).toContain('Defaults are unchanged')
  expect(await loadPreferences($, 'one')).toEqual({ ...DEFAULT_PREFERENCES, model: 'native-choice', enabled: false })
  expect(await loadPreferences($, 'fresh')).toEqual({ ...DEFAULT_PREFERENCES, model: 'native-choice' })
  store.fail('')
  expect((await savePreferences($, 'one', { enabled: true, mode: 'full', model: 'worker' })).model).toBe('worker')
  expect(await loadPreferences($, 'next')).toEqual({ enabled: true, mode: 'full', model: 'worker' })
})

test('patch publication rereads unrelated durable edits instead of overwriting them', async () => {
  const { engine: $, store, values } = storage()
  await loadPreferences($, 'one')
  const persist = store.set
  store.set = async (key, value) => {
    await persist(key, value)
    if (key === 'preferences:one:mode') {
      values.set('preferences:one:model', { version: 1, value: 'other-process-choice' })
    }
  }
  const expected = { ...DEFAULT_PREFERENCES, mode: 'subagent' as const, subagentEffort: 'high' as const, model: 'other-process-choice' }
  expect(await savePreferences($, 'one', { mode: 'subagent', subagentEffort: 'high' })).toEqual(expected)
  expect(await loadPreferences($, 'fresh')).toEqual(expected)
})

test('opening chats with Ollama off creates no records and preserves automatic model selection', async () => {
  const { engine, values, writes } = storage()
  values.set('preference-defaults-v1', { version: 2, value: { enabled: false, mode: 'full', model: null } })
  for (let i = 0; i < 20; i++) {
    expect(await loadPreferences(engine, 'chat-' + i)).toEqual({ enabled: false, mode: 'full', model: 'kimi-k3.1-pro:cloud' })
  }
  expect(writes).toEqual([])
  expect(values.size).toBe(1)
  values.set('preference-defaults-v1', { version: 2, value: DEFAULT_PREFERENCES })
  expect(await savePreferences(engine, 'chat-19', { mode: 'subagent' })).toEqual({ ...DEFAULT_PREFERENCES, enabled: false })
  expect(values.get('preferences:chat-19')).toMatchObject({ value: { model: null } })
})
