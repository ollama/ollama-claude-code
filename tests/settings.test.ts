import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { copyPreferences, DEFAULT_PREFERENCES, loadPreferences, savePreference, savePreferences } from '../hooks/settings'

// Keep the external store boundary deterministic, while exercising the real
// validation, initialization, serialization, and persistence logic.
function storage() {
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
  await savePreference(engine, 'source', 'subagentEffort', 'low')
  expect((await savePreference(engine, 'source', 'mode', 'full')).model).toBe('kimi-k3.1-pro:cloud')
  expect((await savePreference(engine, 'source', 'enabled', false)).model).toBe('kimi-k3.1-pro:cloud')
  expect(values.has('preferences:source:model')).toBe(false)
  const source = await loadPreferences(engine, 'source')
  expect(await loadPreferences(engine, 'fresh')).toEqual(source)
  expect(await copyPreferences(engine, 'source', 'branch')).toEqual(source)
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
  await savePreference($, 'one', 'model', kimi)
  expect(store.values.get('preference-defaults-v1')).toEqual({ version: 1, value: { enabled: true, mode: 'full', full: kimi, subagent: kimi, fullEffort: 'max' } })
  const chosen = { enabled: true, mode: 'full', model: kimi, fullEffort: 'max' }
  expect(await loadPreferences($, 'one')).toEqual(chosen)
  expect(await loadPreferences($, 'next')).toEqual(chosen)
  expect((await savePreference($, 'next', 'mode', 'subagent')).model).toBe(kimi)
})

test('migration keeps the model last shown in the picker across mode changes and reloads', async () => {
  const { engine, values } = storage()
  const legacy = { enabled: false, mode: 'full', full: 'old-main', subagent: 'old-worker', fullEffort: 'high', subagentEffort: 'low' }
  values.set('preferences:old', { version: 1, value: legacy })
  values.set('preferences:old:mode', { version: 1, value: 'subagent' })
  values.set('preferences:old:subagent', { version: 1, value: 'edited-worker' })
  values.set('preference-defaults-v1', { version: 1, value: legacy })
  const migrated = { enabled: false, mode: 'subagent', model: 'edited-worker', fullEffort: 'high', subagentEffort: 'low' }
  expect(await loadPreferences(engine, 'old')).toEqual(migrated)
  expect(await loadPreferences(engine, 'fresh')).toMatchObject({ enabled: false, model: 'old-main' })
  expect(await savePreference(engine, 'old', 'mode', 'full')).toEqual({ ...migrated, mode: 'full' })
  await savePreference(engine, 'old', 'model', 'shared-choice')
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
  expect((await savePreference(engine, 'empty', 'mode', 'subagent')).model).toBe('inkling-2-small:cloud')
})

test('a failed model migration can be retried without losing either legacy value', async () => {
  const store = storage()
  const legacy = { version: 1, value: { enabled: true, mode: 'full', full: 'main', subagent: 'worker' } }
  store.values.set('preferences:old', legacy)
  store.fail('preferences:old')
  expect(await rejected(loadPreferences(store.engine, 'old'))).toBe(true)
  expect(store.values.get('preferences:old')).toEqual(legacy)
  store.fail('')
  expect((await loadPreferences(store.engine, 'old')).model).toBe('main')
})

test('concurrent edits preserve independent fields and the last saved choice', async () => {
  const { engine: $ } = storage()
  await Promise.all([
    savePreference($, 'one', 'model', 'first'),
    savePreference($, 'one', 'mode', 'full'),
    savePreference($, 'one', 'model', 'last'),
    savePreference($, 'one', 'subagentEffort', 'high'),
  ])
  expect(await loadPreferences($, 'one')).toEqual({ ...DEFAULT_PREFERENCES, model: 'last', mode: 'full', subagentEffort: 'high' })
  expect(await loadPreferences($, 'new')).toEqual(await loadPreferences($, 'one'))
  await savePreference($, 'one', 'subagentEffort', undefined)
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
    expect(await rejected(savePreference($, 'broken', 'enabled', true))).toBe(true)
    expect(store.values.get('preferences:broken')).toEqual(value)
  }
  store.unreadable('preferences:unreadable')
  expect(await rejected(loadPreferences($, 'unreadable'))).toBe(true)
  expect(await rejected(savePreference($, 'unreadable', 'enabled', true))).toBe(true)
  store.values.set('preferences:orphan:full', { version: 1, value: 'orphaned' })
  expect(await rejected(loadPreferences($, 'orphan'))).toBe(true)
  store.values.set('preferences:orphan-model:model', { version: 1, value: 'orphaned' })
  expect(await rejected(loadPreferences($, 'orphan-model'))).toBe(true)
  store.values.set('preferences:edited', { version: 2, value: DEFAULT_PREFERENCES })
  store.values.set('preferences:edited:fullEffort', { version: 1, value: 'unrecognized' })
  expect(await rejected(savePreference($, 'edited', 'enabled', false))).toBe(true)
  expect(store.writes).toEqual([])
})

test('the latest explicit chat configuration seeds new chats without mixing other chats', async () => {
  const { engine: $ } = storage()
  const first = { ...DEFAULT_PREFERENCES, enabled: true, model: 'first-choice' }
  const second = { ...DEFAULT_PREFERENCES, model: 'second-choice', subagentEffort: 'high' as const }
  await loadPreferences($, 'first', first)
  await loadPreferences($, 'second', second)
  await Promise.all([
    savePreference($, 'first', 'model', 'first-edited'),
    savePreference($, 'second', 'mode', 'subagent'),
  ])
  const latest = { ...second, mode: 'subagent' as const }
  expect(await loadPreferences($, 'new')).toEqual(latest)
  expect(await loadPreferences($, 'first', second)).toEqual({ ...first, model: 'first-edited' })
  await savePreferences($, 'second', { enabled: false, subagentEffort: 'medium' })
  expect(await loadPreferences($, 'next')).toEqual({ ...latest, enabled: false, subagentEffort: 'medium' })
  expect(await loadPreferences($, 'new')).toEqual(latest)
})

test('branching copies choices once without publishing them as new defaults', async () => {
  const { engine } = storage()
  const old = { ...DEFAULT_PREFERENCES, model: 'old-chat' }
  await loadPreferences(engine, 'old', old)
  await savePreference(engine, 'chosen', 'model', 'new-worker')
  expect(await copyPreferences(engine, 'old', 'branch')).toEqual(old)
  expect((await loadPreferences(engine, 'fresh')).model).toBe('new-worker')
  await savePreference(engine, 'old', 'model', 'new-choice')
  expect(await copyPreferences(engine, 'old', 'branch')).toEqual(old)
  expect((await loadPreferences(engine, 'old')).model).toBe('new-choice')
})

test('a failed defaults update reports the saved chat and preserves prior new-chat defaults', async () => {
  const store = storage()
  const $ = store.engine
  await savePreference($, 'one', 'model', 'before')
  store.fail('preference-defaults-v1')
  let message = ''
  try { await savePreferences($, 'one', { model: 'after', mode: 'full' }) }
  catch (error) { message = error instanceof Error ? error.message : String(error) }
  expect(message).toContain('Saved this chat')
  expect(message).toContain('could not update defaults')
  expect((await loadPreferences($, 'one')).model).toBe('after')
  expect(await loadPreferences($, 'new')).toEqual({ ...DEFAULT_PREFERENCES, model: 'before' })
  store.fail('')
  await savePreference($, 'one', 'mode', 'full')
  expect(await loadPreferences($, 'next')).toEqual({ ...DEFAULT_PREFERENCES, mode: 'full', model: 'after' })
})

test('malformed or unreadable defaults cannot be overwritten by explicit saves', async () => {
  const store = storage()
  const $ = store.engine
  const own = { ...DEFAULT_PREFERENCES, model: 'own-chat' }
  await loadPreferences($, 'one', own)
  for (const damaged of [null, { version: 3, value: own }, { version: 1, value: { ...own, mode: 'router' } }]) {
    store.values.set('preference-defaults-v1', damaged)
    expect(await rejected(savePreference($, 'one', 'model', 'replacement'))).toBe(true)
    expect(await rejected(loadPreferences($, 'new'))).toBe(true)
    expect(store.values.get('preference-defaults-v1')).toEqual(damaged)
    expect(await loadPreferences($, 'one')).toEqual(own)
  }
  store.unreadable('preference-defaults-v1')
  expect(await rejected(savePreference($, 'one', 'enabled', true))).toBe(true)
  expect(await rejected(loadPreferences($, 'unreadable'))).toBe(true)
  expect(await loadPreferences($, 'explicit-copy', own)).toEqual(own)
  expect(store.writes).toEqual(['preferences:one', 'preferences:explicit-copy'])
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
  await savePreference($, 'one', 'model', 'native-choice')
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

test('older defaults stay readable when conversion fails and retry on the next chat', async () => {
  const store = storage()
  const $ = store.engine
  const deepseek = 'deepseek-v4.1-flash:cloud'
  const earlier = { version: 2, value: { enabled: true, mode: 'subagent', model: deepseek, subagentEffort: 'low' } }
  store.values.set('preference-defaults-v1', earlier)
  store.fail('preference-defaults-v1')
  expect(await loadPreferences($, 'first')).toEqual(earlier.value)
  expect(store.values.get('preference-defaults-v1')).toEqual(earlier)
  store.fail('')
  expect(await loadPreferences($, 'fresh')).toEqual(earlier.value)
  expect(store.values.get('preference-defaults-v1')).toEqual({ version: 1, value: { enabled: true, mode: 'subagent', full: deepseek, subagent: deepseek, subagentEffort: 'low' } })
  store.values.set('preference-defaults-v1', { version: 2, value: { enabled: false, mode: 'full', model: null } })
  expect(await loadPreferences($, 'follows-mode')).toEqual({ enabled: false, mode: 'full', model: 'kimi-k3.1-pro:cloud' })
  expect(store.values.get('preference-defaults-v1')).toEqual({ version: 1, value: { enabled: false, mode: 'full', full: '', subagent: '' } })
})
