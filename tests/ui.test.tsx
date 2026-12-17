import { expect, mock, test } from 'claude-code/testing'
import type { Hook, On } from 'claude-code'
import type { ViewState } from '../types'

const initial: ViewState = {
  preferences: { enabled: true, mode: 'full', model: 'first', fullEffort: 'high', subagentEffort: 'on' },
  models: [
    { name: 'first', isCloud: false, contextLength: 8192, efforts: ['low', 'high', 'xhigh'], defaultEffort: 'low' },
    { name: 'second', isCloud: false, contextLength: 8192, efforts: ['off', 'on'], defaultEffort: 'off' },
  ],
  endpoint: 'http://localhost:11434', settingsOpen: false, notice: '',
}
const props = { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 120, scroll: { offset: 0, bodyRows: 20 }, view: {} }

function setup(on: On, initialState = initial, entrypoint?: string) {
  let state = structuredClone(initialState)
  let sessionId = 'ui-test'
  let connectionRead: (() => Promise<unknown>) | undefined
  let failedStoreKey = ''
  const values = new Map<string, unknown>([['preferences:ui-test', { version: 1, value: state.preferences }], ['connection-v1', state.endpoint]])
  const writes: string[] = []
  const reads: string[] = []
  const clock = mock.clock(on)
  let fetch: Hook<'http.fetch'> = () => { throw new Error('Offline fixture') }
  on('http.fetch', ($, e, next) => fetch($, e, next))
  on('session.id', () => ({ value: sessionId }))
  on('session.surfaces', () => ({ value: entrypoint === 'claude-desktop' ? ['desktop'] : ['terminal'] }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  const env: Record<string, string | undefined> = { CLAUDE_CODE_ENTRYPOINT: entrypoint }
  on('env.get', (_, e) => ({ value: env[e.name] }))
  on('state.get', async (_, e, next) => {
    const result = await next(e)
    return e.key === 'view' ? { value: { value: { shape: 'view-v2', value: state }, version: result.value?.version ?? 0 } } : result
  })
  on('state.set', async (_, e, next) => {
    const result = await next(e)
    if (e.key === 'view' && result.value?.isSet) state = structuredClone(e.value.value)
    return result
  })
  on('store.get', async (_, e) => {
    reads.push(e.key)
    return { value: e.key === 'connection-v1' && connectionRead ? await connectionRead() : values.get(e.key) }
  })
  on('store.delete', (_, e) => { values.delete(e.key); return { value: undefined } })
  on('store.set', (_, e) => {
    if (e.key === failedStoreKey) throw new Error('Cannot save defaults')
    writes.push(e.key)
    values.set(e.key, e.value)
    return { value: undefined }
  })
  return {
    writes, reads, values, clock, env,
    http: (handler: Hook<'http.fetch'>) => { fetch = handler },
    session: (id: string) => { sessionId = id },
    connection: (read: () => Promise<unknown>) => { connectionRead = read },
    state: () => state,
    resetState: () => { state = { ...state, models: [], endpoint: '' } },
    failStore: (key: string) => { failedStoreKey = key },
  }
}

test('startup drops request and discovery caches without reading them or changing preferences', async ($, on) => {
  const f = setup(on, { ...initial, notice: 'Ollama ergo:cloud · response · HTTP 400', preferences: { ...initial.preferences, enabled: false } })
  const before = [...f.values]
  const legacy = 'request-template-v1:["ui-test","main"]'
  f.values.set(legacy, { version: 1, system: 'private', tools: [] })
  f.values.set('request-template-index-v1', [{ key: 'ui-test', slot: 0 }])
  for (const version of ['v1', 'at-v1', 'v2']) f.values.set(`model-discovery-${version}:old`, ['stale'])
  on('store.keys', () => ({ value: [...f.values.keys()] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/project', surface: 'terminal', isInteractive: true })
  expect(f.state().notice).toBe('')
  expect(f.reads).not.toContain(legacy)
  expect(f.reads.some(key => key.startsWith('model-discovery-'))).toBe(false)
  expect([...f.values]).toEqual(before)
})

test('a new chat keeps its defaults in memory until a user edits its settings', async ($, on) => {
  const f = setup(on)
  f.session('untouched')
  const defaults = { enabled: false, mode: 'full', model: 'first' }
  f.values.set('preference-defaults-v1', { version: 2, value: defaults })
  on('store.keys', () => ({ value: [...f.values.keys()] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.step', async function* (_, e) {
    yield { kind: 'text', index: 0, text: 'done' }
    return { turnId: e.turnId, index: e.index, answer: 'done', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: '/project', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'terminal', component: 'AbovePrompt', requestId: 'untouched', props })
  await ui.press({ key: 'settings' })
  f.values.set('preference-defaults-v1', { version: 2, value: { ...defaults, enabled: true, model: 'second' } })
  f.reads.length = 0
  await $.prompt.submit({ text: 'hello', wait: false, origin: { kind: 'composer' } })
  for await (const _ of $.turn.step({ turnId: 'untouched', index: 0, model: 'claude-native', messageCount: 1 })) { /* drain */ }
  await $.turn.complete({ turnId: 'untouched', answer: 'done', durationMs: 1, isAborted: false, reason: 'answer' })
  await ui.redraw(props)
  expect(f.reads.length).toBeLessThanOrEqual(4)
  expect(f.reads.some(key => key.startsWith('preferences:untouched:'))).toBe(false)
  expect(f.state().preferences).toEqual(defaults)
  expect(f.writes).toEqual([])
  await $.command.run({ command: 'ollama', args: 'subagent', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect(f.state().preferences).toEqual({ ...defaults, enabled: true, mode: 'subagent' })
  expect(f.values.get('preferences:untouched')).toEqual({ version: 2, value: defaults })
  await ui.unmount()
})

test('a reload keeps the unedited chat Off when another chat changed the defaults to Full', async ($, on) => {
  const seed = { enabled: false, mode: 'subagent' as const, model: null }
  const f = setup(on, { ...initial, owner: 'ui-test', preferences: seed })
  f.values.delete('preferences:ui-test')
  f.values.set('preference-defaults-v1', { version: 2, value: initial.preferences })
  on('classic.SessionStart', () => ({}))
  await $.classic.SessionStart({ source: 'startup', session_id: 'ui-test' })
  expect(f.state().preferences).toMatchObject({ enabled: false, mode: 'subagent' })
  expect(f.writes).toEqual([])
  await $.command.run({ command: 'ollama', args: 'full', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'reload', props })
  await ui.press({ key: 'settings' })
  expect((await ui.find({ key: 'model' }))?.props.value).toBe('kimi-k3.1-pro:cloud')
  await ui.unmount()
})

test('Ollama commands leave the native model selection alone', async ($, on) => {
  const f = setup(on)
  f.http(() => ({ value: { status: 200, ok: true, headers: {}, text: '{"capabilities":["tools"]}' } }))
  const commands: string[] = []
  on('command.run', { command: 'model' }, (_, e) => { commands.push(e.args); return { text: 'Native' } })
  on('classic.PostModelSwitch', () => ({}))
  const run = (command: string, args: string) => $.command.run({
    command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 },
  })
  for (const args of ['off extra', 'full extra', 'subagent extra', 'never', 'status']) {
    const result = await run('ollama', args)
    expect(result.exitCode).toBe(1)
    expect(result.text).toContain('Use /ollama')
  }
  expect(f.writes).toEqual([])
  await run('ollama', 'off')
  await run('ollama', 'model second')
  expect(f.state().preferences).toMatchObject({ enabled: false, model: 'second' })
  expect((await run('ollama', 'subagent')).text).toContain('Subagents · second')
  await run('ollama', 'full')
  expect(commands).toEqual([])
  expect((await run('model', 'claude-sonnet')).text).toBe('Native')
  await $.classic.PostModelSwitch({ session_id: 'ui-test', from_model: 'claude-opus', to_model: 'claude-sonnet',
    requested_model: 'claude-sonnet', source: 'picker' } as Parameters<typeof $.classic.PostModelSwitch>[0])
  expect(f.state().preferences).toMatchObject({ enabled: true, mode: 'full', model: 'second' })
})

test('selecting a local tag checks it once, rejects incompatible models and keeps effort choices across picker refreshes', async ($, on) => {
  const endpoint = 'http://check-selection:11434'
  const f = setup(on, { ...initial, endpoint, models: [] })
  const checked: string[] = []
  let listed = true
  let removed = false
  f.http((_, e) => {
    let response: unknown = { models: [] }
    if (listed && e.url === endpoint + '/api/tags') response = { models: [{ name: 'first' }, { name: 'second' }, { name: 'incompatible' }] }
    if (e.url === endpoint + '/api/show') {
      const { model } = JSON.parse(String(e.init?.body))
      checked.push(model)
      if (removed) return { value: { status: 404, ok: false, headers: {}, text: '{}' } }
      response = model === 'incompatible' ? { capabilities: ['tools', 'decision'] }
        : { capabilities: ['tools'], thinking: { values: ['low', 'high'] } }
    }
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(response) } }
  })
  on('classic.SessionStart', () => ({}))
  await $.classic.SessionStart({ source: 'startup', session_id: 'ui-test' })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'check-selection', props })
  await ui.press({ key: 'settings' })
  await f.clock.settle()
  expect(checked).toEqual(['first'])
  await ui.select({ key: 'model', value: 'incompatible' })
  expect(f.state().notice).toContain('supports tools')
  expect(f.state().preferences.model).toBe('first')
  expect(f.values.has('preferences:ui-test:model')).toBe(false)
  expect(f.values.has('preference-defaults-v1')).toBe(false)
  expect((await ui.find({ key: 'effort' }))?.props.value).toBe('high')
  expect((await ui.find({ key: 'model' }))?.props.value).toBe('first')
  await ui.select({ key: 'model', value: 'second' })
  await f.clock.settle()
  expect(f.state().preferences.model).toBe('second')
  expect(f.state().notice).toBe('')
  expect((await ui.find({ key: 'effort' }))?.props.value).toBe('high')
  listed = false
  await ui.press({ key: 'settings' })
  await ui.press({ key: 'settings' })
  await f.clock.settle()
  expect(f.state().models.map(row => row.name)).toEqual(['second'])
  expect((await ui.find({ key: 'effort' }))?.props.value).toBe('high')
  expect(checked).toEqual(['first', 'incompatible', 'second'])
  removed = true
  await ui.press({ key: 'advanced' })
  await f.clock.settle()
  expect(f.state().models).toEqual([])
  expect(f.state().preferences.model).toBe('second')
  await ui.unmount()
})

test('a missing model changes neither this chat nor the default through the command or picker', async ($, on) => {
  const f = setup(on, { ...initial, endpoint: 'http://missing:11434' })
  const defaults = { version: 2, value: initial.preferences }
  f.values.set('preference-defaults-v1', defaults)
  f.http((_, e) => ({ value: e.url.endsWith('/api/show')
    ? { status: 404, ok: false, headers: {}, text: '{"error":"missing"}' }
    : { status: 200, ok: true, headers: {}, text: '{"models":[{"name":"gone","capabilities":["tools"]}]}' } }))
  const result = await $.command.run({ command: 'ollama', args: 'model gone' } as Parameters<typeof $.command.run>[0])
  expect(result.exitCode).toBe(1)
  expect(result.text).toContain('could not find')
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'terminal', component: 'AbovePrompt', requestId: 'missing', props })
  await ui.press({ key: 'settings' })
  await ui.press({ key: 'model' })
  await f.clock.settle()
  await ui.press({ key: 'model-option-gone' })
  expect(f.state().notice).toContain('could not find')
  expect(f.state().preferences.model).toBe('first')
  expect(f.values.get('preference-defaults-v1')).toEqual(defaults)
  expect(f.writes).toEqual([])
  await ui.unmount()
})

test('a slow model check cannot replace a newer selection or its defaults', async ($, on) => {
  const f = setup(on, { ...initial, endpoint: 'http://selection-order:11434' })
  let release!: () => void
  let notify!: () => void
  const waiting = new Promise<void>(resolve => { notify = resolve })
  const pending = new Promise<void>(resolve => { release = resolve })
  f.http(async (_, e) => {
    if (e.url.endsWith('/api/show') && JSON.parse(String(e.init?.body)).model === 'slow') {
      notify()
      await pending
    }
    return { value: { status: 200, ok: true, headers: {}, text: '{"capabilities":["tools"],"models":[]}' } }
  })
  const choose = (name: string) => $.command.run({ command: 'ollama', args: `model ${name}` } as Parameters<typeof $.command.run>[0])
  const older = choose('slow')
  await waiting
  await choose('newer')
  release()
  await older
  await f.clock.settle()
  expect(f.state().preferences.model).toBe('newer')
  expect(f.values.get('preferences:ui-test:model')).toEqual({ version: 1, value: 'newer' })
  expect(f.values.get('preference-defaults-v1')).toMatchObject({ value: { full: 'newer', subagent: 'newer' } })
})

test('Off makes no startup or native picker requests and still discovers models on demand', async ($, on) => {
  const endpoint = 'http://off-startup:11434'
  const f = setup(on, { ...initial, endpoint, models: [], preferences: { ...initial.preferences, enabled: false } })
  const requests: string[] = []
  f.http((_, e) => {
    requests.push(e.url)
    const text = JSON.stringify({ models: [{ name: 'found', capabilities: ['tools'] }], capabilities: ['tools'] })
    return { value: { status: 200, ok: true, headers: {}, text } }
  })
  on('classic.SessionStart', () => ({}))
  on('command.run', { command: 'model' }, () => ({ text: '' }))
  await $.classic.SessionStart({ source: 'startup', session_id: 'ui-test' })
  const args = { origin: { kind: 'composer' }, args: '' } as Parameters<typeof $.command.run>[0]
  await $.command.run({ ...args, command: 'model' })
  await f.clock.settle()
  expect(requests).toEqual([])
  await $.command.run({ ...args, command: 'ollama', args: 'model first' })
  expect(requests).toContain(`${endpoint}/api/show`)
  expect(requests).not.toContain(`${endpoint}/api/tags`)
  await $.command.run({ ...args, command: 'ollama', args: 'model' })
  await f.clock.settle()
  expect(requests).toContain(`${endpoint}/api/tags`)
  expect(f.state().models.map(model => model.name)).toContain('found')
  expect(f.state().preferences.enabled).toBe(false)
})

test('startup ignores old discovery data and checks only the selected local model and allocation', async ($, on) => {
  const endpoint = 'http://reused-discovery:11434'
  const f = setup(on, { ...initial, endpoint })
  const requests: string[] = []
  f.http((_, e) => { requests.push(e.url); return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ models: [], capabilities: ['tools'] }) } } })
  await f.clock.advance(600000)
  f.values.set(`model-discovery-v2:${encodeURIComponent(endpoint)}`, {
    at: f.clock.now() - 60000, models: initial.models.slice(0, 2), complete: true,
  })
  f.session('reused-discovery-session')
  f.values.set('preferences:reused-discovery-session', { version: 1, value: initial.preferences })
  on('classic.SessionStart', () => ({}))
  await $.classic.SessionStart({ source: 'startup', session_id: 'reused-discovery-session' })
  await f.clock.settle()
  expect(requests.sort()).toEqual([`${endpoint}/api/ps`, `${endpoint}/api/show`])
  expect(f.reads.filter(key => key === 'preferences:reused-discovery-session')).toHaveLength(1)
  expect(f.reads.filter(key => key === 'connection-v1')).toHaveLength(1)
  expect(f.state().models.map(model => model.name)).toEqual(['first'])
  expect(f.reads.some(key => key.startsWith('model-discovery-'))).toBe(false)
})

test('Subagents waits for settings or a worker before looking up the model', async ($, on) => {
  const endpoint = 'http://idle-subagents:11434'
  const model = 'worker:cloud'
  const f = setup(on, { ...initial, endpoint, models: [], preferences: { ...initial.preferences, mode: 'subagent', model } }, 'claude-desktop')
  const requests: string[] = []
  f.http((_, e) => {
    requests.push(e.url)
    return { value: { status: 200, ok: true, headers: {}, text: '{"models":[],"capabilities":["tools"],"thinking":{"values":[true,false]}}' } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('session.model', () => ({ value: 'claude-sonnet' }))
  await $.session.start({ cwd: '/project', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'hello', wait: false, origin: { kind: 'composer' } })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'idle', props })
  expect(requests).toEqual([])
  await ui.press({ key: 'settings' })
  await f.clock.settle()
  expect((await ui.find({ key: 'effort' }))?.props.value).toBe('on')
  await ui.press({ key: 'settings' })
  await ui.press({ key: 'settings' })
  await f.clock.settle()
  expect(requests.filter(url => url.endsWith('/api/show'))).toEqual([`${endpoint}/api/show`])
  expect(requests.filter(url => url === `${endpoint}/api/tags`)).toHaveLength(2)
  await ui.unmount()
})

test('nested session starts check a cloud model once and effort changes need no lookup', async ($, on) => {
  const endpoint = 'http://cloud-startup:11434'
  const model = 'example:cloud'
  const f = setup(on, { ...initial, endpoint, models: [], preferences: { ...initial.preferences, model } }, 'claude-desktop')
  const requests: string[] = []
  f.http((_, e) => {
    requests.push(e.url)
    const text = JSON.stringify({ models: [], capabilities: ['tools'], thinking: { values: ['low', 'high'] } })
    return { value: { status: 200, ok: true, headers: {}, text } }
  })
  on('classic.SessionStart', () => ({}))
  on('session.start', async (_, e) => {
    await $.classic.SessionStart({ source: 'startup', session_id: 'ui-test' })
    return { cwd: e.cwd }
  })
  await $.session.start({ cwd: '/project', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'cloud', props })
  await f.clock.settle()
  expect(requests).toEqual([`${endpoint}/api/show`])
  await ui.press({ key: 'settings' })
  await f.clock.settle()
  expect(f.state().models.map(value => value.name)).toEqual([model])
  await ui.select({ key: 'effort', value: 'low' })
  await f.clock.settle()
  expect(f.state().preferences.fullEffort).toBe('low')
  expect(requests.sort()).toEqual([`${endpoint}/api/show`, `${endpoint}/api/tags`, 'https://ollama.com/api/tags'])
  await ui.unmount()
})

test('Desktop /ollama model shows the native select alongside effort and Advanced', async ($, on) => {
  const f = setup(on, { ...initial, modelWindow: { model: 'first', endpoint: initial.endpoint } }, 'claude-desktop')
  f.http(() => ({ value: { status: 200, ok: true, headers: {}, text: '{"models":[],"capabilities":["tools"]}' } }))
  await $.command.run({ command: 'ollama', args: 'model' } as Parameters<typeof $.command.run>[0])
  await f.clock.settle()
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'model-settings', props })
  expect((await ui.find({ key: 'model' }))?.type).toBe('Select')
  expect(await ui.find({ key: 'model-search' })).toBeUndefined()
  expect(await ui.find({ key: 'effort' })).toBeDefined()
  expect((await ui.find({ key: 'advanced' }))?.props.label).toContain('Advanced')
  expect((await ui.find({ type: 'Svg' }))?.props.alt).toBe('Expand advanced settings')
  await ui.press({ key: 'advanced' })
  expect((await ui.find({ type: 'Svg' }))?.props.alt).toBe('Collapse advanced settings')
  expect(await ui.find({ key: 'endpoint' })).toBeDefined()
  await ui.press({ key: 'advanced' })
  expect(await ui.find({ key: 'endpoint' })).toBeUndefined()
  await ui.press({ key: 'settings' })
  expect((await ui.find({ key: 'settings' }))?.props.label).toContain('Open Ollama settings')
  expect(await ui.find({ key: 'model' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'First' })).toBeDefined()
  await ui.unmount()
})

test('the picker stays searchable while new models load and typing does not fetch again', async ($, on) => {
  const endpoint = 'http://picker-reopen:11434'
  const f = setup(on, { ...initial, endpoint, models: [], settingsOpen: true })
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  let loads = 0
  f.http(async (_, e) => {
    const models = []
    if (e.url === endpoint + '/api/tags') {
      if (++loads === 2) await waiting
      models.push({ name: loads === 1 ? 'model-old' : 'model-new' })
    }
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ models }) } }
  })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'terminal', component: 'AbovePrompt', requestId: 'reopen', props })
  await ui.press({ key: 'model' })
  await f.clock.settle()
  expect(await ui.find({ key: 'model-option-model-old' })).toBeDefined()
  await ui.press({ key: 'model' })
  await ui.press({ key: 'model' })
  await ui.input({ key: 'model-search', kind: 'change', text: 'model' })
  expect(await ui.find({ key: 'model-option-model-old' })).toBeDefined()
  release()
  await f.clock.settle()
  expect(loads).toBe(2)
  expect(f.state().openMenu?.query).toBe('model')
  expect(await ui.find({ key: 'model-option-model-old' })).toBeUndefined()
  expect(await ui.find({ key: 'model-option-model-new' })).toBeDefined()
  expect(f.writes).toEqual([])
  await ui.unmount()
})

test('offline startup keeps the selection and reopening the picker clears connection errors', async ($, on) => {
  const endpoint = 'http://warm-offline:11434'
  const f = setup(on, { ...initial, endpoint }, 'claude-desktop')
  f.http(() => ({ deny: 'Connection refused' }))
  on('classic.SessionStart', () => ({}))
  await $.classic.SessionStart({ source: 'startup', session_id: 'ui-test' })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'offline', props })
  await ui.press({ key: 'settings' })
  await ui.press({ key: 'advanced' })
  expect(f.state().models).toEqual([])
  expect(f.state().preferences.model).toBe('first')
  expect(f.state().connectionIssue).toContain('warm-offline')
  const warning = () => ui.find({ type: 'Text', text: /Can't reach Ollama at warm-offline/ })
  expect(await warning()).toBeDefined()
  await f.clock.settle()
  expect(f.state().connectionIssue).toContain('warm-offline')
  expect((await ui.find({ key: 'model' }))?.props).toMatchObject({
    value: 'first', options: [{ value: 'first', label: 'first (unavailable)' }],
  })
  expect(await warning()).toBeDefined()
  f.http(() => ({ value: { status: 200, ok: true, headers: {}, text: '{"models":[{"name":"second","capabilities":["tools"]}],"capabilities":["tools"]}' } }))
  await ui.press({ key: 'settings' })
  await ui.press({ key: 'settings' })
  await f.clock.settle()
  expect(f.state().models.map(model => model.name)).toContain('second')
  expect(f.writes).toEqual([])
  expect(f.state().connectionIssue).toBeUndefined()
  expect(await warning()).toBeUndefined()
  await ui.unmount()
})

test('the bar warns only after a routed answer without an Ollama request', async ($, on) => {
  const f = setup(on)
  f.http(() => ({ value: { status: 200, ok: true, headers: {}, text: '{"capabilities":["tools"]}' } }))
  // The host returns an answer without exposing the model request to the mod.
  on('turn.step', async function* (_, e) {
    yield { kind: 'text', index: 0, text: 'done' }
    return { turnId: e.turnId, index: e.index, answer: 'done', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'routing', props })
  const terminal = await $.ui.mount({ plugin: 'ollama', surface: 'terminal', component: 'AbovePrompt', requestId: 'routing-terminal', props })
  const warning = () => ui.find({ type: 'Text', text: /Claude answered instead of Ollama/ })
  const command = (args: string) => $.command.run({ command: 'ollama', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  const turn = async (turnId: string, agentId?: string) => {
    for await (const _ of $.turn.step({ turnId, agentId, index: 0, model: 'claude-native', messageCount: 1 })) { /* drain */ }
    expect(await warning()).toBeUndefined()
    await $.turn.complete({ turnId, agentId, answer: 'done', durationMs: 1, isAborted: false, reason: 'answer' })
    await f.clock.settle()
  }
  await turn('full')
  const message = await warning()
  expect(message?.props.color).toBe('warning')
  expect(message?.text).toContain('Ask an administrator to enable it in managed settings.')
  expect((await terminal.find({ type: 'Text', text: message?.text }))?.props.color).toBe('warning')
  expect(await ui.find({ type: 'Link' })).toBeUndefined()
  await command('off')
  await f.clock.settle()
  expect(await warning()).toBeUndefined()
  await turn('off')
  expect(f.state().routingWarning).toBeUndefined()
  await command('subagent')
  await turn('native')
  expect(await warning()).toBeUndefined()
  await turn('worker', 'agent')
  expect((await warning())?.text).toBe(message?.text)
  await terminal.unmount()
  await ui.unmount()
})

test('routing preserves prompt context and blocks image uploads only in text-only Full mode', async ($, on) => {
  const f = setup(on)
  f.http(() => ({ value: { status: 200, ok: true, headers: {}, text: '{"capabilities":["tools"]}' } }))
  const base = { id: 'base', text: 'Host instructions', scope: 'shared' as const }
  const prompt = { model: 'claude-native', promptModel: 'claude-native', surfaces: [], outputStyle: null, traits: [] }
  on('prompt.compose', () => ({ sections: [base] }))
  const received: (readonly string[] | undefined)[] = []
  on('prompt.submit', (_, e) => { received.push(e.context); return { text: e.text } })
  for (const mode of ['full', 'subagent', 'off'] as const) {
    f.values.set('preferences:ui-test', { version: 1, value: {
      enabled: mode !== 'off', mode: mode === 'off' ? 'full' : mode, model: 'private-model-name',
    } })
    await $.prompt.submit({ text: 'hello', wait: false, origin: { kind: 'composer' }, context: ['Other context'] })
    expect(received.at(-1)).toEqual(['Other context'])
    const upload = await $.prompt.submit({ text: 'image', attachments: [{ type: 'image' }], wait: false, origin: { kind: 'composer' } })
    expect(upload.drop).toBe(mode === 'full' ? 'Choose a model with vision support to send an image.' : undefined)
    expect((await $.prompt.compose({ ...prompt, tools: ['Read'] })).sections).toEqual([base])
    expect((await $.prompt.compose({ ...prompt, tools: ['Agent'] })).sections).toEqual([base])
  }
})

test('the bar follows changes from another process on the next prompt', async ($, on) => {
  const f = setup(on, { ...initial, preferences: { ...initial.preferences, enabled: false } }, 'claude-desktop')
  const defaults = f.values.get('preferences:ui-test')
  f.values.delete('preferences:ui-test')
  f.values.set('preference-defaults-v1', defaults)
  f.http(() => ({ value: { status: 200, ok: true, headers: {}, text: '{"models":[],"capabilities":["tools"]}' } }))
  on('settings.read', () => ({ value: {} }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'shared', props })
  const mode = async () => (await ui.find({ key: 'compact-mode' }))?.props.value
  const prompt = () => $.prompt.submit({ text: 'Hello', wait: false, origin: { kind: 'composer' } })
  expect(await mode()).toBe('never')
  await f.clock.settle()
  const reads = f.reads.length
  await ui.redraw(props)
  expect(f.reads).toHaveLength(reads)
  f.values.set('preferences:ui-test', defaults)
  f.values.set('preferences:ui-test:enabled', { version: 1, value: true })
  await prompt()
  await ui.redraw(props)
  expect(await mode()).toBe('full')
  f.values.set('preferences:ui-test:model', { version: 1, value: 'second' })
  await prompt()
  await ui.redraw(props)
  expect(await ui.find({ type: 'Text', text: 'Second' })).toBeDefined()
  f.values.set('preferences:ui-test:enabled', { version: 1, value: false })
  await prompt()
  await ui.redraw(props)
  expect(await mode()).toBe('never')
  await ui.unmount()
})

test('Advanced saves only a valid Ollama address on Enter', async ($, on) => {
  const { writes, values, http } = setup(on)
  http(() => ({ value: { status: 503, ok: false, headers: {}, text: '' } }))
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'terminal', component: 'AbovePrompt', requestId: 'connection', props })
  expect(await ui.find({ key: 'endpoint' })).toBeUndefined()
  await ui.press({ key: 'settings' })
  await ui.press({ key: 'advanced' })
  expect(await ui.find({ key: 'refresh' })).toBeUndefined()
  await ui.input({ key: 'endpoint', text: 'ftp://invalid', kind: 'change' })
  expect(writes).toEqual([])
  await ui.input({ key: 'endpoint', text: 'ftp://invalid' })
  expect(writes).toEqual([])
  expect(await ui.find({ type: 'Text', text: 'Use an HTTP or HTTPS Ollama address without credentials.' })).toBeDefined()
  expect(values.get('connection-v1')).toBe(initial.endpoint)
  await ui.input({ key: 'endpoint', text: 'http://host:11434' })
  expect(values.get('connection-v1')).toBe('http://host:11434')
  await ui.unmount()
})

test('saving an address replaces the old catalog and checks the selected model at the new address', async ($, on) => {
  const f = setup(on, { ...initial, settingsOpen: true })
  const endpoint = 'http://changed-host:11434'
  const requests: string[] = []
  f.http((_, e) => {
    requests.push(e.url)
    const models = e.url === endpoint + '/api/tags' ? [{ name: 'new-model' }] : []
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ models, capabilities: ['tools'] }) } }
  })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'save-address', props })
  await ui.press({ key: 'advanced' })
  expect(await ui.find({ key: 'refresh' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Connected' })).toBeUndefined()
  await ui.input({ key: 'endpoint', text: endpoint })
  expect(requests).toContain(endpoint + '/api/tags')
  expect(requests).toContain(endpoint + '/api/show')
  expect(f.state().models.map(row => row.name)).toEqual(['first', 'new-model'])
  expect(f.state().modelWindow?.endpoint).toBe(endpoint)
  expect(f.writes).toEqual(['connection-v1'])
  await ui.unmount()
})

test('standalone forks and Desktop side chats start Off and accept prompts even with Full defaults', async ($, on) => {
  const f = setup(on, initial, 'claude-desktop')
  f.values.set('preference-defaults-v1', { version: 2, value: initial.preferences })
  const requests: string[] = []
  f.http((_, e) => {
    requests.push(e.url)
    return { value: { status: 200, ok: true, headers: {}, text: '{"capabilities":["tools"]}' } }
  })
  on('classic.SessionStart', () => ({}))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  for (const id of ['orphan-fork', 'resume', 'side-chat']) {
    f.env.CLAUDE_CODE_SIDE_CHAT = id === 'side-chat' ? '1' : undefined
    f.session(id)
    await $.classic.SessionStart({ source: id === 'orphan-fork' ? 'fork' : 'resume', session_id: id })
    const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: id, props })
    expect((await ui.find({ key: 'compact-mode' }))?.props.value).toBe(id === 'resume' ? '' : 'never')
    await ui.unmount()
    const result = await $.prompt.submit({ text: 'hello', wait: false, origin: { kind: 'composer' } })
    if (id === 'resume') expect(result.drop).toContain('Choose a mode')
    else expect(result.text).toBe('hello')
  }
  expect(requests).toEqual([])
  expect(f.writes).toEqual([])
  await $.command.run({ command: 'ollama', args: 'full', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect(f.state().preferences).toMatchObject({ enabled: true, mode: 'full' })
})

test('a child starting inside /branch inherits the parent before any model lookup', async ($, on) => {
  const parent = { ...initial.preferences, enabled: false, model: 'parent' }
  const f = setup(on, { ...initial, preferences: parent })
  f.values.set('preference-defaults-v1', { version: 2, value: initial.preferences })
  const requests: string[] = []
  f.http((_, e) => { requests.push(e.url); return { deny: 'Unexpected lookup' } })
  on('classic.SessionStart', () => ({}))
  on('command.run', { command: 'branch' }, async () => {
    f.session('child')
    f.resetState()
    await $.classic.SessionStart({ source: 'fork', session_id: 'child' })
    expect(f.state().preferences).toEqual(parent)
    return { text: '' }
  })
  await $.command.run({ command: 'branch', args: '' } as Parameters<typeof $.command.run>[0])
  expect(f.state().preferences).toEqual(parent)
  expect(requests).toEqual([])
  expect(f.writes).toEqual([])
})

test('native new alias keeps the current chat’s model even when another chat saved a different one', async ($, on) => {
  const fixture = setup(on)
  fixture.values.set('connection-v1', 'http://saved-ollama:11434')
  fixture.values.set('preference-defaults-v1', { version: 1, value: { ...initial.preferences, mode: 'subagent', model: 'other-chat-default' } })
  const requested: string[] = []
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('classic.SessionStart', () => ({}))
  on('command.run', { command: 'clear' }, async () => {
    await $.session.end({ sessionId: 'ui-test', reason: 'clear', resume: { id: 'ui-test' } })
    fixture.session('after-new')
    fixture.resetState()
    // The replacement can read its preferences before the command returns.
    await $.classic.SessionStart({ source: 'clear', session_id: 'after-new' })
    return { text: '' }
  })
  fixture.http((_, e) => {
    requested.push(e.url)
    return { value: { status: 200, ok: true, headers: {}, text: '{"capabilities":["tools"],"models":[]}' } }
  })
  on('settings.read', () => ({ value: {} }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.prompt.submit({ text: 'Hello before clearing', wait: false, origin: { kind: 'composer' } })
  // Installed Claude resolves /new to its canonical clear command. No
  // session.start follows it; the classic clear lifecycle fires instead.
  await $.command.run({ command: 'clear', args: '' } as Parameters<typeof $.command.run>[0])
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'cleared', props })
  expect(await ui.find({ key: 'compact-mode' })).toBeDefined()
  expect(fixture.values.has('preferences:after-new')).toBe(false)
  expect(fixture.state().preferences).toEqual(initial.preferences)
  expect(fixture.state().notice).toBe('')
  expect(requested).toContain('http://saved-ollama:11434/api/show')
  expect(requested.some(url => url.endsWith('/api/tags'))).toBe(false)
  expect((await ui.find({ key: 'compact-mode' }))?.props).toMatchObject({ value: 'full' })
  await ui.unmount()
})

test('a control drawn in the previous chat cannot change the resumed chat', async ($, on) => {
  const fixture = setup(on)
  fixture.http((_, e) => ({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify({
    models: e.url === initial.endpoint + '/api/tags' ? [{ name: 'first' }, { name: 'second' }] : [],
  }) } }))
  const resumed = { ...initial.preferences, enabled: false, mode: 'subagent', model: 'resumed-model' }
  fixture.values.set('preferences:resumed', { version: 1, value: resumed })
  const old = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'old-chat', props })
  await old.press({ key: 'settings' })
  await fixture.clock.settle()
  fixture.session('resumed')
  await old.select({ key: 'model', value: 'second' })
  expect(fixture.writes).toEqual([])
  expect(fixture.values.get('preferences:resumed')).toEqual({ version: 1, value: resumed })
  expect(fixture.values.has('preferences:resumed:model')).toBe(false)
  const current = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'resumed-chat', props })
  if (!await current.find({ key: 'settings-panel' })) await current.press({ key: 'settings' })
  expect((await current.find({ key: 'compact-mode' }))?.props).toMatchObject({ value: 'never' })
  expect((await current.find({ key: 'model' }))?.props.value).toBe('resumed-model')
  await old.unmount()
  await current.unmount()
})

test('opening the picker on a slow connection cannot replace a newer mode choice', async ($, on) => {
  const fixture = setup(on)
  let release!: (value: unknown) => void
  let reached!: () => void
  const waiting = new Promise<void>(resolve => { reached = resolve })
  const connection = new Promise<unknown>(resolve => { release = resolve })
  fixture.connection(() => { reached(); return connection })
  fixture.http(() => ({ value: { status: 200, ok: true, headers: {}, text: '{"models":[]}' } }))
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'refresh-race', props })
  await ui.press({ key: 'settings' })
  await waiting
  await ui.select({ key: 'compact-mode', value: 'subagent' })
  release('http://localhost:11434')
  await fixture.clock.settle()
  expect(fixture.state().preferences.mode).toBe('subagent')
  expect(fixture.values.get('preferences:ui-test:mode')).toEqual({ version: 1, value: 'subagent' })
  expect((await ui.find({ key: 'compact-mode' }))?.props).toMatchObject({ value: 'subagent' })
  await ui.unmount()
})

test('a committed chat change stays visible when publishing new-chat defaults fails', async ($, on) => {
  const fixture = setup(on)
  const defaults = { version: 1, value: initial.preferences }
  fixture.values.set('preference-defaults-v1', defaults)
  fixture.failStore('preference-defaults-v1')
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'partial-default-save', props })
  await ui.press({ key: 'settings' })
  await ui.select({ key: 'compact-mode', value: 'never' })
  expect(fixture.values.get('preferences:ui-test:enabled')).toEqual({ version: 1, value: false })
  expect(fixture.values.get('preference-defaults-v1')).toEqual(defaults)
  expect(fixture.state().preferences.enabled).toBe(false)
  expect(fixture.state().notice).toContain('could not update defaults')
  await ui.unmount()
})

for (const surface of ['desktop', 'terminal'] as const) {
  test(`${surface}: switching modes through Off preserves the model`, async ($, on) => {
    const f = setup(on, { ...initial, modelWindow: { model: 'first', endpoint: initial.endpoint } })
    f.http(() => ({ value: { status: 200, ok: true, headers: {}, text: '{"models":[{"name":"first"}],"capabilities":["tools"]}' } }))
    on('session.model', () => ({ value: 'claude-opus-5-5' }))
    on('settings.read', () => ({ value: { effortLevel: 'low' } }))
    const ui = await $.ui.mount({ plugin: 'ollama', surface, component: 'AbovePrompt', requestId: 'modes', props })
    const select = async (value: string) => {
      if (surface === 'desktop') await ui.select({ key: 'compact-mode', value })
      else {
        await ui.press({ key: 'compact-mode' })
        await ui.press({ key: `compact-mode-option-${value}` })
      }
    }
    await ui.press({ key: 'settings' })
    expect(await ui.find({ key: 'model' })).toBeDefined()
    expect(f.writes).toEqual([])
    expect(await ui.find({ type: 'Text', text: 'High' })).toBeDefined()
    await select('subagent')
    expect(f.state().preferences.mode).toBe('subagent')
    expect(await ui.find({ type: 'Text', text: 'Opus 5.5' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'Low' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: 'High' })).toBeUndefined()
    await ui.press({ key: 'settings' })
    expect(await ui.find({ key: 'model' })).toBeUndefined()
    expect(await ui.find({ key: 'effort' })).toBeUndefined()
    await select('never')
    expect(f.state().preferences).toMatchObject({ enabled: false, model: 'first' })
    expect(await ui.find({ key: 'settings-panel' })).toBeUndefined()
    await select('full')
    expect(f.state().preferences).toEqual(initial.preferences)
    await ui.unmount()
  })
}

test('only an accepted user prompt dismisses an open terminal mode menu', async ($, on) => {
  setup(on)
  on('prompt.submit', (_, e) => e.text === 'Rejected' ? { drop: 'Not accepted' } : { text: e.text })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'terminal', component: 'AbovePrompt', requestId: 'mode-menu-submit', props })
  await ui.press({ key: 'compact-mode' })
  await $.prompt.submit({ text: 'Rejected', wait: false, origin: { kind: 'composer' } })
  expect(await ui.find({ key: 'compact-mode-option-full' })).toBeDefined()
  await $.prompt.submit({ text: 'Background notification', wait: false, origin: { kind: 'task-notification' } })
  expect(await ui.find({ key: 'compact-mode-option-full' })).toBeDefined()
  await $.prompt.submit({ text: 'Accepted', wait: false, origin: { kind: 'composer' } })
  expect(await ui.find({ key: 'compact-mode-option-full' })).toBeUndefined()
  await ui.unmount()
})

test('a terminal mode menu opened while a prompt is pending stays open', async ($, on) => {
  setup(on)
  let entered!: () => void
  let accept!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve })
  const accepted = new Promise<void>(resolve => { accept = resolve })
  on('prompt.submit', async (_, e) => { entered(); await accepted; return { text: e.text } })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'terminal', component: 'AbovePrompt', requestId: 'mode-menu-pending', props })
  const submission = $.prompt.submit({ text: 'Hello', wait: false, origin: { kind: 'composer' } })
  await waiting
  await ui.press({ key: 'compact-mode' })
  accept()
  await submission
  expect(await ui.find({ key: 'compact-mode-option-full' })).toBeDefined()
  await ui.unmount()
})

test('the Desktop select fits 64 options and keeps a missing selection when the catalog overflows', async ($, on) => {
  const models = Array.from({ length: 64 }, (_, i) => ({ ...initial.models[0]!, name: `model-${i}` }))
  const f = setup(on, { ...initial, settingsOpen: true, models, preferences: { ...initial.preferences, model: 'model-0' } }, 'claude-desktop')
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'limit', props })
  const options = async () => (await ui.find({ key: 'model' }))?.props.options as { label: string; value: string }[]
  expect(await options()).toHaveLength(64)
  expect((await options()).some(row => row.value === ':search')).toBe(false)
  f.http((_, e) => ({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify({
    models: e.url === initial.endpoint + '/api/tags' ? [...models.slice(1), { name: 'model-64' }] : [],
  }) } }))
  await ui.press({ key: 'settings' })
  await ui.press({ key: 'settings' })
  await f.clock.settle()
  expect(await options()).toHaveLength(64)
  expect((await options())[0]).toEqual({ label: 'model-0 (unavailable)', value: 'model-0' })
  expect((await options()).at(-1)?.label).toBe('Search all models…')
  expect(f.writes).toEqual([])
  await ui.unmount()
})

for (const surface of ['desktop', 'terminal'] as const) {
  test(`${surface}: large catalogs render a bounded list and search can select the last model`, async ($, on) => {
    const models = Array.from({ length: 1000 }, (_, i) => ({ ...initial.models[0]!, name: `model-${String(i).padStart(3, '0')}` }))
    const { writes, values, http, clock } = setup(on, { ...initial, models: [], preferences: { ...initial.preferences, model: 'model-000' } })
    http((_, e) => ({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify({
      models: e.url === initial.endpoint + '/api/tags' ? models : [], capabilities: ['tools'],
    }) } }))
    const ui = await $.ui.mount({ plugin: 'ollama', surface, component: 'AbovePrompt', requestId: 'large', props })
    await ui.press({ key: 'settings' })
    await clock.settle()
    if (surface === 'desktop') {
      expect((await ui.find({ key: 'model' }))?.props.options).toHaveLength(64)
      await ui.select({ key: 'model', value: ':search' })
      expect(writes).toEqual([])
    } else await ui.press({ key: 'model' })
    await clock.settle()
    const rowHeight = surface === 'desktop' ? 2 : 1
    for (const i of [0, 510, 999]) {
      await ui.redraw({ ...props, scroll: { bodyRows: 20, offset: i * rowHeight } })
      const buttons = (await ui.findAll({ type: 'Button' })).filter(one => one.key?.startsWith('model-option-'))
      expect(buttons.length < 64).toBe(true)
      expect(await ui.find({ key: `model-option-${models[i]!.name}` })).toBeDefined()
    }
    expect(await ui.find({ key: 'model-option-model-998' })).toBeDefined()
    await ui.input({ key: 'model-search', text: 'MODEL-999', kind: 'change' })
    expect(await ui.find({ key: 'model-option-model-999' })).toBeDefined()
    expect(await ui.find({ key: 'model-option-model-998' })).toBeUndefined()
    expect(writes).toEqual([])
    await ui.input({ key: 'model-search', text: 'MODEL-999' })
    expect(values.get('preferences:ui-test:model')).toEqual({ version: 1, value: 'model-999' })
    if (surface === 'desktop') {
      const control = await ui.find({ key: 'model' })
      expect(control?.props.value).toBe('model-999')
      expect(control?.props.options).toContainEqual({ value: 'model-999', label: 'Model 999' })
    }
    await ui.unmount()
  })
}

test('the context picker saves supported presets per model and restores the reported default', async ($, on) => {
  const f = setup(on)
  const requests: string[] = []
  f.http((_, e) => {
    requests.push(e.url)
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(!e.url.endsWith('/api/show')
      ? { models: e.url === initial.endpoint + '/api/tags' ? [{ name: 'first' }, { name: 'second' }] : [] }
      : { capabilities: ['tools'], parameters: 'num_ctx 200000', model_info: { 'test.context_length': 1_048_576 } }) } }
  })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'context-edit', props })
  await ui.press({ key: 'settings' })
  await ui.press({ key: 'advanced' })
  const key = `context-${initial.endpoint}-first`
  expect((await ui.find({ key }))?.props.value).toBe('auto')
  await ui.select({ key, value: 'auto' })
  expect(f.writes).toEqual([])
  requests.length = 0
  await ui.select({ key, value: '131072' })
  expect(requests.sort()).toEqual([`${initial.endpoint}/api/ps`, `${initial.endpoint}/api/show`])
  expect(f.state().modelWindow?.effective).toBe(131072)
  expect((await ui.find({ key }))?.props.value).toBe('131072')
  const override = `context-override-v1:${encodeURIComponent(JSON.stringify([initial.endpoint, 'first']))}`
  expect(f.values.get(override)).toBe(131_072)
  expect(f.writes).toEqual([override])
  requests.length = 0
  await ui.select({ key, value: 'auto' })
  expect(requests.sort()).toEqual([`${initial.endpoint}/api/ps`, `${initial.endpoint}/api/show`])
  expect(f.state().modelWindow?.effective).toBe(200000)
  expect(f.values.has(override)).toBe(false)
  expect((await ui.find({ key }))?.props.value).toBe('auto')
  await ui.select({ key, value: '65536' })
  await f.clock.settle()
  await ui.select({ key: 'model', value: 'second' })
  await f.clock.settle()
  expect((await ui.find({ key: `context-${initial.endpoint}-second` }))?.props.value).toBe('auto')
  expect(f.values.get(override)).toBe(65_536)
  await ui.unmount()
})
