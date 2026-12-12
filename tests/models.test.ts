import { expect, test } from 'claude-code/testing'
import type { ClassicHookInputs, EngineInterface, Settings } from 'claude-code'
import { isOllamaModel, modelSwitched, refreshModelCatalog } from '../hooks/models'
import { DEFAULT_PREFERENCES, loadPreferences, savePreference } from '../hooks/settings'
import type { OllamaModel, Preferences } from '../types'

const models: OllamaModel[] = [{ name: 'local-model', isCloud: false, isDecision: false, contextLength: 8192, efforts: [] }]
const rows = [{ model: 'local-model', label: 'Ollama · Local Model', description: 'Local Ollama' }]
function config(catalog = rows): Settings {
  return { pluginConfigs: { 'ollama': { options: { modelCatalog: JSON.stringify(catalog) } } } }
}
function fixture(preferences: Preferences = { ...DEFAULT_PREFERENCES, model: 'local-model' }) {
  let id = 'model-chat'
  let current = 'claude-opus-4-8'
  let user = config()
  let state = { shape: 'view-v2', value: { models, notice: '' } }
  const values = new Map<string, unknown>([['preferences:model-chat', { version: 1, value: preferences }]])
  const configs: unknown[] = []
  const store = {
    get: async (key: string) => values.get(key),
    set: async (key: string, value: unknown) => { values.set(key, value) },
  }
  const engine = {
    session: { id: async () => id, model: async () => current },
    env: { get: async () => undefined },
    store,
    state: { get: async () => ({ value: state, version: 0 }), set: async (_: unknown, value: typeof state) => { state = value; return { isSet: true, version: 1 } } },
    settings: { read: async (args?: { source?: string }) => !args?.source || args.source === 'user' ? user : {} },
    config: { list: async () => [{ key: 'ollama.modelCatalog' }], set: async (args: { key: string; value: string }) => { configs.push(args); user = config(JSON.parse(args.value)); return { value: args.value } } },
  } as unknown as EngineInterface
  return { engine, store, values, configs, notice: (value?: string) => value === undefined ? state.value.notice : state.value.notice = value, select: (model: string) => { current = model }, move: (next: string) => { id = next }, user: (settings: Settings) => { user = settings } }
}
async function apply(f: ReturnType<typeof fixture>, e: ClassicHookInputs['PostModelSwitch']) {
  f.select(e.to_model)
  return modelSwitched(f.engine, e)
}
function switched(from: string, to: string, source: ClassicHookInputs['PostModelSwitch']['source'] = 'picker') {
  return { session_id: 'model-chat', from_model: from, to_model: to, requested_model: to, source } as ClassicHookInputs['PostModelSwitch']
}

test('discovery updates only the internal catalog and skips identical writes', async () => {
  const f = fixture()
  f.user({})
  await refreshModelCatalog(f.engine, [...models, { ...models[0]!, name: 'decider', isDecision: true }])
  expect(f.configs).toEqual([{ key: 'ollama.modelCatalog', value: JSON.stringify(rows) }])
  await refreshModelCatalog(f.engine, models)
  expect(f.configs.length).toBe(1)
})

test('partial discovery retains model identity until a complete catalog replaces it', async () => {
  const f = fixture()
  const incoming = [{ ...models[0]!, name: 'new-model' }]
  await refreshModelCatalog(f.engine, incoming, false)
  expect(await isOllamaModel(f.engine, 'new-model')).toBe(true)
  expect(f.configs).toEqual([{ key: 'ollama.modelCatalog', value: JSON.stringify([...rows, { ...rows[0]!, model: 'new-model', label: 'Ollama · New Model' }]) }])
  await refreshModelCatalog(f.engine, incoming, true)
  expect(f.configs.at(-1)).toEqual({ key: 'ollama.modelCatalog', value: JSON.stringify([{ ...rows[0]!, model: 'new-model', label: 'Ollama · New Model' }]) })
})

test('native picker selection enables Full; Claude preserves active Subagents and publishes it', async () => {
  const f = fixture()
  expect(await apply(f, switched('claude-opus-4-8', 'local-model'))).toMatchObject({ enabled: true, mode: 'full', model: 'local-model' })
  expect(f.values.has('native-model-v1:last')).toBe(false)
  await savePreference(f.engine, 'model-chat', 'mode', 'subagent')
  expect(await apply(f, switched('local-model', 'claude-sonnet-4-6'))).toMatchObject({ enabled: true, mode: 'subagent' })
  expect(f.values.get('preference-defaults-v1')).toMatchObject({ value: { enabled: true, mode: 'subagent' } })
  await savePreference(f.engine, 'model-chat', 'mode', 'full')
  expect(await apply(f, switched('local-model', 'claude-sonnet-4-6'))).toMatchObject({ enabled: false, mode: 'full' })
})

test('the saved catalog identifies a bare local tag separately from its cloud variant', async () => {
  const f = fixture({ ...DEFAULT_PREFERENCES, mode: 'subagent' })
  f.values.set('model-catalog-v1', [{ ...rows[0], model: 'inkling-2-mini:latest' }])
  expect(await isOllamaModel(f.engine, 'inkling-2-mini')).toBe(true)
  expect(await isOllamaModel(f.engine, 'inkling-2-mini:cloud')).toBe(false)
})

test('automatic and resume switches leave preference defaults unchanged', async () => {
  const f = fixture({ ...DEFAULT_PREFERENCES, enabled: true, mode: 'subagent', model: 'local-model' })
  const before = await loadPreferences(f.engine, 'model-chat')
  expect(await apply(f, switched('claude-opus-4-8', 'local-model', 'auto'))).toBeUndefined()
  expect(await apply(f, switched('local-model', 'claude-sonnet-4-6', 'resume'))).toBeUndefined()
  expect(await apply(f, { ...switched('claude-opus-4-8', 'local-model'), agent_id: 'worker' })).toBeUndefined()
  expect(await loadPreferences(f.engine, 'model-chat')).toEqual(before)
  expect(f.values.has('preference-defaults-v1')).toBe(false)
})

test('a delayed model switch cannot publish into a newly resumed chat', async () => {
  const f = fixture()
  const originalModel = f.engine.session.model
  let release!: () => void
  let waiting!: () => void
  const reached = new Promise<void>(resolve => { waiting = resolve })
  const paused = new Promise<void>(resolve => { release = resolve })
  let first = true
  f.engine.session.model = async () => {
    if (first) { first = false; waiting(); await paused }
    return originalModel()
  }
  const changing = apply(f, switched('claude-opus-4-8', 'local-model'))
  await reached
  f.move('resumed-chat')
  const resumed = { ...DEFAULT_PREFERENCES, enabled: false, model: 'different-model' }
  await loadPreferences(f.engine, 'resumed-chat', resumed)
  release()
  expect(await changing).toBeUndefined()
  expect(await loadPreferences(f.engine, 'resumed-chat')).toEqual(resumed)
  expect(f.values.has('native-model-v1:resumed-chat')).toBe(false)
  expect(f.values.has('native-model-v1:last')).toBe(false)
  expect(f.values.has('preference-defaults-v1')).toBe(false)
})

test('a delayed main event cannot replace a newer native choice', async () => {
  const f = fixture()
  f.select('claude-sonnet-4-6')
  expect(await modelSwitched(f.engine, switched('claude-opus-4-8', 'local-model'))).toBeUndefined()
  expect((await loadPreferences(f.engine, 'model-chat')).enabled).toBe(DEFAULT_PREFERENCES.enabled)
  expect(f.values.has('preference-defaults-v1')).toBe(false)
})

test('a missing optional host config row retains durable identity across reloads', async () => {
  const f = fixture()
  f.user({})
  f.engine.config.list = async () => []
  const remote = { ...models[0]!, name: 'new-cloud:cloud', isCloud: true }
  await refreshModelCatalog(f.engine, [remote])
  expect(await isOllamaModel(f.engine, remote.name)).toBe(true)
  expect(f.values.get('model-catalog-v1')).toMatchObject([{ model: remote.name }])
  expect(f.configs).toEqual([])
  await refreshModelCatalog(f.engine, [{ ...remote, name: 'second:cloud' }], false)
  expect(await isOllamaModel(f.engine, remote.name)).toBe(true)
})

test('catalog registration failures remain visible and discovery cache identifies native picker rows', async () => {
  const f = fixture()
  f.user({})
  f.engine.config.set = async () => { throw new Error('Configuration is read-only') }
  let failure = ''
  try { await refreshModelCatalog(f.engine, [{ ...models[0]!, name: 'new-cloud:cloud' }]) }
  catch (error) { failure = String(error) }
  expect(failure).toContain('Configuration is read-only')
  f.values.set(`model-discovery-v1:${encodeURIComponent('http://127.0.0.1:11434')}`, [{ ...models[0]!, name: 'cached:cloud', isCloud: true }])
  expect(await isOllamaModel(f.engine, 'cached:cloud')).toBe(true)
})

test('catalog identity aggregates multiple marketplace install IDs', async () => {
  const f = fixture()
  f.user({ pluginConfigs: {
    'ollama@first': { options: { modelCatalog: '[]' } },
    'ollama@second': { options: { modelCatalog: JSON.stringify([{ ...rows[0]!, model: 'second-catalog:cloud' }]) } },
  } })
  expect(await isOllamaModel(f.engine, 'second-catalog:cloud')).toBe(true)
})

test('a missing host row is not ignored without equivalent durable identity', async () => {
  const f = fixture()
  f.user({})
  f.store.set = async () => undefined
  f.engine.config.list = async () => []
  let failure = ''
  try { await refreshModelCatalog(f.engine, [{ ...models[0]!, name: 'not-saved:cloud' }]) }
  catch (error) { failure = String(error) }
  expect(failure).toContain('Could not preserve Ollama model identity')
  expect(f.configs).toEqual([])
  expect(await isOllamaModel(f.engine, 'not-saved:cloud')).toBe(false)
})


test('recovered catalog clears only its obsolete missing-row warning', async () => {
  const f = fixture()
  f.user({})
  f.engine.config.list = async () => []
  const remote = { ...models[0]!, name: 'new-cloud:cloud', isCloud: true }
  f.notice('ollama: $.config.set: no /config row with key ollama.modelCatalog ($.config.list names them)')
  await refreshModelCatalog(f.engine, [remote])
  expect(f.notice()).toBe('')
  f.notice('Ollama request failed. Choose another model and try again.')
  await refreshModelCatalog(f.engine, [remote])
  expect(f.notice()).toBe('Ollama request failed. Choose another model and try again.')
  expect(f.configs).toEqual([])
})

test('unexpected config list errors remain visible', async () => {
  const f = fixture()
  f.user({})
  f.engine.config.list = async () => { throw new Error('Could not read configuration') }
  let failure = ''
  try { await refreshModelCatalog(f.engine, models) }
  catch (error) { failure = String(error) }
  expect(failure).toContain('Could not read configuration')
  expect(f.configs).toEqual([])
})


test('Desktop before first prompt preserves identity without calling its unbound config registry', async () => {
  const f = fixture()
  f.user({})
  f.engine.env.get = async key => key === 'CLAUDE_CODE_ENTRYPOINT' ? 'claude-desktop' : undefined
  let listed = 0
  const diagnostic = '$.config.list is not available in this mode: no session is bound in this process (the REPL has not mounted and no headless session is built); catch it and carry on'
  f.engine.config.list = async () => { listed++; throw new Error(diagnostic) }
  f.notice(`ollama: ${diagnostic}`)
  const remote = { ...models[0]!, name: 'desktop-cloud:cloud', isCloud: true }
  await refreshModelCatalog(f.engine, [remote])
  expect(listed).toBe(0)
  expect(f.configs).toEqual([])
  expect(f.notice()).toBe('')
  expect(await isOllamaModel(f.engine, remote.name)).toBe(true)
  f.notice('A different startup error')
  await refreshModelCatalog(f.engine, [remote])
  expect(f.notice()).toBe('A different startup error')
})
