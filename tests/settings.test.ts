import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { initial, readDefaults, readPreferences, route, savePreferences } from '../hooks/settings'

function storage() {
  const values = new Map<string, unknown>()
  const writes: string[] = []
  let failedKey = ''
  let unreadableKey = ''
  const store = {
    async get(key: string) {
      if (key === unreadableKey) throw new Error('Cannot read preferences')
      return structuredClone(values.get(key))
    },
    async set(key: string, value: unknown) {
      if (key === failedKey) throw new Error('Cannot save preferences')
      writes.push(key)
      values.set(key, structuredClone(value))
    },
  }
  return {
    engine: { store } as EngineInterface, store, values, writes,
    fail: (key: string) => { failedKey = key },
    unreadable: (key: string) => { unreadableKey = key },
  }
}

test('automatic models follow the mode until a specific model is chosen', async () => {
  const { engine, values } = storage()
  expect(route(initial).worker).toBe('inkling-2-small:cloud')
  expect(route(await savePreferences(engine, 'one', { mode: 'full' })).main).toBe('kimi-k3.1-pro:cloud')
  expect(route(await savePreferences(engine, 'one', { enabled: false })).main).toBe('')
  expect((await readDefaults(engine)).model).toBeNull()
  expect(values.has('preferences:one:model')).toBe(false)
})

test('choosing the suggested model pins it across mode changes and older sessions', async () => {
  const { engine: $, values } = storage()
  const kimi = 'kimi-k3.1-pro:cloud'
  await savePreferences($, 'one', { enabled: true, mode: 'full', fullEffort: 'max' })
  expect(values.get('preference-defaults-v1')).toEqual({ version: 1, value: { enabled: true, mode: 'full', full: '', subagent: '', fullEffort: 'max' } })
  await savePreferences($, 'one', { model: kimi })
  expect(values.get('preference-defaults-v1')).toEqual({ version: 1, value: { enabled: true, mode: 'full', full: kimi, subagent: kimi, fullEffort: 'max' } })
  const chosen = { enabled: true, mode: 'full', model: kimi, fullEffort: 'max' }
  expect(await readPreferences($, 'one')).toEqual(chosen)
  expect(await readDefaults($)).toEqual(chosen)
  expect((await savePreferences($, 'next', { mode: 'subagent' })).model).toBe(kimi)
})

test('switching modes keeps the current model from older per-mode settings without writing on read', async () => {
  const { engine, values, writes } = storage()
  const legacy = { enabled: false, mode: 'full', full: 'old-main', subagent: 'old-worker', fullEffort: 'high', subagentEffort: 'low' }
  values.set('preferences:old', { version: 1, value: legacy })
  values.set('preferences:old:mode', { version: 1, value: 'subagent' })
  values.set('preferences:old:subagent', { version: 1, value: 'edited-worker' })
  values.set('preference-defaults-v1', { version: 1, value: legacy })
  expect(await readPreferences(engine, 'old')).toEqual({ enabled: false, mode: 'subagent', model: 'edited-worker', fullEffort: 'high', subagentEffort: 'low' })
  expect(await readDefaults(engine)).toMatchObject({ enabled: false, model: 'old-main' })
  expect(writes).toEqual([])
  expect((await savePreferences(engine, 'old', { mode: 'full' })).model).toBe('edited-worker')
  expect((await readPreferences(engine, 'old'))?.model).toBe('edited-worker')
  expect((await readDefaults(engine)).model).toBe('edited-worker')
  expect(values.get('preferences:old')).toEqual({ version: 1, value: legacy })
  await savePreferences(engine, 'old', { model: 'shared-choice' })
  await savePreferences(engine, 'old', { mode: 'subagent' })
  expect((await readPreferences(engine, 'old'))?.model).toBe('shared-choice')
  expect((await readDefaults(engine)).model).toBe('shared-choice')
})

test('an older chat keeps its only saved model or follows its mode when both were empty', async () => {
  const { engine, values } = storage()
  values.set('preferences:partial', { version: 1, value: { enabled: true, mode: 'full', full: ' ', subagent: 'only-choice' } })
  values.set('preferences:partial:full', { version: 1, value: '' })
  values.set('preferences:empty', { version: 1, value: { enabled: true, mode: 'full' } })
  expect((await readPreferences(engine, 'partial'))?.model).toBe('only-choice')
  expect(await readPreferences(engine, 'empty')).toMatchObject({ mode: 'full', model: null })
  expect(route(await savePreferences(engine, 'empty', { mode: 'subagent' })).model).toBe('inkling-2-small:cloud')
})

test('concurrent edits preserve independent fields and publish only the last chat’s defaults', async () => {
  const { engine: $ } = storage()
  await savePreferences($, 'two', { model: 'second' })
  await Promise.all([
    savePreferences($, 'one', { model: 'first', fullEffort: 'low' }),
    savePreferences($, 'one', { mode: 'full' }),
    savePreferences($, 'one', { model: 'last', subagentEffort: 'high' }),
    savePreferences($, 'two', { mode: 'subagent' }),
  ])
  expect(await readPreferences($, 'one')).toEqual({ ...initial, model: 'last', mode: 'full', fullEffort: 'low', subagentEffort: 'high' })
  expect(await readDefaults($)).toEqual({ ...initial, model: 'second' })
  await savePreferences($, 'one', { subagentEffort: undefined })
  expect(await readPreferences($, 'one')).toEqual({ ...initial, model: 'last', mode: 'full', fullEffort: 'low' })
})

test('damaged, unknown-version, and unreadable records are never replaced', async () => {
  const store = storage()
  const $ = store.engine
  const damaged = [
    null,
    { version: 3, value: initial },
    { version: 2, value: { enabled: true, mode: 'subagent' } },
    { version: 2, value: { ...initial, model: 1 } },
    { version: 1, value: { ...initial, mode: 'router' } },
    { version: 1, value: { ...initial, credentials: 'must not be accepted' } },
  ]
  for (const value of damaged) {
    store.values.set('preferences:broken', value)
    await expect(readPreferences($, 'broken')).rejects.toThrow()
    await expect(savePreferences($, 'broken', { enabled: true })).rejects.toThrow()
    expect(store.values.get('preferences:broken')).toEqual(value)
  }
  store.unreadable('preferences:unreadable')
  await expect(readPreferences($, 'unreadable')).rejects.toThrow()
  await expect(savePreferences($, 'unreadable', { enabled: true })).rejects.toThrow()
  for (const field of ['full', 'model']) {
    store.values.set(`preferences:orphan-${field}:${field}`, { version: 1, value: 'orphaned' })
    await expect(readPreferences($, `orphan-${field}`)).rejects.toThrow()
  }
  store.values.set('preferences:edited', { version: 2, value: initial })
  store.values.set('preferences:edited:fullEffort', { version: 1, value: 'unrecognized' })
  await expect(savePreferences($, 'edited', { enabled: false })).rejects.toThrow()
  expect(store.writes).toEqual([])
})

test('a failed defaults update reports the saved chat and preserves prior new-chat defaults', async () => {
  const store = storage()
  const $ = store.engine
  await savePreferences($, 'one', { model: 'before' })
  store.fail('preference-defaults-v1')
  await expect(savePreferences($, 'one', { model: 'after', mode: 'full' })).rejects.toThrow(/Saved this chat.*could not update defaults/)
  expect((await readPreferences($, 'one'))?.model).toBe('after')
  expect(await readDefaults($)).toEqual({ ...initial, model: 'before' })
  store.fail('')
  await savePreferences($, 'one', { mode: 'full' })
  expect(await readDefaults($)).toEqual({ ...initial, mode: 'full', model: 'after' })
})

test('malformed or unreadable defaults cannot be overwritten by explicit saves', async () => {
  const store = storage()
  const $ = store.engine
  const own = { ...initial, model: 'own-chat' }
  store.values.set('preferences:one', { version: 2, value: own })
  for (const damaged of [null, { version: 3, value: own }, { version: 1, value: { ...own, mode: 'router' } }]) {
    store.values.set('preference-defaults-v1', damaged)
    await expect(savePreferences($, 'one', { model: 'replacement' })).rejects.toThrow()
    await expect(readDefaults($)).rejects.toThrow()
    expect(store.values.get('preference-defaults-v1')).toEqual(damaged)
    expect(await readPreferences($, 'one')).toEqual(own)
  }
  store.unreadable('preference-defaults-v1')
  await expect(savePreferences($, 'one', { enabled: true })).rejects.toThrow()
  await expect(readDefaults($)).rejects.toThrow()
  expect(store.writes).toEqual([])
})

test('invalid patches are rejected before writing any valid field', async () => {
  const store = storage()
  const $ = store.engine
  for (const patch of [{}, { enabled: true, model: '  ' }, { enabled: true, mode: 'router' }, { enabled: true, credentials: 'invalid' }]) {
    await expect(savePreferences($, 'one', patch as never)).rejects.toThrow('Invalid chat preference changes')
  }
  expect(store.writes).toEqual([])
  expect(await readPreferences($, 'one')).toBeUndefined()
})

test('a partial patch failure preserves successful fields without publishing partial defaults', async () => {
  const store = storage()
  const $ = store.engine
  await savePreferences($, 'one', { model: 'native-choice' })
  store.fail('preferences:one:mode')
  await expect(savePreferences($, 'one', { enabled: false, mode: 'full', model: 'worker' }))
    .rejects.toThrow(/Some chat changes were saved.*Defaults are unchanged/)
  expect(await readPreferences($, 'one')).toEqual({ ...initial, model: 'native-choice', enabled: false })
  expect(await readDefaults($)).toEqual({ ...initial, model: 'native-choice' })
  store.fail('')
  expect((await savePreferences($, 'one', { enabled: true, mode: 'full', model: 'worker' })).model).toBe('worker')
  expect(await readDefaults($)).toEqual({ enabled: true, mode: 'full', model: 'worker' })
})

test('patch publication rereads unrelated durable edits instead of overwriting them', async () => {
  const { engine: $, store, values } = storage()
  const persist = store.set
  store.set = async (key, value) => {
    await persist(key, value)
    if (key === 'preferences:one:mode') {
      values.set('preferences:one:model', { version: 1, value: 'other-process-choice' })
    }
  }
  const expected = { ...initial, mode: 'subagent' as const, subagentEffort: 'high' as const, model: 'other-process-choice' }
  expect(await savePreferences($, 'one', { mode: 'subagent', subagentEffort: 'high' })).toEqual(expected)
  expect(await readDefaults($)).toEqual(expected)
})
