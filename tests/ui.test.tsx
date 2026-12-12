import { expect, mock, test } from 'claude-code/testing'
import type { EngineInterface, Hook, On } from 'claude-code'
import type { UIState } from '../hooks/ui'
import { desktopEffort } from '../hooks/native-effort'

const initial: UIState = {
  preferences: { enabled: true, mode: 'full', model: 'first', fullEffort: 'high', subagentEffort: 'on' },
  models: [
    { name: 'first', isCloud: false, isDecision: false, contextLength: 8192, efforts: ['low', 'high', 'xhigh'], defaultEffort: 'low' },
    { name: 'second', isCloud: false, isDecision: false, contextLength: 8192, efforts: ['off', 'on'], defaultEffort: 'off' },
    { name: 'decider', isCloud: false, isDecision: true, contextLength: 8192, efforts: [] },
  ],
  connected: true, endpoint: 'http://localhost:11434', settingsOpen: false, notice: '',
}
const props = { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 120, scroll: { offset: 0, bodyRows: 20 }, view: {} }
const expectedModes = [{ value: 'full', label: 'Full' }, { value: 'subagent', label: 'Subagents' }, { value: 'never', label: 'Off' }]

function setup(on: On, initialState = initial, entrypoint?: string) {
  let state = structuredClone(initialState)
  let sessionId = 'ui-test'
  let connectionRead: (() => Promise<unknown>) | undefined
  let failedStoreKey = ''
  const values = new Map<string, unknown>([['preferences:ui-test', { version: 1, value: state.preferences }], ['connection-v1', state.endpoint]])
  values.set(`model-discovery-v1:${encodeURIComponent(state.endpoint)}`, state.models.filter(model => !model.isDecision))
  if (state.modelWindow?.override) values.set(`context-override-v1:${encodeURIComponent(JSON.stringify([state.endpoint, state.modelWindow.model]))}`, state.modelWindow.override)
  const writes: string[] = []
  const reads: string[] = []
  const processes: Parameters<Hook<'process.run'>>[1][] = []
  const clock = mock.clock(on)
  let fetch: Hook<'http.fetch'> = () => { throw new Error('Offline fixture') }
  on('http.fetch', ($, e, next) => fetch($, e, next))
  on('process.run', (_, e) => {
    processes.push(e)
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.id', () => ({ value: sessionId }))
  on('env.get', (_, e) => ({ value: e.name === 'CLAUDE_CODE_ENTRYPOINT' ? entrypoint : undefined }))
  on('config.list', () => ({ value: [] }))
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
    writes, reads, values, clock, processes,
    http: (handler: Hook<'http.fetch'>) => { fetch = handler },
    session: (id: string) => { sessionId = id },
    connection: (read: () => Promise<unknown>) => { connectionRead = read },
    state: () => state,
    resetState: () => { state = { ...state, models: [], connected: false, endpoint: '' } },
    failStore: (key: string) => { failedStoreKey = key },
  }
}

test('CLI startup and Ollama preferences leave native model commands to the user', async ($, on) => {
  const f = setup(on, initial, 'sdk-cli')
  const sessionId = 'cli-native-model'
  f.session(sessionId)
  f.values.set('preference-defaults-v1', { version: 1, value: initial.preferences })
  f.http((_, e) => ({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify(e.url.endsWith('/api/tags')
    ? { models: [{ name: 'first' }, { name: 'second' }] } : { capabilities: ['tools'] }) } }))
  const commands: string[] = []
  on('classic.SessionStart', () => ({}))
  on('session.model', () => ({ value: 'claude-sonnet-4-6' }))
  on('settings.read', () => ({ value: {} }))
  const configWrites: string[] = []
  on('config.set', (_, e) => { configWrites.push(e.key); return { value: e.value } })
  on('classic.PostModelSwitch', () => ({}))
  on('command.run', { command: 'model' }, (_, e) => {
    commands.push(e.args)
    return { text: 'Native model command' }
  })
  await $.classic.SessionStart({ source: 'startup', session_id: sessionId })
  await f.clock.advance(1000)
  await f.clock.settle()
  expect(commands).toEqual([])
  const terminal = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: false, columns: 80 } }
  for (const args of ['model second', 'subagent', 'off', 'full']) {
    await $.command.run({ ...terminal, command: 'ollama', args })
    await f.clock.advance(1000)
    await f.clock.settle()
    expect(commands).toEqual([])
  }
  expect(f.state().preferences).toMatchObject({ enabled: true, mode: 'full', model: 'second' })
  const manual = await $.command.run({ ...terminal, command: 'model', args: 'claude-sonnet-4-6' })
  expect(manual.text).toBe('Native model command')
  expect(commands).toEqual(['claude-sonnet-4-6'])
  await $.classic.PostModelSwitch({ session_id: sessionId, from_model: 'claude-opus', to_model: 'claude-sonnet-4-6',
    requested_model: 'claude-sonnet-4-6', source: 'picker' } as Parameters<typeof $.classic.PostModelSwitch>[0])
  expect(f.state().preferences).toMatchObject({ enabled: true, mode: 'full', model: 'second' })
  expect(configWrites).toEqual([])
  expect(f.processes).toEqual([])
})

test('only Claude’s plugin manager handles uninstalling', async ($, on) => {
  const f = setup(on, initial, 'sdk-cli')
  const result = await $.command.run({
    command: 'ollama', args: 'uninstall', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 },
  })
  expect(result.text).toContain('/ollama status')
  expect(result.text).not.toContain('uninstall')
  expect(f.processes).toEqual([])
  expect(f.writes).toEqual([])
})

test('only the Ollama picker refreshes discovery and it leaves native settings alone', async ($, on) => {
  const f = setup(on, { ...initial, endpoint: 'http://picker-refresh:11434' })
  let name = 'released-model'
  let requests = 0
  f.http((_, e) => {
    requests++
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(e.url.endsWith('/api/tags')
      ? { models: [{ name, capabilities: ['tools'] }] }
      : { capabilities: ['tools'] }) } }
  })
  on('settings.read', () => ({ value: {} }))
  on('config.set', (_, e) => ({ value: e.value }))
  on('command.run', { command: 'model' }, () => ({ text: '' }))
  const openNative = () => $.command.run({ command: 'model', args: '', origin: { kind: 'composer' } } as Parameters<typeof $.command.run>[0])
  await openNative()
  expect(requests).toBe(0)
  expect(f.processes).toEqual([])
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'terminal', component: 'AbovePrompt', requestId: 'refresh', props })
  await ui.press({ key: 'settings' })
  await ui.press({ key: 'model' })
  await f.clock.settle()
  expect(await ui.find({ key: 'model-option-released-model' })).toBeDefined()
  const before = requests
  expect(before).toBeGreaterThan(0)
  await f.clock.advance(300000)
  name = 'new-release'
  await openNative()
  expect(requests).toBe(before)
  await $.command.run({ command: 'ollama', args: 'model', origin: { kind: 'composer' } } as Parameters<typeof $.command.run>[0])
  await f.clock.settle()
  expect(f.state().models.map(model => model.name)).toEqual(['new-release', 'new-release:cloud'])
  expect(f.processes).toEqual([])
  expect(f.writes).not.toContain('model-catalog-v1')
  expect(f.values.has('preference-defaults-v1')).toBe(false)
  await ui.unmount()
})

test('selecting a local tag checks it once, rejects incompatible models and keeps effort choices across picker refreshes', async ($, on) => {
  const endpoint = 'http://check-selection:11434'
  const f = setup(on, { ...initial, endpoint, models: [] })
  const checked: string[] = []
  f.http((_, e) => {
    let response: unknown = { models: [] }
    if (e.url === endpoint + '/api/tags') response = { models: [{ name: 'first' }, { name: 'second' }, { name: 'incompatible' }] }
    if (e.url === endpoint + '/api/show') {
      const { model } = JSON.parse(String(e.init?.body))
      checked.push(model)
      response = model === 'incompatible' ? { capabilities: ['tools', 'decision'] }
        : { capabilities: ['tools'], thinking: { values: ['low', 'high'] } }
    }
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(response) } }
  })
  on('classic.SessionStart', () => ({}))
  await $.classic.SessionStart({ source: 'startup', session_id: 'ui-test' })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'check-selection', props })
  await ui.press({ key: 'settings' })
  const open = async () => {
    await ui.press({ key: 'model' })
    await f.clock.settle()
  }
  await open()
  expect(checked).toEqual(['first'])
  await ui.press({ key: 'model-option-incompatible' })
  expect(f.state().notice).toContain('supports tools')
  expect(f.state().preferences.model).toBe('first')
  expect(f.values.has('preferences:ui-test:model')).toBe(false)
  expect(f.values.has('preference-defaults-v1')).toBe(false)
  expect((await ui.find({ key: 'effort' }))?.props.value).toBe('high')
  await open()
  await ui.press({ key: 'model-option-second' })
  await f.clock.settle()
  expect(f.state().preferences.model).toBe('second')
  expect(f.state().notice).toBe('')
  expect((await ui.find({ key: 'effort' }))?.props.value).toBe('high')
  await f.clock.advance(300000)
  await open()
  await ui.press({ key: 'model' })
  expect((await ui.find({ key: 'effort' }))?.props.value).toBe('high')
  expect(checked).toEqual(['first', 'incompatible', 'second'])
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
  await $.command.run({ ...args, command: 'ollama', args: 'model first' })
  await f.clock.settle()
  expect(requests).toEqual([])
  await $.command.run({ ...args, command: 'ollama', args: 'model' })
  await f.clock.settle()
  expect(requests).toContain(`${endpoint}/api/tags`)
  expect(f.state().models.map(model => model.name)).toContain('found')
  expect(f.state().preferences.enabled).toBe(false)
})

test('startup reads saved choices and checks only the selected local model and allocation', async ($, on) => {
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
  on('settings.read', () => ({ value: {} }))
  on('config.set', (_, e) => ({ value: e.value }))
  await $.classic.SessionStart({ source: 'startup', session_id: 'reused-discovery-session' })
  await f.clock.settle()
  expect(requests.sort()).toEqual([`${endpoint}/api/ps`, `${endpoint}/api/show`])
  expect(f.reads.filter(key => key === 'preferences:reused-discovery-session')).toHaveLength(1)
  expect(f.reads.filter(key => key === 'connection-v1')).toHaveLength(1)
  expect(f.state().connected).toBe(true)
  expect(f.state().models.map(model => model.name)).toEqual(['first', 'second'])
})

test('a cloud selection needs only one model lookup at startup and none for effort changes', async ($, on) => {
  const endpoint = 'http://cloud-startup:11434'
  const model = 'example:cloud'
  const f = setup(on, { ...initial, endpoint, models: [], preferences: { ...initial.preferences, model } })
  const requests: string[] = []
  f.http((_, e) => {
    requests.push(e.url)
    const text = JSON.stringify({ capabilities: ['tools'], thinking: { values: ['low', 'high'] } })
    return { value: { status: 200, ok: true, headers: {}, text } }
  })
  on('classic.SessionStart', () => ({}))
  await $.classic.SessionStart({ source: 'startup', session_id: 'ui-test' })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'cloud', props })
  await ui.press({ key: 'settings' })
  expect(f.state().models.map(value => value.name)).toEqual([model])
  await ui.select({ key: 'effort', value: 'low' })
  await f.clock.settle()
  expect(f.state().preferences.fullEffort).toBe('low')
  expect(requests).toEqual([`${endpoint}/api/show`])
  await ui.unmount()
})

test('a warm catalog keeps choices visible offline and Advanced can refresh after recovery', async ($, on) => {
  const endpoint = 'http://warm-offline:11434'
  const f = setup(on, { ...initial, endpoint }, 'claude-desktop')
  await f.clock.advance(600000)
  f.values.set(`model-discovery-v2:${encodeURIComponent(endpoint)}`, {
    at: f.clock.now() - 5000, models: initial.models.slice(0, 2), complete: true,
  })
  f.http(() => ({ deny: 'Connection refused' }))
  on('classic.SessionStart', () => ({}))
  on('settings.read', () => ({ value: {} }))
  on('config.set', (_, e) => ({ value: e.value }))
  await $.classic.SessionStart({ source: 'startup', session_id: 'ui-test' })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'offline', props })
  await ui.press({ key: 'settings' })
  await ui.press({ key: 'advanced' })
  expect(f.state().models.map(model => model.name)).toEqual(['first', 'second'])
  expect(f.state().connectionIssue).toContain('warm-offline')
  expect(await ui.find({ type: 'Text', text: 'Connected' })).toBeUndefined()
  f.http(() => ({ value: { status: 200, ok: true, headers: {}, text: '{"models":[],"capabilities":["tools"]}' } }))
  await ui.press({ key: 'refresh' })
  expect(f.state().connectionIssue).toBeUndefined()
  expect(f.state().connected).toBe(true)
  expect(await ui.find({ type: 'Text', text: 'Connected' })).toBeDefined()
  expect(await ui.find({ key: 'refresh' })).toBeDefined()
  await ui.press({ key: 'advanced' })
  f.http(() => ({ deny: 'Connection refused' }))
  await ui.press({ key: 'advanced' })
  expect(await ui.find({ type: 'Text', text: 'Connected' })).toBeUndefined()
  expect(await ui.find({ key: 'refresh' })).toBeDefined()
  await ui.unmount()
})

test('status bar redraws reuse their store reads until preferences change', async ($, on) => {
  const f = setup(on)
  const summary = async () => JSON.stringify(await ui.find({ key: 'summary' }))
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'terminal', component: 'AbovePrompt', requestId: 'redraws', props })
  await f.clock.settle()
  expect(await summary()).toContain('First')
  const before = f.reads.length
  for (let redraw = 0; redraw < 3; redraw++) await ui.redraw(props)
  expect(f.reads.slice(before)).toEqual([])
  await $.command.run({ command: 'ollama', args: 'model second', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  await ui.redraw(props)
  expect(await summary()).toContain('Second')
  await ui.unmount()
})

test('the bar follows changes from another process on status and on the next prompt', async ($, on) => {
  const f = setup(on, { ...initial, preferences: { ...initial.preferences, enabled: false } }, 'claude-desktop')
  f.http(() => ({ value: { status: 200, ok: true, headers: {}, text: '{"models":[],"capabilities":["tools"]}' } }))
  on('settings.read', () => ({ value: {} }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'shared', props })
  const mode = async () => (await ui.find({ key: 'compact-mode' }))?.props.value
  const prompt = () => $.prompt.submit({ text: 'Hello', wait: false, origin: { kind: 'composer' } })
  expect(await mode()).toBe('never')
  f.values.set('preferences:ui-test:enabled', { version: 1, value: true })
  const status = await $.command.run({ command: 'ollama', args: 'status', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect(status.text).toBe('Ollama · Full · first')
  await ui.redraw(props)
  expect(await mode()).toBe('full')
  await prompt()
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

test('desktop: modes choose a preset until the picker records a shared model', async ($, on) => {
  const inkling = 'inkling-2-small:cloud'
  const presets = [inkling, 'kimi-k3.1-pro:cloud'].map(name => ({ ...initial.models[0]!, name, isCloud: true }))
  const { values } = setup(on, { ...initial, models: [...initial.models, ...presets] })
  values.set('preferences:ui-test', { version: 2, value: { ...initial.preferences, mode: 'subagent', model: null } })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'bar', props })
  await ui.press({ key: 'settings' })
  const selected = async () => (await ui.find({ key: 'model' }))?.props.label
  expect(await selected()).toContain('Inkling 2 Small')
  await ui.select({ key: 'compact-mode', value: 'full' })
  expect(await selected()).toContain('Kimi K3.1 Pro')
  expect((await ui.find({ key: 'effort' }))?.props).toMatchObject({ value: 'high', options: [
    { value: 'low', label: 'Low' }, { value: 'high', label: 'High' }, { value: 'xhigh', label: 'Extra' },
  ] })
  await ui.select({ key: 'compact-mode', value: 'subagent' })
  expect(await ui.find({ type: 'Text', text: 'Claude runs this chat. Ollama runs eligible subagents.' })).toBeUndefined()
  expect(values.get('preferences:ui-test:mode')).toEqual({ version: 1, value: 'subagent' })
  expect(await selected()).toContain('Inkling 2 Small')
  expect((await ui.find({ key: 'effort' }))?.props.value).toBe('low')
  await ui.select({ key: 'effort', value: 'xhigh' })
  expect(values.get('preferences:ui-test:subagentEffort')).toEqual({ version: 1, value: 'xhigh' })
  await ui.select({ key: 'effort', value: 'low' })
  expect(values.get('preferences:ui-test:subagentEffort')).toEqual({ version: 1, value: null })
  await ui.press({ key: 'model' })
  await ui.press({ key: `model-option-${inkling}` })
  await ui.select({ key: 'compact-mode', value: 'full' })
  expect(await selected()).toContain('Inkling 2 Small')
  await ui.press({ key: 'model' })
  await ui.press({ key: 'model-option-second' })
  expect(values.get('preferences:ui-test:model')).toEqual({ version: 1, value: 'second' })
  for (const mode of ['full', 'subagent', 'never']) {
    await ui.select({ key: 'compact-mode', value: mode })
    expect((await ui.find({ key: 'model' }))?.props).toMatchObject({ label: 'Second ▾' })
  }
  expect(await ui.find({ type: 'Text', text: 'Off · Claude runs this chat and its subagents.' })).toBeUndefined()
  expect(values.get('preferences:ui-test:enabled')).toEqual({ version: 1, value: false })
  await ui.unmount()
})

test('desktop settings align field labels and stack them when space is limited', async ($, on) => {
  const { writes } = setup(on)
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'settings-layout', props })
  const compactMode = (await ui.find({ key: 'compact-mode' }))?.props
  await ui.press({ key: 'settings' })
  expect((await ui.find({ key: 'compact-mode' }))?.props).toEqual(compactMode)
  expect(await ui.find({ key: 'mode' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Ollama settings' })).toBeUndefined()
  expect((await ui.find({ key: 'settings-panel' }))?.props.paddingTop).toBe('md')
  expect(await ui.find({ type: 'Text', text: 'Advanced' })).toBeUndefined()
  const chevron = async (alt: string) => (await ui.findAll({ type: 'Svg' })).find(icon => icon.props.alt === alt)?.props
  const collapsed = await chevron('Expand advanced settings')
  expect(collapsed).toMatchObject({ width: 14, height: 14 })
  expect(collapsed?.source).toContain('M3 4.5 6 7.5 9 4.5')
  const control = await ui.find({ key: 'advanced-control' })
  expect(control).toMatchObject({
    props: { flexDirection: 'column', alignItems: 'stretch' },
    children: [
      {
        type: 'Box', props: { height: 0, justifyContent: 'flex-end' },
        children: [{ props: { paddingTop: 0.5 }, children: [{ type: 'Svg' }] }],
      },
      { type: 'Box', children: [{ type: 'Button', props: { key: 'advanced' } }] },
    ],
  })
  await ui.press({ key: 'advanced' })
  expect((await chevron('Collapse advanced settings'))?.source).toContain('M3 7.5 6 4.5 9 7.5')
  const fields = ['Model', 'Effort', 'Context length', 'Ollama address']
  const rows = async () => (await ui.findAll({ type: 'Box' })).filter(row => fields.includes(row.key ?? ''))
  const wide = await rows()
  expect(wide.map(row => row.key)).toEqual(fields)
  for (const row of wide) {
    expect(row.props.flexDirection).toBe('row')
    expect(row.children[0]).toMatchObject({ type: 'Box', props: { width: 15, flexShrink: 0 } })
    expect((await ui.find({ type: 'Text', text: row.key! }))?.text).toBe(row.key)
  }
  expect((await ui.find({ key: 'effort' }))!.props.label).toBeUndefined()
  expect((await ui.find({ key: 'endpoint' }))!.props.label).toBeUndefined()
  await ui.redraw({ ...props, bodyColumns: 40 })
  expect((await rows()).map(row => row.props.flexDirection)).toEqual(fields.map(() => 'column'))
  expect((await ui.find({ key: 'endpoint' }))?.props.value).toBe(initial.endpoint)
  await ui.press({ key: 'advanced' })
  expect(await ui.find({ key: 'settings-details' })).toBeUndefined()
  expect(await chevron('Expand advanced settings')).toEqual(collapsed)
  expect(writes).toEqual([])
  await ui.unmount()
})

test('connection is disclosed on demand and saves only on Enter', async ($, on) => {
  const { writes, values, http } = setup(on)
  http( () => ({ value: { status: 503, ok: false, headers: {}, text: '' } }))
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'terminal', component: 'AbovePrompt', requestId: 'connection', props })
  expect(await ui.find({ key: 'endpoint' })).toBeUndefined()
  await ui.press({ key: 'settings' })
  await ui.press({ key: 'advanced' })
  expect((await ui.find({ key: 'endpoint' }))?.props).toMatchObject({ value: initial.endpoint, submitLabel: '' })
  expect(await ui.find({ type: 'Text', text: 'Connected' })).toBeDefined()
  expect(await ui.find({ key: 'refresh' })).toBeDefined()
  await ui.input({ key: 'endpoint', text: 'ftp://invalid', kind: 'change' })
  expect(writes).toEqual([])
  await ui.input({ key: 'endpoint', text: 'ftp://invalid' })
  expect(writes).toEqual([])
  expect(await ui.find({ type: 'Text', text: 'Use an HTTP or HTTPS Ollama address without credentials.' })).toBeDefined()
  expect(values.get('connection-v1')).toBe(initial.endpoint)
  await ui.input({ key: 'endpoint', text: 'http://host:11434' })
  expect(values.get('connection-v1')).toBe('http://host:11434')
  expect(await ui.find({ type: 'Text', text: 'Connected' })).toBeUndefined()
  expect(await ui.find({ key: 'refresh' })).toBeDefined()
  await ui.unmount()
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} shows an invalid saved address when a chat opens`, async ($, on) => {
    const f = setup(on)
    const id = `invalid-address-${surface}`
    f.session(id)
    f.values.set('connection-v1', 123)
    on('classic.SessionStart', () => ({}))
    await $.classic.SessionStart({ source: 'startup', session_id: id })
    const ui = await $.ui.mount({ plugin: 'ollama', surface, component: 'AbovePrompt', requestId: id, props })
    expect(await ui.find({ type: 'Text', text: 'The saved Ollama address is invalid. Enter the address in Settings → Advanced.' })).toBeDefined()
    expect(f.values.get('connection-v1')).toBe(123)
    await ui.unmount()
  })

  test(`${surface} shows the failed address and clears the warning after the address is fixed`, async ($, on) => {
    const fixture = setup(on, { ...initial, connected: false, settingsOpen: true })
    fixture.http(() => ({ deny: 'Connection refused' }))
    on('settings.read', () => ({ value: {} }))
    on('config.set', (_, e) => ({ value: e.value }))
    const ui = await $.ui.mount({ plugin: 'ollama', surface, component: 'AbovePrompt', requestId: `offline-${surface}`, props })
    expect(await ui.find({ key: 'notice' })).toBeUndefined()
    await ui.press({ key: 'advanced' })
    await ui.input({ key: 'endpoint', text: 'http://127.0.0.1:49172' })
    await ui.press({ key: 'settings' })
    expect(fixture.state().connectionIssue).toContain('127.0.0.1:49172')
    expect(fixture.state().notice).toBe('')
    expect(await ui.find({ type: 'Text', text: "Can't reach Ollama at 127.0.0.1:49172. Check that Ollama is running and that the address in Settings → Advanced is correct." })).toBeDefined()
    fixture.http(() => ({ value: { status: 200, ok: true, headers: {}, text: '{"models":[]}' } }))
    await ui.press({ key: 'settings' })
    await ui.press({ key: 'advanced' })
    await ui.input({ key: 'endpoint', text: 'http://127.0.0.1:11434' })
    expect(await ui.find({ type: 'Text', text: 'Connected' })).toBeDefined()
    expect(await ui.find({ key: 'notice' })).toBeUndefined()
    expect(fixture.state().preferences).toEqual(initial.preferences)
    await ui.unmount()
  })
}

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
    return { value: { status: 200, ok: true, headers: {}, text: e.url.endsWith('/api/tags')
      ? JSON.stringify({ models: [{ name: 'first' }, { name: 'inkling-2-small:cloud' }] })
      : JSON.stringify({ capabilities: ['tools'], thinking: { values: ['low', 'high'] } }) } }
  })
  on('settings.read', () => ({ value: {} }))
  on('config.set', (_, e) => ({ value: e.value }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.prompt.submit({ text: 'Hello before clearing', wait: false, origin: { kind: 'composer' } })
  // Installed Claude resolves /new to its canonical clear command. No
  // session.start follows it; the classic clear lifecycle fires instead.
  await $.command.run({ command: 'clear', args: '' } as Parameters<typeof $.command.run>[0])
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'cleared', props })
  expect(await ui.find({ key: 'compact-mode' })).toBeDefined()
  await ui.press({ key: 'settings' })
  expect(fixture.values.get('preferences:after-new')).toEqual({ version: 2, value: initial.preferences })
  expect(fixture.state().notice).toBe('')
  expect(requested).toContain('http://saved-ollama:11434/api/show')
  expect(requested.some(url => url.endsWith('/api/tags'))).toBe(false)
  expect(fixture.state().connected).toBe(true)
  expect((await ui.find({ key: 'compact-mode' }))?.props).toMatchObject({ value: 'full' })
  expect((await ui.find({ key: 'model' }))?.props).toMatchObject({ label: 'First ▾' })
  expect((await ui.find({ key: 'effort' }))?.props).toMatchObject({ value: 'high' })
  expect(fixture.state().endpoint).toBe('http://saved-ollama:11434')
  await ui.unmount()
})

test('a control drawn in the previous chat cannot change the resumed chat', async ($, on) => {
  const fixture = setup(on)
  const resumed = { ...initial.preferences, enabled: false, mode: 'subagent', model: 'resumed-model' }
  fixture.values.set('preferences:resumed', { version: 1, value: resumed })
  const old = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'old-chat', props })
  await old.press({ key: 'settings' })
  await old.press({ key: 'model' })
  fixture.session('resumed')
  await old.press({ key: 'model-option-second' })
  expect(fixture.values.get('preferences:ui-test:model')).toEqual({ version: 1, value: 'second' })
  expect(fixture.values.get('preferences:resumed')).toEqual({ version: 1, value: resumed })
  expect(fixture.values.has('preferences:resumed:model')).toBe(false)
  const current = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'resumed-chat', props })
  if (!await current.find({ key: 'settings-panel' })) await current.press({ key: 'settings' })
  if (await current.find({ key: 'model-search' })) await current.press({ key: 'model' })
  expect((await current.find({ key: 'compact-mode' }))?.props).toMatchObject({ value: 'never' })
  expect((await current.find({ key: 'model' }))?.props).toMatchObject({ label: 'resumed-model (unavailable) ▾' })
  await old.unmount()
  await current.unmount()
})

test('a slow connection refresh cannot replace a newer mode choice', async ($, on) => {
  const fixture = setup(on, { ...initial, settingsOpen: true, connected: false })
  let release!: (value: unknown) => void
  let reached!: () => void
  const waiting = new Promise<void>(resolve => { reached = resolve })
  const connection = new Promise<unknown>(resolve => { release = resolve })
  fixture.connection(() => { reached(); return connection })
  fixture.http(() => ({ value: { status: 200, ok: true, headers: {}, text: '{"models":[]}' } }))
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'refresh-race', props })
  await ui.press({ key: 'advanced' })
  const refresh = ui.press({ key: 'refresh' })
  await waiting
  await ui.select({ key: 'compact-mode', value: 'subagent' })
  release('http://localhost:11434')
  await refresh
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
  expect(await ui.find({ type: 'Text', text: 'Off · Claude runs this chat and its subagents.' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Saved this chat, but could not update defaults for new chats. Previous defaults are unchanged; try saving again.' })).toBeDefined()
  await ui.unmount()
})

for (const surface of ['desktop', 'terminal'] as const) {
  test(`${surface}: one usage selector enables either mode and Off preserves both choices`, async ($, on) => {
    const fixture = setup(on, { ...initial, connected: false, preferences: { ...initial.preferences, enabled: false } })
    const ui = await $.ui.mount({ plugin: 'ollama', surface, component: 'AbovePrompt', requestId: 'usage', props })
    const select = async (value: string) => {
      if (surface === 'desktop') await ui.select({ key: 'compact-mode', value })
      else {
        await ui.press({ key: 'compact-mode' })
        await ui.press({ key: `compact-mode-option-${value}` })
      }
    }
    await ui.press({ key: 'settings' })
    expect(await ui.find({ key: 'enabled' })).toBeUndefined()
    if (surface === 'desktop') expect((await ui.find({ key: 'compact-mode' }))?.props).toMatchObject({ label: '', value: 'never', options: expectedModes })
    else expect((await ui.find({ key: 'compact-mode' }))?.props.label).toBe('Off ▾')
    await select('subagent')
    expect(fixture.state().preferences).toMatchObject({ enabled: true, mode: 'subagent', model: 'first' })
    await select('full')
    expect(fixture.state().preferences).toMatchObject({ enabled: true, mode: 'full' })
    await select('never')
    expect(fixture.state().preferences).toEqual({ ...initial.preferences, enabled: false })
    expect(await ui.find({ type: 'Text', text: 'Claude' })).toBeUndefined()
    expect(fixture.values.has('preferences:ui-test:model')).toBe(false)
    await select('full')
    expect(fixture.state().preferences).toEqual(initial.preferences)
    await ui.unmount()
  })

  test(`${surface}: settings open without saving preferences and close to a compact bar`, async ($, on) => {
    const { writes } = setup(on, { ...initial, modelWindow: { model: 'first', endpoint: initial.endpoint, effective: 16384, override: 16384, source: 'manual' },
    })
    const ui = await $.ui.mount({ plugin: 'ollama', surface, component: 'AbovePrompt', requestId: 'disclosure', props })
    expect(await ui.find({ key: 'settings-panel' })).toBeUndefined()
    expect(await ui.find({ key: 'model' })).toBeUndefined()
    expect(await ui.find({ key: 'actual-model' })).toBeUndefined()
    await ui.press({ key: 'settings' })
    await ui.press({ key: 'advanced' })
    expect(await ui.find({ key: 'ollama-usage' })).toBeUndefined()
    expect(await ui.find({ key: 'show-response-speed' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: 'Last response: last-model' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: 'Ollama runs this chat and its subagents.' })).toBeUndefined()
    expect(await ui.find({ key: 'model' })).toBeDefined()
    expect(await ui.find({ key: 'endpoint' })).toBeDefined()
    const context = await ui.find({ key: `context-${initial.endpoint}-first` })
    expect(context).toMatchObject({ type: 'Select', props: { value: '16384' } })
    expect(context!.props.options).toContainEqual({ value: '16384', label: '16K' })
    expect(context!.props.options).toContainEqual({ value: 'auto', label: 'Auto' })
    expect((await ui.find({ key: 'endpoint' }))?.props.submitLabel).toBe(surface === 'terminal' ? '' : 'Save')
    expect(await ui.find({ type: 'Text', text: '16384 tokens · Manual' })).toBeUndefined()
    expect(writes).toEqual([])
    await ui.press({ key: 'settings' })
    expect(await ui.find({ key: 'settings-panel' })).toBeUndefined()
    expect(writes).toEqual([])
    await ui.unmount()
  })
}

for (const surface of ['desktop', 'terminal'] as const) {
  test(`${surface}: the compact picker stays Off after sending, resuming, and starting a new chat`, async ($, on) => {
    const fixture = setup(on)
    fixture.http(() => ({ value: { status: 503, ok: false, headers: {}, text: '' } }))
    on('prompt.submit', (_, e) => ({ text: e.text }))
    const mount = () => $.ui.mount({ plugin: 'ollama', surface, component: 'AbovePrompt', requestId: 'summary-lifecycle', props })
    let ui = await mount()
    expect(await ui.find({ key: 'compact-mode' })).toBeDefined()
    await $.prompt.submit({ text: 'Hello', wait: false, origin: { kind: surface === 'desktop' ? 'sdk' : 'composer' } })
    expect((await ui.find({ key: 'compact-mode' }))?.props.label).toBe(surface === 'desktop' ? '' : 'Full ▾')
    expect(await ui.find({ key: 'settings' })).toBeDefined()
    await ui.press({ key: 'settings' })
    expect(await ui.find({ key: 'compact-mode' })).toBeDefined()
    if (surface === 'desktop') await ui.select({ key: 'compact-mode', value: 'never' })
    else { await ui.press({ key: 'compact-mode' }); await ui.press({ key: 'compact-mode-option-never' }) }
    await ui.press({ key: 'settings' })
    const off = surface === 'desktop' ? { label: '', value: 'never' } : { label: 'Off ▾' }
    expect((await ui.find({ key: 'compact-mode' }))?.props).toMatchObject(off)
    await $.prompt.submit({ text: 'Continue', wait: false, origin: { kind: surface === 'desktop' ? 'sdk' : 'composer' } })
    expect((await ui.find({ key: 'compact-mode' }))?.props).toMatchObject(off)
    await ui.unmount()
    // Remount/resume retains the compact control for a setup already used in this chat.
    ui = await mount()
    expect((await ui.find({ key: 'compact-mode' }))?.props).toMatchObject(off)
    await ui.press({ key: 'settings' })
    await ui.press({ key: 'model' })
    await ui.unmount()
    fixture.session('new-chat')
    ui = await mount()
    expect((await ui.find({ key: 'compact-mode' }))?.props).toMatchObject(off)
    expect(await ui.find({ key: 'settings-panel' })).toBeUndefined()
    expect(await ui.find({ key: 'model-search' })).toBeUndefined()
    expect(fixture.values.get('preferences:new-chat')).toEqual({ version: 2, value: { ...initial.preferences, enabled: false } })
    await ui.unmount()
    fixture.session('ui-test')
    ui = await mount()
    expect(await ui.find({ key: 'compact-mode' })).toBeDefined()
    await ui.unmount()
  })
}

test('only an accepted user prompt dismisses an open terminal mode menu', async ($, on) => {
  const fixture = setup(on)
  on('prompt.submit', (_, e) => e.text === 'Rejected' ? { drop: 'Not accepted' } : { text: e.text })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'terminal', component: 'AbovePrompt', requestId: 'mode-menu-submit', props })
  await ui.press({ key: 'compact-mode' })
  await $.prompt.submit({ text: 'Rejected', wait: false, origin: { kind: 'composer' } })
  expect(await ui.find({ key: 'compact-mode-option-full' })).toBeDefined()
  await $.prompt.submit({ text: 'Background notification', wait: false, origin: { kind: 'task-notification' } })
  expect(await ui.find({ key: 'compact-mode-option-full' })).toBeDefined()
  await $.prompt.submit({ text: 'Accepted', wait: false, origin: { kind: 'composer' } })
  expect(await ui.find({ key: 'compact-mode-option-full' })).toBeUndefined()
  expect(fixture.writes).not.toContain('settings-summary-v1:ui-test')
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

test('terminal menus close on selection and keep the shared model when switching modes', async ($, on) => {
  const { values, writes } = setup(on)
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'terminal', component: 'AbovePrompt', requestId: 'menus', props })
  await ui.press({ key: 'settings' })
  await ui.press({ key: 'model' })
  expect((await ui.find({ key: 'model-option-first' }))?.props).toMatchObject({ label: '✓ First' })
  expect(await ui.find({ key: 'model-option-decider' })).toBeUndefined()
  expect(await ui.find({ key: 'compact-mode' })).toBeDefined()
  expect(await ui.find({ key: 'enabled' })).toBeUndefined()
  expect(await ui.find({ key: 'endpoint' })).toBeUndefined()
  expect(await ui.find({ key: `context-${initial.endpoint}-first` })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'First' })).toBeDefined()
  await ui.press({ key: 'model' })
  expect(await ui.find({ key: 'endpoint' })).toBeUndefined()
  expect(await ui.find({ key: 'enabled' })).toBeUndefined()
  await ui.press({ key: 'compact-mode' })
  expect(await ui.find({ key: 'enabled' })).toBeUndefined()
  expect(await ui.find({ key: 'model-options' })).toBeUndefined()
  expect(writes).toEqual([])
  await ui.press({ key: 'compact-mode-option-subagent' })
  expect(values.get('preferences:ui-test:mode')).toEqual({ version: 1, value: 'subagent' })
  expect(await ui.find({ key: 'compact-mode-option-subagent' })).toBeUndefined()
  expect(await ui.find({ key: 'endpoint' })).toBeUndefined()
  expect((await ui.find({ key: 'model' }))?.props).toMatchObject({ label: 'Model: First ▾' })
  expect((await ui.find({ key: 'effort' }))?.props).toMatchObject({ label: 'Effort: Low ▾' })
  await ui.press({ key: 'model' })
  await ui.press({ key: 'model-option-first' })
  await ui.press({ key: 'effort' })
  expect(await ui.find({ key: 'enabled' })).toBeUndefined()
  expect((await ui.find({ key: 'effort-option-low' }))?.props.label).toBe('✓ Low')
  expect(await ui.find({ key: 'effort-option-' })).toBeUndefined()
  await ui.press({ key: 'effort-option-low' })
  expect(values.get('preferences:ui-test:model')).toEqual({ version: 1, value: 'first' })
  expect(values.get('preferences:ui-test:subagentEffort')).toEqual({ version: 1, value: null })
  expect(await ui.find({ key: 'effort-option-' })).toBeUndefined()
  await ui.press({ key: 'compact-mode' })
  await ui.press({ key: 'compact-mode-option-never' })
  expect(values.get('preferences:ui-test:enabled')).toEqual({ version: 1, value: false })
  await ui.unmount()
})

for (const surface of ['desktop', 'terminal'] as const) {
  test(`${surface}: one model opener shows real results with the selected choice marked`, async ($, on) => {
    const models = Array.from({ length: 24 }, (_, i) => ({ name: `model-${i}`, isCloud: false, isDecision: false, contextLength: 8192, efforts: [] }))
    const { writes, values } = setup(on, { ...initial, models, preferences: { ...initial.preferences, model: 'model-23' } })
    const ui = await $.ui.mount({ plugin: 'ollama', surface, component: 'AbovePrompt', requestId: 'scroll', props: { ...props, maxRows: 10 } })
    await ui.press({ key: 'settings' })
    await ui.press({ key: 'model' })
    expect((await ui.find({ key: 'model-option-model-23' }))?.props).toMatchObject({ label: '✓ Model 23' })
    expect((await ui.find({ key: 'model-search' }))?.props.submitLabel).toBe(surface === 'terminal' ? '' : undefined)
    const rowKeys = async () => (await ui.findAll({ type: 'Button' })).map(button => button.key).filter(key => key?.startsWith('model-option-'))
    const mounted = await rowKeys()
    expect(mounted).toHaveLength(models.length)
    for (const offset of [6, 14, 3, 0]) {
      await ui.redraw({ ...props, maxRows: 10, scroll: { bodyRows: 9, offset } })
      expect(await rowKeys()).toEqual(mounted)
    }
    expect(await ui.find({ key: 'model-options' })).toBeUndefined()
    expect(writes).toEqual([])
    await ui.press({ key: 'model-option-model-22' })
    expect(values.get('preferences:ui-test:model')).toEqual({ version: 1, value: 'model-22' })
    expect(await ui.find({ key: 'model-option-model-22' })).toBeUndefined()
    await ui.unmount()
  })
}

for (const surface of ['desktop', 'terminal'] as const) {
  test(`${surface}: scrolling a large catalog preserves its height and reaches both ends`, async ($, on) => {
    const models = Array.from({ length: 1000 }, (_, i) => ({ ...initial.models[0]!, name: `model-${String(i).padStart(3, '0')}` }))
    const { writes, values, state } = setup(on, { ...initial, models, preferences: { ...initial.preferences, model: 'model-000' } })
    const ui = await $.ui.mount({ plugin: 'ollama', surface, component: 'AbovePrompt', requestId: 'large', props })
    await ui.press({ key: 'settings' })
    await ui.press({ key: 'model' })
    const rowHeight = surface === 'desktop' ? 2 : 1
    for (const i of [0, 35, 510, 999, 475, 0]) {
      await ui.redraw({ ...props, scroll: { bodyRows: 20, offset: i * rowHeight } })
      const buttons = (await ui.findAll({ type: 'Button' })).filter(one => one.key?.startsWith('model-option-'))
      const before = Number((await ui.find({ key: 'before' }))?.props.height ?? 0)
      const after = Number((await ui.find({ key: 'after' }))?.props.height ?? 0)
      expect(buttons.length < 64).toBe(true)
      expect(before + buttons.length * rowHeight + after).toBe(models.length * rowHeight)
      expect(await ui.find({ key: `model-option-${models[i]!.name}` })).toBeDefined()
      expect(state().openMenu).toEqual({ key: 'model' })
    }
    expect(writes).toEqual([])
    await ui.input({ key: 'model-search', text: 'model-99', kind: 'change' })
    expect(await ui.find({ key: 'model-option-model-999' })).toBeDefined()
    expect(await ui.find({ key: 'model-results' })).toBeUndefined()
    await ui.press({ key: 'model-option-model-999' })
    expect(values.get('preferences:ui-test:model')).toEqual({ version: 1, value: 'model-999' })
    await ui.unmount()
  })
}

for (const surface of ['desktop', 'terminal'] as const) {
  test(`${surface}: model search filters while typing and saves only a chosen model`, async ($, on) => {
    const models = ['kimi-k3:cloud', 'kimi-k3.1-pro:cloud', 'glm-5.3:cloud'].map(name => ({ ...initial.models[0]!, name, isCloud: true }))
    const { writes, values } = setup(on, { ...initial, models, preferences: { ...initial.preferences, model: 'glm-5.3:cloud' } })
    const ui = await $.ui.mount({ plugin: 'ollama', surface, component: 'AbovePrompt', requestId: 'search', props })
    await ui.press({ key: 'settings' })
    expect(await ui.find({ key: 'model-search' })).toBeUndefined()
    await ui.press({ key: 'model' })
    const list = await ui.find({ key: 'model-list' })
    expect(list?.props.flexShrink).toBe(0)
    expect(Number(list?.props.rowGap) > 0).toBe(surface === 'desktop')
    await ui.input({ key: 'model-search', text: 'KIMI' })
    expect(writes).toEqual([])
    expect(await ui.find({ key: 'model-search' })).toBeDefined()
    await ui.input({ key: 'model-search', text: 'KIMI pro', kind: 'change' })
    expect((await ui.find({ key: 'model-search' }))?.props.submitLabel).toBe(surface === 'terminal' ? '' : undefined)
    expect(await ui.find({ key: 'model-option-kimi-k3.1-pro:cloud' })).toBeDefined()
    expect(await ui.find({ key: 'model-option-kimi-k3:cloud' })).toBeUndefined()
    expect(writes).toEqual([])
    await ui.input({ key: 'model-search', text: 'no-such-model', kind: 'change' })
    expect(await ui.find({ type: 'Text', text: 'No models found' })).toBeDefined()
    await ui.input({ key: 'model-search', text: 'no-such-model' })
    expect(writes).toEqual([])
    await ui.input({ key: 'model-search', text: 'kimi-k3.1-pro:cloud' })
    expect(values.get('preferences:ui-test:model')).toEqual({ version: 1, value: 'kimi-k3.1-pro:cloud' })
    expect(await ui.find({ key: 'model-search' })).toBeUndefined()
    await ui.press({ key: 'model' })
    expect((await ui.find({ key: 'model-search' }))?.props).toMatchObject({ value: '' })
    expect(await ui.find({ key: 'model-option-glm-5.3:cloud' })).toBeDefined()
    await ui.unmount()
  })
}

test('/ollama opens settings without changing saved preferences or toggling closed', async ($, on) => {
  const { writes, state } = setup(on)
  const result = await $.command.run({ command: 'ollama', args: '' } as Parameters<typeof $.command.run>[0])
  expect(result.text).toBeUndefined()
  expect(state().settingsOpen).toBe(true)
  await $.command.run({ command: 'ollama', args: '' } as Parameters<typeof $.command.run>[0])
  expect(state().settingsOpen).toBe(true)
  expect(writes).toEqual([])
})

test('the context picker saves supported presets per model and restores the reported default', async ($, on) => {
  const f = setup(on, { ...initial, modelWindow: { model: 'first', endpoint: initial.endpoint,
    detected: 200_000, effective: 200_000, maximum: 1_048_576, source: 'parameters' } })
  const requests: string[] = []
  f.http((_, e) => {
    requests.push(e.url)
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(e.url.endsWith('/api/ps')
      ? { models: [] }
      : { capabilities: ['tools'], parameters: 'num_ctx 200000', model_info: { 'test.context_length': 1_048_576 } }) } }
  })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'context-edit', props })
  await ui.press({ key: 'settings' })
  await ui.press({ key: 'advanced' })
  const key = `context-${initial.endpoint}-first`
  expect(await ui.find({ key })).toMatchObject({ type: 'Select', props: { value: 'auto', options: [
    { value: 'auto', label: 'Auto (200K)' }, { value: '65536', label: '64K' }, { value: '131072', label: '128K' }, { value: '200000', label: '200K' },
  ] } })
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
  await ui.press({ key: 'model' })
  await ui.press({ key: 'model-option-second' })
  await ui.press({ key: 'advanced' })
  expect((await ui.find({ key: `context-${initial.endpoint}-second` }))?.props.value).toBe('auto')
  expect(f.values.get(override)).toBe(65_536)
  await ui.unmount()
})

test('Auto detects the running allocation without reading Desktop settings or treating a model maximum as allocated', async ($, on) => {
  const f = setup(on, { ...initial, settingsOpen: true })
  let running = 0
  f.http((_, e) => ({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify(e.url.endsWith('/api/ps')
    ? { models: running ? [{ name: 'first', context_length: running }] : [] }
    : { capabilities: ['tools'], model_info: { 'test.context_length': 262_144 } }) } }))
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'context-auto', props })
  const key = `context-${initial.endpoint}-first`
  await ui.press({ key: 'advanced' })
  expect((await ui.find({ key }))?.props).toMatchObject({ value: 'auto', options: [
    { value: 'auto', label: 'Auto' }, { value: '65536', label: '64K' }, { value: '131072', label: '128K' }, { value: '262144', label: '256K' },
  ] })
  for (const size of [131_072, 65_536]) {
    running = size
    await ui.press({ key: 'advanced' })
    await ui.press({ key: 'advanced' })
    expect((await ui.find({ key }))?.props.value).toBe('auto')
    expect((await ui.find({ key }))?.props.options).toContainEqual({ value: 'auto', label: `Auto (${size / 1024}K)` })
    expect(f.state().modelWindow?.effective).toBe(size)
  }
  expect(f.processes).toEqual([])
  expect(f.writes).toEqual([])
  await ui.unmount()
})

test('a supported nonpreset model default can be selected below a larger running allocation', async ($, on) => {
  const f = setup(on, { ...initial, settingsOpen: true })
  f.http((_, e) => ({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify(e.url.endsWith('/api/ps')
    ? { models: [{ name: 'first', context_length: 262_144 }] }
    : { capabilities: ['tools'], parameters: 'num_ctx 200000', model_info: { 'test.context_length': 262_144 } }) } }))
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'context-declared', props })
  await ui.press({ key: 'advanced' })
  const key = `context-${initial.endpoint}-first`
  expect((await ui.find({ key }))?.props.value).toBe('auto')
  expect((await ui.find({ key }))?.props.options).toContainEqual({ value: '200000', label: '200K' })
  await ui.select({ key, value: '200000' })
  expect(f.values.get(`context-override-v1:${encodeURIComponent(JSON.stringify([initial.endpoint, 'first']))}`)).toBe(200_000)
  await ui.unmount()
})

test('the context picker lists all five presets at 1M and retains an existing custom limit', async ($, on) => {
  const f = setup(on, { ...initial, settingsOpen: true, openMenu: { key: 'advanced' },
    modelWindow: { model: 'first', endpoint: initial.endpoint, detected: 1_048_576, defaultContext: 1_048_576, maximum: 1_048_576,
      effective: 197_117, override: 197_117, source: 'manual' } })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'context-presets', props })
  expect(await ui.find({ key: `context-${initial.endpoint}-first` })).toMatchObject({ type: 'Select', props: { value: '197117', options: [
    { value: 'auto', label: 'Auto (1M)' }, { value: '65536', label: '64K' }, { value: '131072', label: '128K' }, { value: '197117', label: '197,117' },
    { value: '262144', label: '256K' }, { value: '524288', label: '512K' }, { value: '1048576', label: '1M' },
  ] } })
  // A smaller reported capacity caps the effective window without erasing the saved limit.
  Object.assign(f.state().modelWindow!, { detected: 131_072, effective: 131_072 })
  await ui.redraw(props)
  expect((await ui.find({ key: `context-${initial.endpoint}-first` }))?.props.options).toContainEqual({
    value: '197117', label: '197,117 (using 128K)',
  })
  expect(f.writes).toEqual([])
  await ui.unmount()
})

test('a saved limit equal to the current default can be released', async ($, on) => {
  const f = setup(on, { ...initial, settingsOpen: true, openMenu: { key: 'advanced' },
    modelWindow: { model: 'first', endpoint: initial.endpoint, detected: 65_536, defaultContext: 65_536, effective: 65_536, override: 65_536, source: 'manual' } })
  const override = `context-override-v1:${encodeURIComponent(JSON.stringify([initial.endpoint, 'first']))}`
  f.http((_, e) => ({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify(e.url.endsWith('/api/ps')
    ? { models: [] } : { capabilities: ['tools'], parameters: 'num_ctx 65536' }) } }))
  const key = `context-${initial.endpoint}-first`
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'context-pinned', props })
  expect((await ui.find({ key }))?.props).toMatchObject({ value: '65536', options: [
    { value: 'auto', label: 'Auto (64K)' }, { value: '65536', label: '64K' },
  ] })
  await ui.select({ key, value: 'auto' })
  expect(f.values.has(override)).toBe(false)
  expect((await ui.find({ key }))?.props.value).toBe('auto')
  await ui.unmount()
})

for (const surface of ['desktop', 'terminal'] as const) {
  test(`${surface}: the compact control keeps its modes and ignores old reporting preferences`, async ($, on) => {
    const fixture = setup(on)
    fixture.values.set('show-response-speed', true)
    on('session.model', () => ({ value: 'claude-opus-5-5' }))
    on('settings.read', () => ({ value: {} }))
    const ui = await $.ui.mount({ plugin: 'ollama', surface, component: 'AbovePrompt', requestId: 'compact-identity', props })
    expect(await ui.find({ type: 'Text', text: 'First' })).toBeDefined()
    expect(await ui.find({ key: 'summary-speed' })).toBeUndefined()
    expect(await ui.find({ key: 'subagents-toggle' })).toBeUndefined()
    expect(fixture.reads).not.toContain('show-response-speed')
    expect(await ui.find({ key: 'enabled' })).toBeUndefined()
    if (surface === 'desktop') {
      expect((await ui.find({ key: 'compact-mode' }))?.props).toMatchObject({ label: '', value: 'full', options: expectedModes })
      await ui.select({ key: 'compact-mode', value: 'subagent' })
    }
    else {
      expect((await ui.find({ key: 'compact-mode' }))?.props.label).toBe('Full ▾')
      await ui.press({ key: 'compact-mode' })
      const choices = (await ui.findAll({ type: 'Button' })).filter(button => button.key?.startsWith('compact-mode-option-'))
      expect(choices.map(button => button.text.trim())).toEqual(['✓ Full', 'Subagents', 'Off'])
      await ui.press({ key: 'compact-mode-option-subagent' })
    }
    expect((await ui.find({ key: 'compact-mode' }))?.props.label).toBe(surface === 'desktop' ? '' : 'Subagents ▾')
    expect(fixture.state().preferences.enabled).toBe(true)
    expect(fixture.state().preferences.model).toBe('first')
    expect((await ui.find({ type: 'Text', text: 'Opus 5.5' }))?.text).toBe('Opus 5.5')
    expect(await ui.find({ type: 'Text', text: 'tok/s' })).toBeUndefined()
    await ui.press({ key: 'settings' })
    expect((await ui.find({ key: 'compact-mode' }))?.props.label).toBe(surface === 'desktop' ? '' : 'Subagents ▾')
    if (surface === 'desktop') await ui.select({ key: 'compact-mode', value: 'never' })
    else { await ui.press({ key: 'compact-mode' }); await ui.press({ key: 'compact-mode-option-never' }) }
    expect(await ui.find({ type: 'Text', text: 'Opus 5.5' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: 'tok/s' })).toBeUndefined()
    await ui.unmount()
  })
}

test('/ollama model selects one model independently of routing', async ($, on) => {
  const fixture = setup(on)
  const command = (args: string) => $.command.run({ command: 'ollama', args } as Parameters<typeof $.command.run>[0])
  for (const mode of ['full', 'subagent']) {
    const rejected = await command(`${mode} second`)
    expect(rejected.exitCode).toBe(1)
    expect(rejected.text).toContain('/ollama model MODEL')
  }
  expect(fixture.writes).toEqual([])
  expect((await command('status')).text).toBe('Ollama · Full · first')
  await command('off')
  expect((await command('model second')).text).toBe('Ollama model · second')
  expect(fixture.state().preferences).toEqual({ ...initial.preferences, model: 'second', enabled: false })
  expect((await command('subagent')).text).toBe('Ollama · Subagents · second')
  await command('model first')
  expect((await command('status')).text).toBe('Ollama · Subagents · first')
  expect((await command('full')).text).toBe('Ollama · Full · first')
})

test('/ollama model opens the shared picker without changing the mode', async ($, on) => {
  const fixture = setup(on, { ...initial, preferences: { ...initial.preferences, enabled: false } })
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'model-command', props })
  const result = await $.command.run({ command: 'ollama', args: 'model' } as Parameters<typeof $.command.run>[0])
  expect(result.text).toBeUndefined()
  expect(fixture.state().settingsOpen).toBe(true)
  expect(await ui.find({ key: 'model-option-second' })).toBeDefined()
  await ui.press({ key: 'model-option-second' })
  expect(fixture.state().preferences).toEqual({ ...initial.preferences, model: 'second', enabled: false })
  await ui.unmount()
})

test('Desktop mode commands update the controls quietly and status still reports the mode', async ($, on) => {
  const fixture = setup(on, initial, 'claude-desktop')
  const run = (args: string) => $.command.run({
    command: 'ollama', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 },
  })
  expect((await run('off')).text).toBeUndefined()
  expect(fixture.state().preferences.enabled).toBe(false)
  expect((await run('status')).text).toBe('Ollama off · Claude runs this chat and its subagents.')
  expect((await run('model second')).text).toBeUndefined()
  expect(fixture.state().preferences).toMatchObject({ enabled: false, model: 'second' })
  expect((await run('full')).text).toBeUndefined()
  expect(fixture.state().preferences.enabled).toBe(true)
})

test('a chat with an old switch failure opens with its saved Ollama model', async ($, on) => {
  const notice = 'The model switch did not finish. Choose a model with /model or select the use setting again to retry.'
  const legacyView = { ...initial, owner: 'ui-test', selection: { target: 'first', current: '', status: 'failed' }, notice }
  setup(on, legacyView)
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'terminal', component: 'AbovePrompt', requestId: 'previous-switch', props })
  expect(await ui.find({ type: 'Text', text: 'First' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: notice })).toBeUndefined()
  expect(await ui.find({ key: 'retry-switch' })).toBeUndefined()
  await ui.unmount()
})

test('switching to Subagents displays the native effort before the first request', async ($, on) => {
  setup(on)
  let effort = 'xhigh'
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('settings.read', (_, e) => ({ value: e.source === 'flag' ? { effortLevel: effort } : {} }))
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'native-effort', props })
  expect(await ui.find({ type: 'Text', text: 'High' })).toBeDefined()
  await ui.select({ key: 'compact-mode', value: 'subagent' })
  expect(await ui.find({ type: 'Text', text: 'Opus 5.5' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Extra' })).toBeDefined()
  effort = 'medium'
  await ui.redraw(props)
  expect(await ui.find({ type: 'Text', text: 'Medium' })).toBeDefined()
  await ui.select({ key: 'compact-mode', value: 'never' })
  expect(await ui.find({ type: 'Text', text: 'Medium' })).toBeUndefined()
  await ui.unmount()
})

test('Desktop reads only the launch effort of the current chat and model', async () => {
  const hostId = 'local_11111111-1111-4111-8111-111111111111'
  const account = '22222222-2222-4222-8222-222222222222'
  const org = '33333333-3333-4333-8333-333333333333'
  const model = 'claude-opus-5-5'
  const env: Record<string, string> = { CLAUDE_CODE_HOST_SESSION_ID: hostId, CLAUDE_CODE_ACCOUNT_UUID: account,
    CLAUDE_CODE_ORGANIZATION_UUID: org, LOCALAPPDATA: 'C:/fixture' }
  let header = JSON.stringify({ sessionId: hostId, nested: { effort: 'high' }, effort: 'xhigh', model, data: 'x'.repeat(10000) })
  const reads: string[] = []
  const host = {
    env: { get: async (key: string) => env[key] },
    settings: { read: async () => ({}) },
    session: { info: async () => ({ platform: 'windows' }) },
    fs: { read: async (path: string, options: { length: number }) => {
      reads.push(path)
      expect(options.length).toBe(8192)
      return header.slice(0, options.length)
    } },
  } as unknown as EngineInterface
  const read = (name: string) => desktopEffort(host, name)
  expect(await read(model)).toBe('xhigh')
  expect(reads).toEqual([`C:/fixture/Claude-Data/claude_pzs8sxrjxfjjc/claude-code-sessions/${account}/${org}/${hostId}.json`])
  expect(await read('claude-sonnet-4-6')).toBeUndefined()
  header = JSON.stringify({ model, effort: 'high', sessionId: hostId, data: 'x'.repeat(10000) })
  expect(await read(model)).toBe('high')
  header = JSON.stringify({ sessionId: hostId, model, nested: { effort: 'max' } })
  expect(await read(model)).toBeUndefined()
  header = JSON.stringify({ sessionId: 'another-chat', model, effort: 'high' })
  expect(await read(model)).toBeUndefined()
  env.CLAUDE_CODE_HOST_SESSION_ID = '../another-chat'
  const before = reads.length
  expect(await read(model)).toBeUndefined()
  expect(reads).toHaveLength(before)
})

test('Subagents shows the current session selection before a turn even with an older fallback saved', async ($, on) => {
  const f = setup(on, { ...initial, preferences: { ...initial.preferences, mode: 'subagent' } })
  f.values.set('native-model-v1:ui-test', 'claude-sonnet-4-6')
  let selectedModel = 'deepseek-v4.1-flash:cloud'
  on('session.model', () => ({ value: selectedModel }))
  on('settings.read', () => ({ value: {} }))
  const ui = await $.ui.mount({ plugin: 'ollama', surface: 'desktop', component: 'AbovePrompt', requestId: 'native-model-label', props })
  expect((await ui.find({ type: 'Text', text: 'DeepSeek v4.1 Flash' }))?.text).toBe('DeepSeek v4.1 Flash')

  selectedModel = 'default'
  await ui.redraw(props)
  expect((await ui.find({ type: 'Text', text: 'Claude' }))?.text).toBe('Claude')
  expect(f.writes).toEqual([])
  await ui.unmount()
})

for (const surface of ['desktop', 'terminal'] as const) {
  test(`${surface}: narrow settings keep the close button and primary controls visible`, async ($, on) => {
    const failure = 'Ollama request failed. Choose another model and try again.'
    const f = setup(on, { ...initial, notice: failure, preferences: { ...initial.preferences, mode: 'subagent' } })
    on('session.model', () => ({ value: 'claude-opus-5-5' }))
    on('settings.read', () => ({ value: {} }))
    on('config.set', (_, e) => ({ value: e.value }))
    const ui = await $.ui.mount({ plugin: 'ollama', surface, component: 'AbovePrompt', requestId: `narrow-settings-${surface}`,
      props: { ...props, maxRows: 10, bodyColumns: 60 } })
    expect(await ui.find({ type: 'Text', text: 'Opus 5.5' })).toBeDefined()
    expect(await ui.find({ key: 'summary-speed' })).toBeUndefined()
    const openButton = await ui.find({ key: 'settings' })
    expect(String(openButton?.props.label).trim()).toBe('Open Ollama settings')
    expect(openButton?.props).toMatchObject({ plain: true, dimColor: true })
    if (surface === 'desktop') {
      expect((await ui.find({ type: 'Text', text: '⋯' }))?.props.dimColor).toBe(true)
      const control = await ui.find({ key: 'settings-control' })
      expect(control?.children[0]).toMatchObject({ props: { width: 3.75 }, children: [{ type: 'Text' }] })
      expect(control?.children[1]).toMatchObject({
        props: { width: 3.75, marginLeft: -3.75, overflow: 'visible' }, children: [{ type: 'Button', props: { key: 'settings' } }],
      })
    } else {
      expect(openButton?.text).toBe('⋯')
    }
    await ui.press({ key: 'settings' })
    const expandedButton = await ui.find({ key: 'settings' })
    expect(String(expandedButton?.props.label).trim()).toBe('Close Ollama settings')
    if (surface === 'desktop') {
      expect(await ui.find({ type: 'Text', text: '✕' })).toBeDefined()
    } else {
      expect(expandedButton?.text).toBe('×')
    }
    expect(expandedButton?.props.role).toBeUndefined()
    expect(await ui.find({ key: 'compact-mode' })).toBeDefined()
    expect(await ui.find({ key: 'endpoint' })).toBeUndefined()
    expect(await ui.find({ key: 'ollama-usage' })).toBeUndefined()
    await ui.press({ key: 'model' })
    expect(await ui.find({ key: 'compact-mode' })).toBeDefined()
    expect(String((await ui.find({ key: 'settings' }))?.props.label).trim()).toBe('Close Ollama settings')
    expect(f.state().notice).toBe(failure)
    expect(await ui.find({ type: 'Text', text: failure })).toBeDefined()
    await ui.press({ key: 'model' })
    expect(String((await ui.find({ key: 'advanced' }))?.props.label).trim()).toBe(surface === 'desktop' ? 'Advanced' : 'Advanced ˅')
    await ui.press({ key: 'advanced' })
    expect(String((await ui.find({ key: 'advanced' }))?.props.label).trim()).toBe(surface === 'desktop' ? 'Advanced' : 'Advanced ˄')
    expect(await ui.find({ key: 'endpoint' })).toBeDefined()
    expect(await ui.find({ key: 'ollama-usage' })).toBeUndefined()
    await ui.press({ key: 'settings' })
    expect(await ui.find({ key: 'settings-panel' })).toBeUndefined()
    expect(await ui.find({ key: 'settings' })).toEqual(openButton)
    expect(f.state().notice).toBe(failure)
    expect(await ui.find({ type: 'Text', text: failure })).toBeDefined()
    expect(f.writes.filter(key => key.startsWith('preferences:') || key === 'preference-defaults-v1')).toEqual([])
    await ui.unmount()
  })
}
