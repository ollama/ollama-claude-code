import { expect, test } from 'claude-code/testing'
import type { EngineInterface, Hook, TurnUsage } from 'claude-code'
import { savePreference, type Preferences } from '../hooks/settings'
import { executionCompact, executionComplete, executionFetch, executionSpawn, executionStep, forgetChat, moveLegacyTemplates, recordResponse } from '../hooks/execution'
import { readView, updateView } from '../hooks/runtime'
import { flushTemplates, loadTemplate } from '../hooks/templates'
import { readActivity, resetActivity } from '../hooks/activity'

// Direct hook fixtures exercise the local routing decisions. They do not claim
// to simulate native transport, permissions or the host's streaming reader.
type FetchInput = Parameters<Hook<'http.fetch'>>[1]
type FetchNext = Parameters<Hook<'http.fetch'>>[2]
const ok = { value: { status: 200, ok: true, headers: {}, text: '{}' } }
let sequence = 0
function fixture(mode: Preferences['mode'] = 'full', reporting = false) {
  const id = `execution-${++sequence}`
  let sessionId = id
  let sessionModel = 'claude-native'
  const preferences: Preferences = { enabled: true, mode, model: 'ollama-model' }
  const stored = new Map<string, unknown>([[`preferences:${id}`, { version: 1, value: preferences }]])
  const states = new Map<string, { value: unknown; version: number }>()
  const logs: { text: string; to: string }[] = []
  const files = new Map<string, string>()
  const writes: string[] = []
  const store = {
    get: async (key: string) => stored.get(key),
    set: async (key: string, value: unknown) => { stored.set(key, value) },
    keys: async () => [...stored.keys()],
    delete: async (key: string) => { stored.delete(key) },
  }
  const engine = {
    ui: { log: (text: string, options?: { to?: string }) => logs.push({ text, to: options?.to ?? 'transcript' }) },
    session: { id: async () => sessionId, model: async () => sessionModel, messages: async () => [{ role: 'user', content: 'hello' }, { role: 'assistant', content: [{ type: 'text', text: 'previous reply' }] }] },
    store,
    fs: {
      write: async (path: string, text: string) => { writes.push(path); files.set(path, text) },
      read: async (path: string) => { const text = files.get(path); if (text === undefined) throw new Error(`ENOENT: ${path}`); return text },
    },
    process: { hookEnv: async () => ({ CLAUDE_PLUGIN_DATA: '/plugin-data' }) },
    env: { get: async () => undefined },
    settings: { read: async () => ({}) },
    state: {
      get: async (ref: { key: string }) => states.get(ref.key) ?? { value: ref.key === 'view' ? { shape: 'view-v2', value: { preferences, models: [], connected: true, endpoint: '', settingsOpen: false, notice: '' } } : undefined, version: 0 },
      set: async (ref: { key: string }, value: unknown) => {
        if (!reporting) throw new Error('Optional UI unavailable')
        const version = (states.get(ref.key)?.version ?? 0) + 1
        states.set(ref.key, { value, version })
        return { isSet: true, version }
      },
    },
    http: { fetch: async () => ({ status: 200, ok: true, text: JSON.stringify({ capabilities: ['tools'] }), headers: {} }) },
  } as unknown as EngineInterface
  const controller = new AbortController()
  const sent: FetchInput[] = []
  const transport = Object.assign(async (input: FetchInput) => { sent.push(input); return ok }, {
    signal: controller.signal, origin: { plugin: 'engine', tier: 'core' },
  }) as unknown as FetchNext
  const request = (model: string, agentId?: string): FetchInput => ({
    url: 'https://api.anthropic.com/v1/messages',
    init: { method: 'POST', headers: { authorization: 'native-secret', 'x-api-key': 'native-key', ...(agentId ? { 'x-claude-code-agent-id': agentId } : {}) }, body: JSON.stringify({ model, system: [{ type: 'text', text: 'x-anthropic-billing-header: test' }], messages: [{ role: 'user', content: 'hello' }], tools: [{ type: 'custom', name: 'Read', input_schema: {} }] }) },
  })
  async function step(turnId: string, nativeModel: string, action: (model: string) => Promise<void>, agentId?: string, index = 0, usage?: TurnUsage) {
    const downstream = async function* (e: { model: string }) {
      await action(e.model)
      yield { kind: 'text', index: 0, text: 'done' }
      return { turnId, index, answer: 'done', toolUses: [], stopReason: 'end_turn' as const, usage }
    }
    const stream = executionStep(engine, { turnId, index, model: nativeModel, messageCount: 1, ...(agentId ? { agentId } : {}) }, downstream as unknown as Parameters<Hook<'turn.step'>>[2])
    for await (const _chunk of stream) { /* drain */ }
  }
  // The template file this chat loop's index entry names, parsed.
  function savedTemplate(loop = 'main'): Record<string, unknown> | undefined {
    const index = (stored.get('request-template-index-v1') ?? []) as { key: string; slot: number }[]
    const slot = index.find(entry => entry.key === JSON.stringify([sessionId, loop]))?.slot
    const text = slot === undefined ? undefined : files.get(`/plugin-data/request-templates/${slot}.json`)
    return text === undefined ? undefined : JSON.parse(text)
  }
  return { id, engine, preferences, store, stored, files, writes, savedTemplate, controller, sent, transport, request, step, logs, setSessionId: (value: string) => { sessionId = value }, setSessionModel: (value: string) => { sessionModel = value } }
}

test('Ollama totals combine completed main and subagent requests, include cached input, and exclude native fallback', async () => {
  const f = fixture('full', true)
  const usage = { model: 'ollama-model', input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 25, output_tokens: 9 }
  await f.step(f.id, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), f.transport) }, undefined, 0, usage)
  await f.step(f.id, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), f.transport) }, undefined, 1,
    { ...usage, input_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })
  expect((await readActivity(f.engine)).ollama).toEqual({ requests: 2, inputTokens: 215, outputTokens: 18 })

  f.preferences.mode = 'subagent'
  const agentId = `${f.id}-worker`
  await executionSpawn(f.engine, { parentModel: 'claude-native', prompt: 'Work', description: 'Work', subagentType: 'Explore' } as Parameters<Hook<'agent.spawn'>>[1],
    (async () => ({ agentId, model: 'claude-native' })) as unknown as Parameters<Hook<'agent.spawn'>>[2])
  await f.step(`${f.id}-child`, 'claude-native', async model => { await executionFetch(f.engine, f.request(model, agentId), f.transport) }, agentId, 0,
    { ...usage, model: 'ollama-model', input_tokens: 20, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 })
  await f.step(`${f.id}-native`, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), f.transport) }, undefined, 0, usage)

  f.preferences.mode = 'full'
  const fallback = Object.assign(async (e: FetchInput) => e.url.startsWith('https://api.anthropic.com') ? ok : { value: { ...ok.value, status: 503, ok: false } },
    { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  await f.step(`${f.id}-fallback`, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), fallback) }, undefined, 0, usage)
  expect((await readActivity(f.engine)).ollama).toEqual({ requests: 3, inputTokens: 245, outputTokens: 27 })
  await resetActivity(f.engine, f.id)
  expect((await readActivity(f.engine)).ollama).toBeUndefined()
})

test('routed main activity uses the Ollama model default even when Claude requests a different effort', async () => {
  const f = fixture('full', true)
  f.engine.http.fetch = async () => ({ status: 200, ok: true, headers: {}, text: JSON.stringify({ capabilities: ['tools'], thinking: { values: ['low', 'max'], default: 'max' } }) })
  const turnId = f.id
  const next = async function* (e: { model: string }) {
    await executionFetch(f.engine, f.request(e.model), f.transport)
    yield { kind: 'text', index: 0, text: 'done' }
    return { turnId, index: 0, answer: 'done', toolUses: [], stopReason: 'end_turn' }
  }
  const stream = executionStep(f.engine, { turnId, index: 0, model: 'claude-native', effort: 'medium', messageCount: 1 }, next as unknown as Parameters<Hook<'turn.step'>>[2])
  for await (const _chunk of stream) { /* drain */ }
  expect((await readActivity(f.engine)).main?.effort).toBe('max')
})

test('Full preserves the host step and applies Ollama model and effort to its HTTP request', async () => {
  const f = fixture('full', true)
  f.preferences.fullEffort = 'low'
  f.engine.http.fetch = async () => ({ ...ok.value, text: JSON.stringify({ capabilities: ['tools'], thinking: { values: ['low', 'max'] } }) })
  const step = { turnId: f.id, index: 0, model: 'claude-opus-5-5', effort: 'max' as const, messageCount: 1 }
  const next = async function* (input: typeof step) {
    expect(input).toEqual(step)
    await executionFetch(f.engine, f.request(input.model), f.transport)
    yield { kind: 'text', index: 0, text: 'done' }
    return { turnId: f.id, index: 0, answer: 'done', toolUses: [], stopReason: 'end_turn' as const }
  }
  const stream = executionStep(f.engine, step, next as unknown as Parameters<Hook<'turn.step'>>[2])
  for await (const _chunk of stream) { /* drain */ }
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')
  expect(JSON.parse(String(f.sent[0]?.init?.body))).toMatchObject({ model: 'ollama-model', output_config: { effort: 'low' } })
  expect((await readActivity(f.engine)).main).toMatchObject({ model: 'ollama-model', effort: 'low' })
})

test('a thinking-only Ollama response counts its reported output once in both tok/s and chat totals', async () => {
  const f = fixture('full', true)
  let now = 0
  const engine = { ...f.engine, clock: { ...f.engine.clock, now: async () => now } }
  const turnId = f.id
  const usage: TurnUsage = { model: 'ollama-model', input_tokens: 42, output_tokens: 16, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  const next = async function* (e: { model: string }) {
    await executionFetch(engine, f.request(e.model), f.transport)
    now = 10000
    yield { kind: 'engine', ref: 1 }
    yield { kind: 'text', index: 0, text: '' }
    now += 3000
    yield { kind: 'thinking', index: 0, text: 'Working it out' }
    now += 2000
    yield { kind: 'stop', stopReason: 'max_tokens', usage }
    return { turnId, index: 0, answer: '', toolUses: [], stopReason: 'max_tokens', usage }
  }
  const stream = executionStep(engine, { turnId, index: 0, model: 'claude-native', messageCount: 1 }, next as unknown as Parameters<Hook<'turn.step'>>[2])
  for await (const _chunk of stream) { /* drain */ }
  const activity = await readActivity(engine)
  expect(activity.main).toMatchObject({ tokens: 16, tokensPerSecond: 8 })
  expect(activity.ollama).toEqual({ requests: 1, inputTokens: 42, outputTokens: 16 })
})

test('interrupted responses do not count as completed requests and missing usage never becomes a zero-token total', async () => {
  const f = fixture('full', true)
  const transport = Object.assign(async () => ({ value: { ...ok.value, headers: { 'X-Request-ID': 'interrupted-request' }, text: '', isStreaming: true as const } }),
    { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  const error = new Error('Interrupted stream')
  let caught: unknown
  try {
    await f.step(f.id, 'claude-native', async model => {
      await executionFetch(f.engine, f.request(model), transport)
      throw error
    })
  } catch (failure) { caught = failure }
  expect(caught).toBe(error)
  expect(JSON.parse(f.logs.find(log => log.to === 'debug')!.text.replace('Ollama failure: ', ''))).toEqual({ requestId: 'interrupted-request', responseBody: null })
  expect((await readActivity(f.engine)).ollama).toBeUndefined()
  await f.step(`${f.id}-missing`, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
  expect((await readActivity(f.engine)).ollama).toEqual({ requests: 1, inputTokens: undefined, outputTokens: undefined })
})

test('HTTP failures stop routed requests, retain Ollama selection, and never replay on Claude', async () => {
  for (const status of [429, 503]) {
    const f = fixture()
    const next = Object.assign(async (e: FetchInput) => {
      f.sent.push(e)
      return { value: { ...ok.value, status, ok: false, text: 'secret response body' } }
    }, { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
    await f.step(f.id, 'claude-original', async model => {
      const result = await executionFetch(f.engine, f.request(model), next)
      expect(result.deny?.includes(`HTTP ${status}`)).toBe(true)
      expect(result.deny?.includes('/model')).toBe(true)
      const retry = await executionFetch(f.engine, f.request('claude-original'), next)
      expect(retry).toEqual(result)
    })
    await f.step(f.id, 'claude-original', async model => {
      expect(model).toBe('claude-original')
      expect((await executionFetch(f.engine, f.request(model), next)).deny?.includes('/model')).toBe(true)
    }, undefined, 1)
    expect(f.sent.length).toBe(1)
    expect(f.sent[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')
    expect(f.sent[0]?.init?.headers?.authorization).toBe(undefined)
    expect(f.sent[0]?.init?.headers?.['x-api-key']).toBe(undefined)
    // A fresh turn captures an explicit model change without inheriting failure.
    f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, enabled: false } })
    await f.step(`${f.id}-changed`, 'claude-new', async model => {
      expect(model).toBe('claude-new')
      await executionFetch(f.engine, f.request(model), f.transport)
    })
    expect(f.sent[1]?.url).toBe('https://api.anthropic.com/v1/messages')
  }
})

test('aborted transport never starts a native fallback', async () => {
  const f = fixture()
  const next = Object.assign(async (e: FetchInput) => { f.sent.push(e); f.controller.abort(); throw new Error('aborted') }, { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  let failed = false
  try { await f.step(f.id, 'claude-original', async model => { await executionFetch(f.engine, f.request(model), next) }) } catch { failed = true }
  expect(failed).toBe(true)
  expect(f.sent.length).toBe(1)
})

test('an accepted stream is returned once even when optional reporting fails', async () => {
  const f = fixture()
  const next = Object.assign(async (e: FetchInput) => { f.sent.push(e); return { value: { ...ok.value, isStreaming: true as const } } }, { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  await f.step(f.id, 'claude-original', async model => { await executionFetch(f.engine, f.request(model), next) })
  expect(f.sent.length).toBe(1)
})

test('Subagents keeps main native and a worker snapshot survives parent completion', async () => {
  const f = fixture('subagent')
  await f.step(f.id, 'claude-main', async model => { expect(model).toBe('claude-main') })
  const spawn = { model: 'claude-worker', agentId: `${f.id}-worker` }
  await executionSpawn(f.engine, { model: 'claude-worker', parentModel: 'claude-main', prompt: 'task', description: 'task', subagentType: 'Explore', tool_use_id: 'tool', provider: { plugin: 'engine', tier: 'core' } } as Parameters<Hook<'agent.spawn'>>[1], (async () => spawn) as unknown as Parameters<Hook<'agent.spawn'>>[2])
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, enabled: false } })
  await executionComplete(f.engine, { turnId: f.id } as Parameters<Hook<'turn.complete'>>[1], (async () => ({})) as unknown as Parameters<Hook<'turn.complete'>>[2])
  await f.step(`${f.id}-child`, 'claude-worker', async model => {
    expect(model).toBe('claude-worker')
    await executionFetch(f.engine, f.request(model, spawn.agentId), f.transport)
  }, spawn.agentId)
  expect(JSON.parse(String(f.sent[0]?.init?.body)).model).toBe('ollama-model')
})

for (const mode of ['full', 'subagent'] as const) {
  test(`${mode}: a completed Agent resumes on Ollama without rewriting its spawn`, async () => {
    const f = fixture(mode)
    const agentId = `${f.id}-resumed`
    const spawn = { parentModel: 'claude-native', prompt: 'Work', description: 'Work', subagentType: 'Explore' } as Parameters<Hook<'agent.spawn'>>[1]
    const start = (async (input: typeof spawn) => {
      expect(input).toEqual(spawn)
      return { agentId, model: 'claude-native' }
    }) as unknown as Parameters<Hook<'agent.spawn'>>[2]
    await executionSpawn(f.engine, spawn, start)
    await f.step(`${f.id}-first`, 'claude-native', async model => {
      expect(model).toBe('claude-native')
      await executionFetch(f.engine, f.request(model, agentId), f.transport)
    }, agentId)
    await executionComplete(f.engine, { agentId, turnId: `${f.id}-first`, answer: 'done', durationMs: 1, isAborted: false, reason: 'answer' },
      (async () => ({ text: 'done' })) as unknown as Parameters<Hook<'turn.complete'>>[2])
    const resume = { ...spawn, prompt: 'Continue', resume: { agentId } }
    let resumed: typeof spawn | undefined
    await executionSpawn(f.engine, resume, (async (e: typeof spawn) => {
      resumed = e
      return { agentId, model: 'claude-native' }
    }) as unknown as Parameters<Hook<'agent.spawn'>>[2])
    expect(resumed).toEqual(resume)
    await f.step(`${f.id}-resumed-turn`, 'claude-native', async model => {
      expect(model).toBe('claude-native')
      await executionFetch(f.engine, f.request(model, agentId), f.transport)
    }, agentId)
    expect(f.sent[1]?.url).toBe('http://127.0.0.1:11434/v1/messages')
    expect(f.sent.map(request => JSON.parse(String(request.init?.body)).model)).toEqual(['ollama-model', 'ollama-model'])
  })
}

function forkRequest(f: ReturnType<typeof fixture>, model: string): FetchInput {
  const request = f.request(model)
  return { ...request, init: { ...request.init, headers: { ...request.init?.headers, 'x-claude-code-agent-type': 'general-purpose' } } }
}

for (const mode of ['full', 'subagent'] as const) {
  test(`${mode}: a forked skill with no agent.spawn or agent id header routes its steps to Ollama`, async () => {
    const f = fixture(mode, true)
    const agentId = `${f.id}-forked-skill`
    Object.assign(f.engine, { agent: { list: async () => [{ id: agentId, description: '/code-review  https://github.com/org/repo/pull/1' }] } })
    for (const index of [0, 1]) {
      await f.step(`${f.id}-fork`, 'claude-native', async model => {
        expect(model).toBe('claude-native')
        expect((await executionFetch(f.engine, forkRequest(f, model), f.transport)).deny).toBeUndefined()
      }, agentId, index)
    }
    expect(f.sent.map(request => request.url)).toEqual(['http://127.0.0.1:11434/v1/messages', 'http://127.0.0.1:11434/v1/messages'])
    expect(f.sent.map(request => JSON.parse(String(request.init?.body)).model)).toEqual(['ollama-model', 'ollama-model'])
    expect((await readActivity(f.engine)).subagents).toMatchObject([{ id: agentId, task: '/code-review https://github.com/org/repo/pull/1', running: true }])

    await executionComplete(f.engine, { agentId, turnId: `${f.id}-fork`, answer: 'done', durationMs: 1, isAborted: false, reason: 'answer' },
      (async () => ({ text: 'done' })) as unknown as Parameters<Hook<'turn.complete'>>[2])
    expect((await readActivity(f.engine)).subagents).toMatchObject([{ id: agentId, running: false, failed: false }])
    await executionFetch(f.engine, forkRequest(f, 'claude-native'), f.transport)
    expect(JSON.parse(String(f.sent[2]?.init?.body)).model).toBe('claude-native')
    await resetActivity(f.engine, f.id)
  })
}

test('a main request during a forked skill step keeps the main run', async () => {
  const f = fixture('subagent')
  const agentId = `${f.id}-forked-skill`
  await f.step(`${f.id}-fork`, 'claude-native', async forkModel => {
    await f.step(`${f.id}-main`, 'claude-native', async mainModel => {
      await executionFetch(f.engine, f.request(mainModel), f.transport)
      await executionFetch(f.engine, forkRequest(f, forkModel), f.transport)
    })
  }, agentId)
  expect(f.sent.map(request => [request.url, JSON.parse(String(request.init?.body)).model])).toEqual([
    ['https://api.anthropic.com/v1/messages', 'claude-native'],
    ['http://127.0.0.1:11434/v1/messages', 'ollama-model'],
  ])
})

test('two forked skills in flight leave their requests unrouted', async () => {
  const f = fixture('full')
  await f.step(`${f.id}-first`, 'claude-native', async () => {
    await f.step(`${f.id}-second`, 'claude-native', async model => {
      await executionFetch(f.engine, forkRequest(f, model), f.transport)
    }, `${f.id}-second-fork`)
  }, `${f.id}-first-fork`)
  expect(f.sent.map(request => [request.url, JSON.parse(String(request.init?.body)).model])).toEqual([['https://api.anthropic.com/v1/messages', 'claude-native']])
})

test('resuming an active worker retains its captured settings until completion', async () => {
  const f = fixture('subagent')
  const agentId = `${f.id}-active`
  const spawn = { parentModel: 'claude-native', prompt: 'Work', description: 'Work', subagentType: 'Explore' } as Parameters<Hook<'agent.spawn'>>[1]
  const start = (async () => ({ agentId, model: 'claude-native' })) as unknown as Parameters<Hook<'agent.spawn'>>[2]
  await executionSpawn(f.engine, spawn, start)
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, enabled: false } })
  await executionSpawn(f.engine, { ...spawn, resume: { agentId } }, start)
  await f.step(`${f.id}-active-turn`, 'claude-native', async model => {
    expect(model).toBe('claude-native')
    await executionFetch(f.engine, f.request(model, agentId), f.transport)
  }, agentId)
  await executionComplete(f.engine, { agentId, turnId: `${f.id}-active-turn`, answer: 'done', durationMs: 1, isAborted: false, reason: 'answer' },
    (async () => ({ text: 'done' })) as unknown as Parameters<Hook<'turn.complete'>>[2])
  await executionSpawn(f.engine, { ...spawn, resume: { agentId } }, start)
  await f.step(`${f.id}-next-turn`, 'claude-native', async model => {
    expect(model).toBe('claude-native')
    await executionFetch(f.engine, f.request(model, agentId), f.transport)
  }, agentId)
  expect(f.sent.map(request => JSON.parse(String(request.init?.body)).model)).toEqual(['ollama-model', 'claude-native'])
})

test('a live worker whose turn failed starts its next turn with current settings', async () => {
  const f = fixture('subagent')
  const agentId = `${f.id}-worker`
  await executionSpawn(f.engine, { parentModel: 'claude-native', prompt: 'Work', description: 'Work', subagentType: 'Explore' } as Parameters<Hook<'agent.spawn'>>[1],
    (async () => ({ agentId, model: 'claude-native' })) as unknown as Parameters<Hook<'agent.spawn'>>[2])
  const unavailable = Object.assign(async (e: FetchInput) => { f.sent.push(e); return { value: { ...ok.value, status: 503, ok: false } } },
    { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  await f.step(`${f.id}-failed`, 'claude-native', async model => {
    expect((await executionFetch(f.engine, f.request(model, agentId), unavailable)).deny).toContain('HTTP 503')
  }, agentId)
  // The worker stays live (no turn.complete) while the user picks another model.
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, model: 'replacement-model' } })
  await f.step(`${f.id}-next`, 'claude-native', async model => {
    expect((await executionFetch(f.engine, f.request(model, agentId), f.transport)).deny).toBeUndefined()
  }, agentId)
  expect(f.sent.map(request => JSON.parse(String(request.init?.body)).model)).toEqual(['ollama-model', 'replacement-model'])
})

test('a late worker completion cannot end a replacement turn or delete its template', async () => {
  for (const duringCallback of [false, true]) {
    const f = fixture('subagent', true)
    const agentId = `${f.id}-worker`
    const old = `${f.id}-failed`
    const replacement = `${f.id}-next`
    const failed = Object.assign(async () => ({ value: { ...ok.value, status: 503, ok: false } }),
      { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
    await f.step(old, 'claude-native', async model => {
      expect((await executionFetch(f.engine, f.request(model, agentId), failed)).deny).toContain('HTTP 503')
    }, agentId)
    f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, model: 'replacement' } })
    const finish = (turnId: string, action?: () => Promise<void>) => executionComplete(f.engine,
      { turnId, agentId, answer: 'done', durationMs: 1, isAborted: false, reason: 'answer' },
      (async () => { await action?.(); return { text: 'done' } }) as unknown as Parameters<Hook<'turn.complete'>>[2])
    const send = () => f.step(replacement, 'claude-native', async model => {
      if (!duringCallback) await finish(old)
      await executionFetch(f.engine, f.request(model, agentId), f.transport)
    }, agentId)
    if (duringCallback) await finish(old, send)
    else await send()
    await flushTemplates()
    expect(JSON.parse(String(f.sent[0]?.init?.body)).model).toBe('replacement')
    expect(f.savedTemplate(agentId)).toBeDefined()
    expect((await readActivity(f.engine)).subagents[0]?.running).toBe(true)
    await finish(replacement)
    await flushTemplates()
    expect(f.savedTemplate(agentId)).toBeUndefined()
  }
})

test('a late completion from a different main turn cannot unroute an active step', async () => {
  const f = fixture()
  await f.step(f.id, 'claude-native', async model => {
    await executionComplete(f.engine, { turnId: 'unknown', answer: '', durationMs: 1, isAborted: true, reason: 'aborted' },
      (async () => ({})) as unknown as Parameters<Hook<'turn.complete'>>[2])
    await executionFetch(f.engine, f.request(model), f.transport)
  })
  expect(f.sent[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')
})

test('Off and Subagents preserve native model changes within the main turn', async () => {
  for (const enabled of [false, true]) {
    const f = fixture('subagent')
    f.preferences.enabled = enabled
    for (const [index, nativeModel] of ['claude-original', 'claude-native-fallback'].entries()) {
      await f.step(f.id, nativeModel, async model => {
        expect(model).toBe(nativeModel)
        await executionFetch(f.engine, f.request(model), f.transport)
      }, undefined, index)
      expect(f.sent[index]?.url).toBe('https://api.anthropic.com/v1/messages')
      expect(JSON.parse(String(f.sent[index]?.init?.body)).model).toBe(nativeModel)
    }
  }
})

test('a conversation with a different model stops before either provider receives it', async () => {
  const f = fixture()
  await f.step(f.id, 'claude-original', async model => {
    const mismatch = await executionFetch(f.engine, f.request('claude-unrelated'), f.transport)
    expect(mismatch.deny?.includes('did not match')).toBe(true)
    const retry = await executionFetch(f.engine, f.request(model), f.transport)
    expect(retry.deny).toEqual(mismatch.deny)
  })
  expect(f.sent).toEqual([])
})

test('a tool-less request for another model during a routed step goes native and leaves the step routed', async () => {
  const f = fixture()
  // WebFetch reads a page with the small model while the step is in flight.
  const side = () => {
    const request = f.request('claude-small')
    const { tools: _tools, ...body } = JSON.parse(String(request.init?.body))
    return executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify(body) } }, f.transport)
  }
  await f.step(f.id, 'claude-native', async model => {
    expect((await side()).deny).toBeUndefined()
    expect((await executionFetch(f.engine, f.request(model), f.transport)).deny).toBeUndefined()
    expect((await side()).deny).toBeUndefined()
  })
  expect(f.sent.map(request => [request.url, JSON.parse(String(request.init?.body)).model])).toEqual([
    ['https://api.anthropic.com/v1/messages', 'claude-small'],
    ['http://127.0.0.1:11434/v1/messages', 'ollama-model'],
    ['https://api.anthropic.com/v1/messages', 'claude-small'],
  ])
  expect(f.logs.filter(log => log.to === 'transcript')).toEqual([])
})

test('a side request cannot consume the default step or bypass the replay guard', async () => {
  for (const withTools of [true, false]) {
    const f = fixture()
    f.setSessionModel('claude-opus-5-5[1m]')
    const withoutTools = (model: string) => {
      const request = f.request(model)
      const { tools: _tools, ...body } = JSON.parse(String(request.init?.body))
      return { ...request, init: { ...request.init, body: JSON.stringify(body) } }
    }
    await f.step(f.id, 'default', async () => {
      const side = withoutTools('claude-small')
      const main = withTools ? f.request('claude-opus-5-5') : withoutTools('claude-opus-5-5')
      expect((await executionFetch(f.engine, side, f.transport)).deny).toBeUndefined()
      expect((await executionFetch(f.engine, main, f.transport)).deny).toBeUndefined()
      expect((await executionFetch(f.engine, side, f.transport)).deny).toBeUndefined()
      expect((await executionFetch(f.engine, main, f.transport)).deny).toContain('cannot be replayed')
    })
    expect(f.sent.map(request => JSON.parse(String(request.init?.body)).model)).toEqual(['claude-small', 'ollama-model', 'claude-small'])
  }
})

test('routes the resolved default and extended-context wire IDs without changing the host step', async () => {
  const f = fixture()
  for (const [selected, wire] of [['default', 'claude-opus-5-5'], ['claude-opus-4-6[1m]', 'claude-opus-4-6']] as const) {
    await f.step(`${f.id}-${selected}`, selected, async model => {
      expect(model).toBe(selected)
      expect((await executionFetch(f.engine, f.request(wire), f.transport)).deny).toBeUndefined()
    })
  }
  expect(f.sent.map(request => JSON.parse(String(request.init?.body)).model)).toEqual(['ollama-model', 'ollama-model'])
})

test('classifier requests stay native and omit thinking-only Ollama replies', async () => {
  const f = fixture()
  const followUp = { role: 'user', content: 'try again' }
  await f.step(f.id, 'claude-original', async model => {
    for (const requested of [model, 'claude-classifier']) {
      const request = f.request(requested)
      const body = JSON.parse(String(request.init?.body))
      body.messages.push({ role: 'assistant', content: [{ type: 'thinking', thinking: 'unfinished' }] }, followUp)
      const headers = { ...request.init?.headers, 'anthropic-beta': 'auto-mode-classifier-2026' }
      await executionFetch(f.engine, { ...request, init: { ...request.init, headers, body: JSON.stringify(body) } }, f.transport)
    }
  })
  const bodies = f.sent.map(request => JSON.parse(String(request.init?.body)))
  expect(bodies.map(body => body.model)).toEqual(['claude-original', 'claude-classifier'])
  for (const [index, request] of f.sent.entries()) {
    expect(request.url).toBe('https://api.anthropic.com/v1/messages')
    expect(bodies[index].messages).toEqual([{ role: 'user', content: 'hello' }, followUp])
  }
})

test('native web search omits empty domain lists and preserves real restrictions', async () => {
  for (const { domains, expected } of [
    { domains: { allowed_domains: [], blocked_domains: [] }, expected: {} },
    { domains: { allowed_domains: ['ollama.com'], blocked_domains: [] }, expected: { allowed_domains: ['ollama.com'] } },
    { domains: { allowed_domains: [], blocked_domains: ['example.com'] }, expected: { blocked_domains: ['example.com'] } },
  ]) {
    const f = fixture()
    const tool = { type: 'web_search_20250305', name: 'web_search', ...domains }
    const body = { model: 'claude-haiku', tools: [tool], messages: [{ role: 'user', content: 'search' }] }
    const request = f.request(body.model)
    // WebSearch's own request can run after the model step has ended.
    await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify(body) } }, f.transport)
    const sent = JSON.parse(String(f.sent[0]?.init?.body))
    expect(f.sent[0]?.url).toBe(request.url)
    expect(f.sent[0]?.init?.headers).toEqual(request.init?.headers)
    expect(sent.model).toBe(body.model)
    expect(sent.messages).toEqual(body.messages)
    expect(sent.tools).toEqual([{ type: tool.type, name: tool.name, ...expected }])
  }
})

test('preferences are captured for the turn and a new native model is captured next turn', async () => {
  const f = fixture()
  await f.step(f.id, 'claude-original', async model => {
    expect(model).toBe('claude-original')
    await executionFetch(f.engine, f.request(model), f.transport)
  })
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, model: 'different-model' } })
  await f.step(f.id, 'claude-fallback', async model => {
    expect(model).toBe('claude-fallback')
    await executionFetch(f.engine, f.request(model), f.transport)
  }, undefined, 1)
  const next = Object.assign(async (e: FetchInput) => {
    f.sent.push(e)
    return e.url.startsWith('https://api.anthropic.com') ? ok : { value: { ...ok.value, status: 503, ok: false } }
  }, { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  await f.step(`${f.id}-new`, 'claude-new-selection', async model => { await executionFetch(f.engine, f.request(model), next) })
  expect(f.sent.map(request => JSON.parse(String(request.init?.body)).model)).toEqual(['ollama-model', 'ollama-model', 'different-model'])
})

type Append = Hook<'session.append'>
async function appendReply(f: ReturnType<typeof fixture>, uuid: string, content: Parameters<Append>[1]['message']['content'], agentId?: string) {
  const event = { agentId, door: 'response', uuid, message: { type: 'assistant', role: 'assistant', content } } as Parameters<Append>[1]
  await recordResponse(f.engine, event, (async () => ({ uuid, message: event.message })) as unknown as Parameters<Append>[2])
}

test('ordinary and workflow workers continue from their own replies when the transcript is empty', async () => {
  const f = fixture('subagent', true)
  f.engine.session.messages = async () => []
  const workers = [`${f.id}-left`, `${f.id}-right`]
  await Promise.all(workers.map(async (agentId, index) => {
    const workflow = index === 0 ? { runId: f.id, agentIndex: 1 } : undefined
    const spawn = { parentModel: 'claude-native', prompt: 'Read', description: 'Read', workflow }
    await executionSpawn(f.engine, spawn as Parameters<Hook<'agent.spawn'>>[1],
      (async () => ({ agentId, model: 'claude-native' })) as unknown as Parameters<Hook<'agent.spawn'>>[2])
    await f.step(agentId, 'claude-native', async model => { await executionFetch(f.engine, f.request(model, agentId), f.transport) }, agentId)

    let rowIndex = 0
    const append = (content: Parameters<Append>[1]['message']['content']) => appendReply(f, `${agentId}-${++rowIndex}`, content, agentId)
    const continued = (model: string, messages: unknown[]) => {
      const request = f.request(model, agentId)
      return executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify({ model, thread: { type: 'continue' }, messages }) } }, f.transport)
    }
    const thinking = { type: 'thinking', thinking: agentId }
    const call = { type: 'tool_use', id: agentId, name: 'Read', input: { file_path: agentId } }
    const otherCall = { ...call, id: `${agentId}-parallel` }
    await append([thinking])
    await append([call, otherCall])
    const result = { role: 'user', content: [otherCall, call].map(tool => ({ type: 'tool_result', tool_use_id: tool.id, content: 'fixture' })) }
    const update = { role: 'system', content: [{ type: 'text', text: `context for ${agentId}` }] }
    await f.step(agentId, 'claude-native', async model => { expect(await continued(model, [result, update])).toBe(ok) }, agentId, 1)
    const followup = f.sent.map(input => JSON.parse(String(input.init?.body))).find(body =>
      body.messages?.at(-1)?.content?.[0]?.text === update.content[0]!.text)
    expect(followup.messages).toEqual([{ role: 'user', content: 'hello' }, { role: 'assistant', content: [thinking, call, otherCall] }, result, update])

    await append([{ ...call, id: `${agentId}-next` }])
    // A previous step's result must not satisfy this step's tool call.
    const stale = { ...result, content: result.content.slice(0, 1) }
    await f.step(agentId, 'claude-native', async model => {
      const denied = await continued(model, [stale])
      expect(denied.deny).toContain('could not be matched')
      expect(denied.deny).toContain(workflow ? 'Rerun the workflow.' : 'Rerun this subagent.')
      expect(denied.deny).not.toContain('/model')
    }, agentId, 2)
  }))
  expect(f.sent).toHaveLength(4)
  expect(f.logs.filter(entry => entry.to === 'transcript')).toHaveLength(2)
  expect((await readView(f.engine)).notice).toBe('')
})

test('Subagents mode retires the old worker-history banner and preserves unrelated notices', async () => {
  const f = fixture('subagent', true)
  const old = 'Ollama deepseek-v4.1-flash:cloud · history: The previous assistant response is unavailable. Start a new conversation. Change model with /model or Ollama settings.'
  await updateView(f.engine, view => ({ ...view, notice: old }))
  expect((await readView(f.engine)).notice).toBe('')
  await updateView(f.engine, view => ({ ...view, notice: 'Check the Ollama address.' }))
  expect((await readView(f.engine)).notice).toBe('Check the Ollama address.')
})

test('a missing main reply stays visible and gives recovery advice for the conversation', async () => {
  const f = fixture('full', true)
  f.engine.session.messages = async () => []
  await f.step(f.id, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
  await f.step(f.id, 'claude-native', async model => {
    const request = f.request(model)
    const body = { model, thread: { type: 'continue' }, messages: [{ role: 'user', content: 'continue' }] }
    const denied = await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify(body) } }, f.transport)
    expect(denied.deny).toContain('Start a new conversation.')
    expect(denied.deny).not.toContain('/model')
  }, undefined, 1)
  expect(f.sent).toHaveLength(1)
  expect((await readView(f.engine)).notice).toContain('The previous assistant response is unavailable.')
})

test('thread continuation without a saved beginning stops before sending', async () => {
  const f = fixture()
  const agentId = `${f.id}-history-worker`
  await executionSpawn(f.engine, { model: 'claude-original', parentModel: 'claude-main', prompt: 'task', description: 'task', subagentType: 'Explore', tool_use_id: 'tool', provider: { plugin: 'engine', tier: 'core' } } as Parameters<Hook<'agent.spawn'>>[1], (async () => ({ model: 'claude-original', agentId })) as unknown as Parameters<Hook<'agent.spawn'>>[2])
  await f.step(f.id, 'claude-original', async model => {
    const request = f.request(model, agentId)
    const body = JSON.parse(String(request.init?.body))
    delete body.system
    body.thread = { type: 'continue' }
    await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify(body) } }, f.transport)
  }, agentId)
  expect(f.sent.length).toBe(0)
})

test('a main tool loop reuses only a complete matching reply on the current branch', async () => {
  for (const branch of ['live', 'rewind', 'advanced', 'compacted', 'wrong call'] as const) {
    const f = fixture()
    const thinking = { type: 'thinking', thinking: 'check the file' }
    const call = { type: 'tool_use', name: 'Read', input: {}, id: 'read-1' }
    const result = { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: 'file' }] }
    const update = { role: 'system', content: 'inline reminder' }
    const original = { role: 'user', content: 'hello' }
    const replacement = { role: 'user', content: 'new prefix' }
    const hostReply = { role: 'assistant', content: [call] }
    const reads: object[] = []
    f.engine.session.messages = (async (args: { after?: string }) => {
      reads.push(args)
      if (args.after) {
        if (branch === 'rewind') return { deny: 'missing row' }
        if (branch === 'advanced') return [hostReply, result]
        return [result]
      }
      return [replacement, hostReply, result]
    }) as unknown as typeof f.engine.session.messages
    await f.step(f.id, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
    await appendReply(f, 'thinking', [thinking])
    await appendReply(f, 'tool', [branch === 'wrong call' ? { ...call, id: 'other' } : call])
    if (branch === 'compacted') await compact(f, { trigger: 'auto' }, async () => ok)
    await f.step(f.id, 'claude-native', async model => {
      const request = f.request(model)
      const body = JSON.stringify({ model, thread: { type: 'continue' }, messages: [result, update] })
      expect(await executionFetch(f.engine, { ...request, init: { ...request.init, body } }, f.transport)).toBe(ok)
    }, undefined, 1)
    const sent = JSON.parse(String(f.sent[1]?.init?.body))
    if (branch === 'live') {
      expect(reads).toEqual([{ after: 'tool' }])
      expect(sent.messages).toEqual([original, { role: 'assistant', content: [thinking, call] }, result, update])
    } else if (branch === 'wrong call') {
      expect(reads).toEqual([{ after: 'tool' }, { as: 'api', last: 3 }])
      expect(sent.messages).toEqual([original, hostReply, result, update])
    } else {
      expect(reads.at(-1)).toEqual({ as: 'api' })
      expect(sent.messages).toEqual([replacement, hostReply, result, update])
    }
  }
})

test('a continuation reads the recent reply and falls back if the host only returns user input', async () => {
  for (const missing of [false, true]) {
    const f = fixture()
    const reads: object[] = []
    const reply = { role: 'assistant', content: 'previous reply' }
    const user = { role: 'user', content: 'next' }
    f.engine.session.messages = (async (args: { last?: number }) => {
      reads.push(args)
      return missing && args.last ? [user] : [reply, user]
    }) as unknown as typeof f.engine.session.messages
    await f.step(f.id, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
    await f.step(f.id, 'claude-native', async model => {
      const request = f.request(model)
      const body = JSON.stringify({ model, thread: { type: 'continue' }, messages: [user] })
      expect(await executionFetch(f.engine, { ...request, init: { ...request.init, body } }, f.transport)).toBe(ok)
    }, undefined, 1)
    expect(reads).toEqual([{ as: 'api', last: 2 }, ...(missing ? [{ as: 'api' }] : [])])
    expect(JSON.parse(String(f.sent[1]?.init?.body)).messages).toEqual([{ role: 'user', content: 'hello' }, reply, user])
  }
})

test('continued requests include the prior prompt and native assistant tool reply', async () => {
  const f = fixture()
  // A prior test may leave main history, so create begins a fresh history here.
  await f.step(f.id, 'claude-original', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
  await f.step(f.id, 'claude-original', async model => {
    const request = f.request(model)
    await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify({ model, thread: { type: 'continue' }, messages: [{ role: 'user', content: 'next' }] }) } }, f.transport)
  }, undefined, 1)
  expect(JSON.parse(String(f.sent[1]?.init?.body)).messages.length).toBe(3)
})

test('switching off drops thinking-only Ollama replies from the native conversation', async () => {
  const f = fixture()
  const followUp = { role: 'user', content: 'continue' }
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, enabled: false } })
  await f.step(f.id, 'claude-original', async model => {
    const request = f.request(model)
    const body = JSON.parse(String(request.init?.body))
    body.messages.push({ role: 'assistant', content: [{ type: 'thinking', thinking: 'unfinished' }] }, followUp)
    await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify(body) } }, f.transport)
  })
  expect(f.sent[0]?.url).toBe('https://api.anthropic.com/v1/messages')
  expect(JSON.parse(String(f.sent[0]?.init?.body)).messages).toEqual([{ role: 'user', content: 'hello' }, followUp])
})

test('a fresh turn sends the exact user and system update once with its conversation history', async () => {
  for (const history of ['live', 'reloaded', 'rewound', 'advanced'] as const) {
    const f = fixture()
    const system = [{ type: 'text', text: 'original system' }]
    const tools = [{ name: 'Read', input_schema: {} }]
    const first = { role: 'user', content: [{ type: 'text', text: 'remember 37' }] }
    const earlierUpdate = { role: 'system', content: [{ type: 'text', text: 'earlier inline instruction' }] }
    const reply = { role: 'assistant', content: [{ type: 'text', text: '37' }] }
    const followUp = { role: 'user', content: [{ type: 'text', text: 'i see.' }] }
    const decorated = { role: 'user', content: [{ ...followUp.content[0], cache_control: { type: 'ephemeral' } }] }
    const effort = { role: 'system', content: [{ type: 'text', text: 'Ultracode is still on.' }] }
    const prefix = history === 'advanced' ? [first, reply, { role: 'user', content: 'another turn' }]
      : history === 'rewound' ? [{ role: 'user', content: 'different branch' }] : [first]
    const lastReply = history === 'advanced' ? { role: 'assistant', content: 'native reply' } : reply
    f.engine.session.messages = (async (args: { as?: string; after?: string; last?: number }) => {
      if (args.last) return [{ role: 'assistant', uuid: 'previous-row' }]
      if (args.after) {
        expect(args.after).toBe('previous-row')
        if (history === 'rewound') return { deny: 'row was rewound' }
        if (history === 'advanced') return [lastReply, followUp]
        return [followUp]
      }
      return [...prefix, lastReply, followUp]
    }) as unknown as typeof f.engine.session.messages

    async function send(model: string, fields: object) {
      const request = f.request(model)
      const body = { model, ...fields }
      return executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify(body) } }, f.transport)
    }
    if (history === 'reloaded') {
      f.stored.set(`request-template-v1:${JSON.stringify([f.id, 'main'])}`, { version: 1, system, tools })
    } else {
      await f.step(f.id, 'claude-original', async model => {
        await send(model, { thread: { type: 'create' }, system, tools, messages: [first, earlierUpdate] })
      })
      await executionComplete(f.engine, { turnId: f.id, answer: '37', durationMs: 1, isAborted: false, reason: 'answer' },
        (async () => ({ text: '37' })) as unknown as Parameters<Hook<'turn.complete'>>[2])
    }
    const priorRequests = f.sent.length
    await f.step(`${f.id}-next`, 'claude-original', async model => {
      expect(await send(model, { thread: { type: 'continue', previous_message_id: 'msg_previous' }, messages: [decorated, effort] })).toBe(ok)
    })
    expect(f.sent.length).toBe(priorRequests + 1)
    expect(f.sent.at(-1)?.url).toBe('http://127.0.0.1:11434/v1/messages')
    const sent = JSON.parse(String(f.sent.at(-1)?.init?.body))
    expect(sent.thread).toBeUndefined()
    expect(sent.system).toEqual(system)
    expect(sent.tools).toEqual(tools)
    expect(sent.messages).toEqual([...(history === 'live' ? [first, earlierUpdate] : prefix), lastReply, decorated, effort])
  }
})

test('cached and restored tool continuations must match the preceding assistant call', async () => {
  for (const [cached, resultId] of [[false, 'call-1'], [false, 'different-call'], [true, 'call-1'], [true, 'different-call']] as const) {
    const f = fixture()
    if (cached) {
      await f.step(f.id, 'claude-original', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
    } else {
      f.stored.set(`request-template-v1:${JSON.stringify([f.id, 'main'])}`, { version: 1, system: 'system' })
    }
    const sentBefore = f.sent.length
    const reply = { role: 'assistant', content: [{ type: 'tool_use', id: 'call-1', name: 'Read', input: {} }] }
    const first = { role: 'user', content: 'hello' }
    f.engine.session.messages = (async () => [first, reply]) as unknown as typeof f.engine.session.messages
    const delta = [
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: resultId, content: 'fixture text' }] },
      { role: 'system', content: [{ type: 'text', text: 'updated context' }] },
    ]
    await f.step(f.id, 'claude-original', async model => {
      const request = f.request(model)
      const body = JSON.stringify({ model, thread: { type: 'continue' }, messages: delta })
      const result = await executionFetch(f.engine, { ...request, init: { ...request.init, body } }, f.transport)
      if (resultId === 'call-1') {
        expect(result).toBe(ok)
        expect(JSON.parse(String(f.sent.at(-1)?.init?.body)).messages).toEqual([first, reply, ...delta])
      } else {
        expect(result.deny).toContain('tool results do not match')
        expect(f.sent).toHaveLength(sentBefore)
      }
    })
  }
})

test('failed continuation is sent once to Ollama with the whole conversation', async () => {
  const f = fixture()
  await f.step(f.id, 'claude-original', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
  const next = Object.assign(async (e: FetchInput) => {
    f.sent.push(e)
    return e.url.startsWith('https://api.anthropic.com') ? ok : { value: { ...ok.value, status: 503, ok: false } }
  }, { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  await f.step(f.id, 'claude-original', async model => {
    const request = f.request(model)
    await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify({ model, thread: { type: 'continue' }, messages: [{ role: 'user', content: 'next' }] }) } }, next)
  }, undefined, 1)
  expect(f.sent.length).toBe(2)
  const native = JSON.parse(String(f.sent[1]?.init?.body))
  expect(native.thread).toBe(undefined)
  expect(native.messages.length).toBe(3)
  expect(native.system).toEqual([])
})

test('a new chat never reuses another chat main-loop system and tools', async () => {
  const first = fixture()
  await first.step(first.id, 'claude-first', async model => { await executionFetch(first.engine, first.request(model), first.transport) })
  const second = fixture()
  await second.step(second.id, 'claude-second', async model => {
    const request = second.request(model)
    await executionFetch(second.engine, { ...request, init: { ...request.init, body: JSON.stringify({ model, thread: { type: 'continue' }, messages: [{ role: 'user', content: 'new chat delta' }] }) } }, second.transport)
  })
  expect(second.sent.length).toBe(0)
})


test('a prior chat background worker does not report into the newly selected chat', async () => {
  const f = fixture('subagent')
  const agentId = `${f.id}-background`
  await executionSpawn(f.engine, { model: 'claude-worker', parentModel: 'claude-main', prompt: 'task', description: 'task', subagentType: 'Explore', tool_use_id: 'tool', provider: { plugin: 'engine', tier: 'core' } } as Parameters<Hook<'agent.spawn'>>[1], (async () => ({ model: 'claude-worker', agentId })) as unknown as Parameters<Hook<'agent.spawn'>>[2])
  let reportAttempts = 0
  Object.defineProperty(f.engine, 'state', { get: () => { reportAttempts++; throw new Error('Optional UI unavailable') } })
  await f.step(`${f.id}-worker`, 'claude-worker', async () => {}, agentId)
  expect(reportAttempts > 0).toBe(true)
  reportAttempts = 0
  f.setSessionId(`${f.id}-new-chat`)
  await f.step(`${f.id}-worker`, 'claude-worker', async model => { expect(model).toBe('claude-worker') }, agentId, 1)
  expect(reportAttempts).toBe(0)
})


test('a saved exact template restores Ollama after a reload loses memory history', async () => {
  const f = fixture()
  const system = [{ type: 'text', text: 'original system' }]
  const tools = [{ type: 'custom', name: 'Read', input_schema: {} }]
  f.stored.set(`request-template-v1:${JSON.stringify([f.id, 'main'])}`, { version: 1, system, tools })
  await f.step(f.id, 'claude-original', async model => {
    const request = f.request(model)
    await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify({ model, thread: { type: 'continue' }, messages: [{ role: 'user', content: 'next' }] }) } }, f.transport)
  })
  expect(f.sent.length).toBe(1)
  expect(f.sent[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')
  const sent = JSON.parse(String(f.sent[0]?.init?.body))
  expect(sent.system).toEqual(system)
  expect(sent.tools).toEqual(tools)
  expect(sent.messages.length).toBe(3)
  expect(sent.thread).toBe(undefined)
})

test('tool search updates the forwarded and cached tool definitions during continuation', async () => {
  for (const reloaded of [false, true]) {
    const f = fixture()
    const system = [{ type: 'text', text: 'original system' }]
    const tools = [{ name: 'ToolSearch', input_schema: { type: 'object' } }]
    const loaded = [...tools, { name: 'WebSearch', input_schema: { type: 'object', properties: { query: { type: 'string' } } }, defer_loading: true }]
    const reply = { role: 'assistant', content: [{ type: 'tool_use', id: 'search-1', name: 'ToolSearch', input: { query: 'select:WebSearch' } }] }
    const delta = [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'search-1', content: [{ type: 'tool_reference', tool_name: 'WebSearch' }] }] }]
    const key = `request-template-v1:${JSON.stringify([f.id, 'main'])}`
    if (reloaded) f.stored.set(key, { version: 1, system, tools })
    else await f.step(f.id, 'claude-original', async model => {
      const request = f.request(model)
      await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify({ model, system: [{ type: 'text', text: 'x-anthropic-billing-header: test' }, ...system], tools, messages: [{ role: 'user', content: 'search' }] }) } }, f.transport)
    })
    f.engine.session.messages = (async () => [{ role: 'user', content: 'search' }, reply, ...delta]) as unknown as typeof f.engine.session.messages
    await f.step(f.id, 'claude-original', async model => {
      const request = f.request(model)
      await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify({ model, thread: { type: 'continue' }, tools: loaded, messages: delta }) } }, f.transport)
    }, undefined, 1)
    const sent = JSON.parse(String(f.sent.at(-1)?.init?.body))
    expect(f.sent.at(-1)?.url).toBe('http://127.0.0.1:11434/v1/messages')
    expect(sent.tools).toEqual(loaded)
    expect(sent.messages.at(-1)).toEqual(delta[0])
    await flushTemplates()
    expect(f.savedTemplate()?.tools).toEqual(loaded)

    await f.step(f.id, 'claude-original', async model => {
      const request = f.request(model)
      await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify({ model, thread: { type: 'continue' }, messages: [{ role: 'user', content: 'continue' }] }) } }, f.transport)
    }, undefined, 2)
    expect(JSON.parse(String(f.sent.at(-1)?.init?.body)).tools).toEqual(loaded)
  }
})

test('native full requests seed only system and tools for a later Ollama run', async () => {
  const f = fixture('subagent')
  await f.step(f.id, 'claude-original', async model => {
    const request = f.request(model)
    const body = JSON.parse(String(request.init?.body))
    body.thread = { type: 'create' }
    await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify(body) } }, f.transport)
  })
  await flushTemplates()
  const saved = f.savedTemplate() as Record<string, unknown>
  expect(Object.keys(saved).sort()).toEqual(['key', 'system', 'tools', 'version'])
  expect([...f.stored.keys()].some(key => key.startsWith('request-template-v1:'))).toBe(false)
  expect(saved.messages).toBe(undefined)
  expect(saved.headers).toBe(undefined)
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, mode: 'full' } })
  await f.step(`${f.id}-full`, 'claude-original', async model => {
    const request = f.request(model)
    await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify({ model, thread: { type: 'continue' }, messages: [{ role: 'user', content: 'next' }] }) } }, f.transport)
  })
  expect(f.sent[1]?.url).toBe('http://127.0.0.1:11434/v1/messages')
})

test('malformed or unavailable template storage stops without inventing history', async () => {
  for (const broken of ['malformed', 'unavailable']) {
    const f = fixture()
    const key = `request-template-v1:${JSON.stringify([f.id, 'main'])}`
    f.stored.set(key, { version: 1, system: [], tools: [], messages: [{ role: 'user', content: 'must not load' }] })
    if (broken === 'unavailable') {
      const get = f.store.get
      f.store.get = async key => { if (key.startsWith('request-template-v1:')) throw new Error('storage unavailable'); return get(key) }
    }
    await f.step(f.id, 'claude-original', async model => {
      const request = f.request(model)
      await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify({ model, thread: { type: 'continue' }, messages: [{ role: 'user', content: 'next' }] }) } }, f.transport)
    })
    expect(f.sent.length).toBe(0)
  }
})

test('a failed Ollama request does not seed a successful template', async () => {
  const f = fixture()
  const next = Object.assign(async (e: FetchInput) => {
    f.sent.push(e)
    return e.url.startsWith('https://api.anthropic.com') ? ok : { value: { ...ok.value, status: 503, ok: false } }
  }, { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  await f.step(f.id, 'claude-original', async model => { await executionFetch(f.engine, f.request(model), next) })
  expect(f.stored.get(`request-template-v1:${JSON.stringify([f.id, 'main'])}`)).toBe(undefined)
  expect(f.savedTemplate()).toBe(undefined)
  expect(f.sent.length).toBe(1)
})


test('reload cache accepts realistic Desktop templates and bounds their UTF-8 bytes', async () => {
  for (const entry of [{ text: 's'.repeat(161_875), expectedHost: 'http://127.0.0.1:11434/v1/messages' }, { text: '€'.repeat(90_000), expectedHost: undefined }]) {
    const f = fixture()
    f.stored.set(`request-template-v1:${JSON.stringify([f.id, 'main'])}`, { version: 1, system: [{ type: 'text', text: entry.text }], tools: [] })
    await f.step(f.id, 'claude-original', async model => {
      const request = f.request(model)
      await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify({ model, thread: { type: 'continue' }, messages: [{ role: 'user', content: 'next' }] }) } }, f.transport)
    })
    expect(f.sent.length).toBe(entry.expectedHost ? 1 : 0)
    expect(f.sent[0]?.url).toBe(entry.expectedHost)
  }
})


test('templates are kept in slot files, out of the store, and an unchanged one is written once', async () => {
  const f = fixture()
  for (const index of [0, 1, 2]) {
    await f.step(f.id, 'claude-original', async model => { await executionFetch(f.engine, f.request(model), f.transport) }, undefined, index)
    await executionComplete(f.engine, { turnId: f.id, answer: 'done', durationMs: 1, isAborted: false, reason: 'answer' },
      (async () => ({ text: 'done' })) as unknown as Parameters<Hook<'turn.complete'>>[2])
  }
  await flushTemplates()
  expect(f.writes).toEqual(['/plugin-data/request-templates/0.json'])
  expect(f.savedTemplate()?.tools).toEqual([{ type: 'custom', name: 'Read', input_schema: {} }])
  expect([...f.stored.keys()].filter(key => key.startsWith('request-template'))).toEqual(['request-template-index-v1'])
})

test('templates from the store move to slot files and still restore a reloaded chat', async () => {
  const f = fixture()
  const system = [{ type: 'text', text: 'original system' }]
  const tools = [{ type: 'custom', name: 'Read', input_schema: {} }]
  const legacy = `request-template-v1:${JSON.stringify([f.id, 'main'])}`
  f.stored.set(legacy, { version: 1, system, tools })
  f.stored.set('request-template-v1:["broken","main"]', { version: 1, system, messages: [] })
  await moveLegacyTemplates(f.engine)
  expect([...f.stored.keys()].some(key => key.startsWith('request-template-v1:'))).toBe(false)
  expect(f.savedTemplate()).toEqual({ version: 1, system, tools, key: JSON.stringify([f.id, 'main']) })
  await f.step(f.id, 'claude-original', async model => {
    const request = f.request(model)
    await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify({ model, thread: { type: 'continue' }, messages: [{ role: 'user', content: 'next' }] }) } }, f.transport)
  })
  expect(f.sent).toHaveLength(1)
  expect(JSON.parse(String(f.sent[0]?.init?.body)).system).toEqual(system)
})

test('an ended chat drops its request from memory and continues from its saved template', async () => {
  const f = fixture()
  let reads = 0
  const read = f.engine.fs.read
  Object.assign(f.engine.fs, { read: async (...args: Parameters<typeof read>) => { reads++; return read(...args) } })
  const continuation = async (turn: string) => f.step(turn, 'claude-original', async model => {
    const request = f.request(model)
    await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify({ model, thread: { type: 'continue' }, messages: [{ role: 'user', content: 'next' }] }) } }, f.transport)
  })
  await f.step(f.id, 'claude-original', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
  await continuation(`${f.id}-held`)
  expect(reads).toBe(0)
  forgetChat(f.id)
  await continuation(`${f.id}-ended`)
  expect(reads).toBe(1)
  expect(f.sent.map(request => request.url)).toEqual(Array(3).fill('http://127.0.0.1:11434/v1/messages'))
  expect(JSON.parse(String(f.sent[2]?.init?.body)).system).toEqual(JSON.parse(String(f.sent[0]?.init?.body)).system)
})

test('ending a chat retires uncompleted main turns but keeps an active worker pinned', async () => {
  const f = fixture()
  const worker = `${f.id}-worker`
  const send = (turn: string, agent?: string) => f.step(turn, 'claude-native', async model => {
    await executionFetch(f.engine, f.request(model, agent), f.transport)
  }, agent)
  await send(f.id)
  await send(worker, worker)
  forgetChat(f.id) // The host never delivered turn.complete.
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, model: 'after-resume' } })
  await send(f.id)
  await send(worker, worker)
  expect(f.sent.map(request => JSON.parse(String(request.init?.body)).model))
    .toEqual(['ollama-model', 'ollama-model', 'after-resume', 'ollama-model'])
  await executionComplete(f.engine, { agentId: worker, turnId: worker, answer: 'done', durationMs: 1, isAborted: false, reason: 'answer' },
    (async () => ({ text: 'done' })) as unknown as Parameters<Hook<'turn.complete'>>[2])
  forgetChat(f.id)
})

test('a late response cannot repopulate history after session end', async () => {
  const f = fixture()
  const late = Object.assign(async () => { forgetChat(f.id); return ok },
    { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  await f.step(f.id, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), late) })
  await flushTemplates()
  expect(f.savedTemplate()).toBeUndefined()
  await f.step(`${f.id}-resume`, 'claude-native', async model => {
    const request = f.request(model)
    const body = { model, thread: { type: 'continue' }, messages: [{ role: 'user', content: 'next' }] }
    const result = await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify(body) } }, f.transport)
    expect(result.deny).toContain('template is unavailable')
  })
  expect(f.sent).toHaveLength(0)
})

test('resume never uses older tools when the new template cannot be saved', async () => {
  for (const failure of ['too large', 'write refused', 'legacy']) {
    const f = fixture()
    const key = JSON.stringify([f.id, 'main'])
    if (failure === 'legacy') {
      f.stored.set(`request-template-v1:${key}`, { version: 1, system: 'old', tools: [] })
    } else {
      await f.step(f.id, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
      await flushTemplates()
      expect(f.savedTemplate()).toBeDefined()
    }
    if (failure === 'write refused') f.engine.fs.write = async () => { throw new Error('Read only') }
    await f.step(`${f.id}-change`, 'claude-native', async model => {
      const request = f.request(model)
      const body = { model, thread: { type: 'create' }, tools: [{ name: 'NewTool', input_schema: {} }],
        system: failure === 'write refused' ? 'new' : '€'.repeat(90_000), messages: [{ role: 'user', content: 'go' }] }
      const result = await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify(body) } }, f.transport)
      expect(result.deny).toBeUndefined()
    })
    forgetChat(f.id)
    const count = f.sent.length
    await f.step(`${f.id}-resume`, 'claude-native', async model => {
      const request = f.request(model)
      const body = { model, thread: { type: 'continue' }, messages: [{ role: 'user', content: 'next' }] }
      const result = await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify(body) } }, f.transport)
      expect(result.deny).toContain('template is unavailable')
    })
    expect(f.sent).toHaveLength(count)
    expect(f.savedTemplate()).toBeUndefined()
    expect(f.stored.has(`request-template-v1:${key}`)).toBe(false)
  }
})

test('an identical request restores its template after another process takes the slot', async () => {
  const f = fixture()
  const save = async (turn: string) => {
    await f.step(turn, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
    await flushTemplates()
  }
  await save(f.id)
  const original = f.savedTemplate()
  expect(original).toBeDefined()
  const key = JSON.stringify(['other', 'main'])
  f.stored.set('request-template-index-v1', [{ key, slot: 0 }])
  const path = '/plugin-data/request-templates/0.json'
  const other = JSON.stringify({ key, version: 1, system: 'other' })
  f.files.set(path, other)
  await save(`${f.id}-next`)
  expect(f.savedTemplate()).toEqual(original)
  expect(f.files.get(path)).toBe(other)
})

test('a slot with stale contents for the same chat cannot supply its replacement tools', async () => {
  const f = fixture()
  await f.step(f.id, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
  await flushTemplates()
  const saved = f.savedTemplate()!
  expect(saved.tools).toBeDefined()
  f.files.set(f.writes[0]!, JSON.stringify({ ...saved, tools: [] }))
  expect(await loadTemplate(f.engine, JSON.stringify([f.id, 'main']))).toBeUndefined()
})

test('a slot another chat has since claimed is not read as this chat template', async () => {
  const f = fixture()
  f.stored.set('request-template-index-v1', [{ key: JSON.stringify([f.id, 'main']), slot: 3 }])
  f.files.set('/plugin-data/request-templates/3.json', JSON.stringify({ version: 1, system: 'other chat', tools: [], key: JSON.stringify(['other', 'main']) }))
  await f.step(f.id, 'claude-original', async model => {
    const request = f.request(model)
    await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify({ model, thread: { type: 'continue' }, messages: [{ role: 'user', content: 'next' }] }) } }, f.transport)
  })
  expect(f.sent).toHaveLength(0)
})

test('overlapping workers cannot evict the main template needed after a reload', async () => {
  const f = fixture()
  const finish = (turnId: string, agentId?: string) => executionComplete(f.engine,
    { turnId, agentId, answer: 'done', durationMs: 1, isAborted: false, reason: 'answer' },
    (async () => ({ text: 'done' })) as unknown as Parameters<Hook<'turn.complete'>>[2])
  await f.step(f.id, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
  await finish(f.id)
  const workers = Array.from({ length: 12 }, (_, n) => `${f.id}-worker-${n}`)
  await Promise.all(workers.map(id => f.step(id, 'claude-native', async model => {
    expect(await executionFetch(f.engine, f.request(model, id), f.transport)).toBe(ok)
  }, id)))
  await flushTemplates()
  expect(f.files.size).toBe(8)
  await Promise.all(workers.map(id => finish(id, id)))
  await flushTemplates()
  forgetChat(f.id)
  await f.step(`${f.id}-resume`, 'claude-native', async model => {
    const request = f.request(model)
    const body = JSON.stringify({ model, thread: { type: 'continue' }, messages: [{ role: 'user', content: 'next' }] })
    expect(await executionFetch(f.engine, { ...request, init: { ...request.init, body } }, f.transport)).toBe(ok)
  })
  expect(JSON.parse(String(f.sent.at(-1)?.init?.body)).tools).toEqual(JSON.parse(String(f.sent[0]?.init?.body)).tools)
})

test('templates reuse eight slots and replace the least recently saved chat', async () => {
  const f = fixture()
  for (let chat = 0; chat < 9; chat++) {
    f.setSessionId(`${f.id}-chat-${chat}`)
    f.stored.set(`preferences:${f.id}-chat-${chat}`, { version: 1, value: f.preferences })
    await f.step(`${f.id}-turn-${chat}`, 'claude-original', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
  }
  await flushTemplates()
  const index = f.stored.get('request-template-index-v1') as { key: string; slot: number }[]
  expect(index).toHaveLength(8)
  expect(index.some(entry => entry.key === JSON.stringify([`${f.id}-chat-0`, 'main']))).toBe(false)
  expect(index.at(-1)).toMatchObject({ key: JSON.stringify([`${f.id}-chat-8`, 'main']), slot: 0 })
  expect(new Set(index.map(entry => entry.slot)).size).toBe(8)
  expect(f.files.size).toBe(8)
  const worker = `${f.id}-worker`
  await f.step(worker, 'claude-original', async model => {
    expect(await executionFetch(f.engine, f.request(model, worker), f.transport)).toBe(ok)
  }, worker)
  await flushTemplates()
  expect(f.stored.get('request-template-index-v1')).toEqual(index)
  expect(f.writes).toHaveLength(9)
})

test('continued native user delta replaces a normalized pending tail without duplicating it', async () => {
  const f = fixture()
  await f.step(f.id, 'claude-original', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
  f.engine.session.messages = (async () => [
    { role: 'user', content: [{ type: 'text', text: 'earlier prompt' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'earlier reply' }] },
    { role: 'user', content: [{ type: 'text', text: 'next prompt' }] },
  ]) as unknown as typeof f.engine.session.messages
  const decorated = { role: 'user', content: [{ type: 'text', text: 'next prompt', cache_control: { type: 'ephemeral' } }] }
  await f.step(f.id, 'claude-original', async model => {
    const request = f.request(model)
    await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify({ model, thread: { type: 'continue' }, messages: [decorated] }) } }, f.transport)
  }, undefined, 1)
  expect(f.sent[1]?.url).toBe('http://127.0.0.1:11434/v1/messages')
  const sent = JSON.parse(String(f.sent[1]?.init?.body))
  expect(sent.messages.length).toBe(3)
  expect(sent.messages[0]).toEqual({ role: 'user', content: 'hello' })
  expect(sent.messages[1].content[0].text).toBe('earlier reply')
  expect(sent.messages[2]).toEqual(decorated)
})


test('threaded tool results and new user input both survive normalized transcript reconstruction', async () => {
  const f = fixture()
  await f.step(f.id, 'claude-original', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
  const toolUse = { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: '/tmp/sample' } }
  const toolResult = { type: 'tool_result', tool_use_id: 'read-1', content: 'file contents' }
  const userText = { type: 'text', text: 'continue with that result' }
  f.engine.session.messages = (async () => [
    { role: 'user', content: [{ type: 'text', text: 'read the file' }] },
    { role: 'assistant', content: [toolUse] },
    { role: 'user', content: [toolResult, userText] },
  ]) as unknown as typeof f.engine.session.messages
  const delta = [{ role: 'user', content: [toolResult] }, { role: 'user', content: [{ ...userText, cache_control: { type: 'ephemeral' } }] }]
  await f.step(f.id, 'claude-original', async model => {
    const request = f.request(model)
    await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify({ model, thread: { type: 'continue' }, messages: delta }) } }, f.transport)
  }, undefined, 1)
  expect(f.sent[1]?.url).toBe('http://127.0.0.1:11434/v1/messages')
  const messages = JSON.parse(String(f.sent[1]?.init?.body)).messages
  expect(messages.length).toBe(4)
  expect(messages[1].content).toEqual([toolUse])
  expect(messages.slice(2)).toEqual(delta)
})


test('an accepted stream blocks same-step native retries but allows the next tool-loop step', async () => {
  const f = fixture()
  const next = Object.assign(async (e: FetchInput) => { f.sent.push(e); return { value: { ...ok.value, isStreaming: true as const } } }, { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  await f.step(f.id, 'claude-original', async model => {
    const request = f.request(model)
    const suggestion = { ...request, init: { ...request.init, headers: { ...request.init?.headers, 'x-claude-1p-request-class': 'followup-generation' } } }
    await executionFetch(f.engine, suggestion, next)
    expect(f.sent[0]?.url).toBe('https://api.anthropic.com/v1/messages')
    await executionFetch(f.engine, request, next)
    expect(f.sent[1]?.url).toBe('http://127.0.0.1:11434/v1/messages')
    const replay = await executionFetch(f.engine, request, next)
    expect('deny' in replay).toBe(true)
    const nativeReplay = await executionFetch(f.engine, f.request('claude-original'), next)
    expect('deny' in nativeReplay).toBe(true)
    expect(f.sent.length).toBe(2)
    const classifier = { ...request, init: { ...request.init, headers: { ...request.init?.headers, 'anthropic-beta': 'auto-mode-classifier-2026' } } }
    await executionFetch(f.engine, classifier, next)
    expect(f.sent.length).toBe(3)
    expect(f.sent[2]?.url).toBe('https://api.anthropic.com/v1/messages')
  })
  await f.step(f.id, 'claude-original', async model => { await executionFetch(f.engine, f.request(model), next) }, undefined, 1)
  expect(f.sent.length).toBe(4)
  expect(f.sent[3]?.url).toBe('http://127.0.0.1:11434/v1/messages')
})


test('Off keeps native accepted-response retry behavior unchanged', async () => {
  const f = fixture()
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, enabled: false } })
  const next = Object.assign(async (e: FetchInput) => { f.sent.push(e); return { value: { ...ok.value, isStreaming: true as const } } }, { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  await f.step(f.id, 'claude-original', async model => {
    await executionFetch(f.engine, f.request(model), next)
    const retry = await executionFetch(f.engine, f.request(model), next)
    expect('deny' in retry).toBe(false)
  })
  expect(f.sent.length).toBe(2)
  expect(f.sent.every(request => request.url === 'https://api.anthropic.com/v1/messages')).toBe(true)
})


test('an Ollama native picker selection is not replayed on its saved native baseline', async () => {
  const f = fixture()
  f.stored.set(`native-model-v1:${f.id}`, 'claude-saved')
  const next = Object.assign(async (e: FetchInput) => {
    f.sent.push(e)
    return e.url.startsWith('https://api.anthropic.com') ? ok : { value: { ...ok.value, status: 503, ok: false } }
  }, { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  await f.step(f.id, 'ollama-model', async model => { await executionFetch(f.engine, f.request(model), next) })
  expect(f.sent.length).toBe(1)
  expect(JSON.parse(String(f.sent[0]?.init?.body)).model).toBe('ollama-model')
})

test('an explicit native worker model does not replace the owner or global native baseline', async () => {
  const f = fixture('subagent')
  f.stored.set(`native-model-v1:${f.id}`, 'claude-main')
  f.stored.set('native-model-v1:last', 'claude-main')
  const agentId = `${f.id}-explicit-worker`
  await executionSpawn(f.engine, { model: 'claude-worker', parentModel: 'claude-main', prompt: 'task', description: 'task', subagentType: 'Explore', tool_use_id: 'tool', provider: { plugin: 'engine', tier: 'core' } } as Parameters<Hook<'agent.spawn'>>[1], (async () => ({ model: 'claude-worker', agentId })) as unknown as Parameters<Hook<'agent.spawn'>>[2])
  const next = Object.assign(async (e: FetchInput) => {
    f.sent.push(e)
    return e.url.startsWith('https://api.anthropic.com') ? ok : { value: { ...ok.value, status: 503, ok: false } }
  }, { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  await f.step(`${f.id}-worker`, 'claude-worker', async model => { await executionFetch(f.engine, f.request(model, agentId), next) }, agentId)
  expect(f.sent.length).toBe(1)
  expect(JSON.parse(String(f.sent[0]?.init?.body)).model).toBe('ollama-model')
  expect(f.stored.get(`native-model-v1:${f.id}`)).toBe('claude-main')
  expect(f.stored.get('native-model-v1:last')).toBe('claude-main')
})

test('native side requests keep their own model after a completed Ollama turn', async () => {
  const f = fixture('full', true)
  await f.step(f.id, 'claude-saved', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
  await executionComplete(f.engine, { turnId: f.id, answer: 'done', durationMs: 1, isAborted: false, reason: 'answer' },
    (async () => ({})) as unknown as Parameters<Hook<'turn.complete'>>[2])

  const markers: Record<string, string>[] = [
    { 'anthropic-beta': 'auto-mode-classifier-2026' },
    { 'anthropic-beta': 'claude-code-side-query' },
    { 'X-Claude-Code-Request-Class': 'auxiliary' },
    { 'x-claude-1p-request-class': 'followup-generation' },
    { 'x-claude-1p-request-class': 'summary-extraction' },
  ]
  for (const marker of markers) {
    const request = f.request('ollama-model')
    const result = await executionFetch(f.engine, { ...request, init: { ...request.init, headers: { ...request.init?.headers, ...marker } } }, f.transport)
    expect(result.deny).toBeUndefined()
  }
  const sideRequests = f.sent.slice(1)
  expect(sideRequests.length).toBe(markers.length)
  for (const request of sideRequests) {
    expect(request.url).toBe('https://api.anthropic.com/v1/messages')
    expect(JSON.parse(String(request.init?.body)).model).toBe('ollama-model')
    expect(request.init?.headers?.authorization).toBe('native-secret')
  }
  expect(f.logs.filter(log => log.to === 'transcript')).toEqual([])
})

test('an untracked Ollama request is denied without reporting a failed chat turn', async () => {
  const f = fixture('full', true)
  const result = await executionFetch(f.engine, f.request('ollama-model'), f.transport)
  expect(result.deny).toBeDefined()
  expect(f.sent.length).toBe(0)
  expect(f.logs.filter(log => log.to === 'transcript')).toEqual([])
})

type CompactInput = Parameters<Hook<'session.compact'>>[1]
type CompactNext = Parameters<Hook<'session.compact'>>[2]
const compactionUsage = { input_tokens: 70, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 7 }
function compactionRequest(input: FetchInput): FetchInput {
  return { ...input, init: { ...input.init, headers: { ...input.init?.headers, 'x-claude-code-compaction': 'true' } } }
}
async function compact(f: ReturnType<typeof fixture>, input: Omit<CompactInput, 'messages'>, send: () => Promise<Awaited<ReturnType<FetchNext>>>) {
  let fetched: Awaited<ReturnType<FetchNext>> | undefined
  const next = (async () => {
    fetched = await send()
    return fetched.deny === undefined ? { messages: [], usage: compactionUsage } : { skip: fetched.deny }
  }) as unknown as CompactNext
  const result = await executionCompact(f.engine, { ...input, messages: [] }, next)
  return { result, fetched }
}

for (const trigger of ['manual', 'auto'] as const) {
  test(`${trigger} compaction between turns sends the summary request to Ollama`, async () => {
    const f = fixture('full', true)
    await resetActivity(f.engine, f.id)
    f.setSessionModel('ollama-model')
    const { result, fetched } = await compact(f, { trigger }, () => executionFetch(f.engine, compactionRequest(f.request('ollama-model')), f.transport))
    expect(fetched?.deny).toBeUndefined()
    expect(result.skip).toBeUndefined()
    expect(f.sent).toHaveLength(1)
    expect(f.sent[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')
    expect(JSON.parse(String(f.sent[0]?.init?.body)).model).toBe('ollama-model')
    expect((await readActivity(f.engine)).ollama).toEqual({ requests: 1, inputTokens: 70, outputTokens: 7 })
    expect((await executionFetch(f.engine, f.request('ollama-model'), f.transport)).deny).toBeDefined()
    expect(f.sent).toHaveLength(1)
  })
}

test('Full compacts a chat on a Claude model with Ollama while Subagents keeps it native', async () => {
  const full = fixture('full')
  await compact(full, { trigger: 'manual' }, () => executionFetch(full.engine, compactionRequest(full.request('claude-native')), full.transport))
  expect(full.sent[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')
  expect(JSON.parse(String(full.sent[0]?.init?.body)).model).toBe('ollama-model')

  const subagent = fixture('subagent')
  await compact(subagent, { trigger: 'auto' }, () => executionFetch(subagent.engine, compactionRequest(subagent.request('claude-native')), subagent.transport))
  expect(subagent.sent[0]?.url).toBe('https://api.anthropic.com/v1/messages')
  expect(JSON.parse(String(subagent.sent[0]?.init?.body)).model).toBe('claude-native')
})

test('compaction of an Ollama-named chat with routing off is denied before either provider receives it', async () => {
  const f = fixture('full', true)
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, enabled: false } })
  f.setSessionModel('ollama-model')
  const { result, fetched } = await compact(f, { trigger: 'manual' }, () => executionFetch(f.engine, compactionRequest(f.request('ollama-model')), f.transport))
  expect(fetched?.deny).toContain('Ollama routing is off')
  expect(result.skip).toBeDefined()
  expect(f.sent).toHaveLength(0)

  const unannounced = await executionFetch(f.engine, compactionRequest(f.request('ollama-model')), f.transport)
  expect(unannounced.deny).toContain('outside an active inference step')
  expect(f.sent).toHaveLength(0)
})

test('compaction inside a routed step leaves the step free to send its own request', async () => {
  const f = fixture('full')
  await f.step(f.id, 'claude-native', async model => {
    const { fetched } = await compact(f, { trigger: 'auto' }, () => executionFetch(f.engine, compactionRequest(f.request(model)), f.transport))
    expect(fetched?.deny).toBeUndefined()
    expect((await executionFetch(f.engine, f.request(model), f.transport)).deny).toBeUndefined()
  })
  expect(f.sent.map(input => JSON.parse(String(input.init?.body)).model)).toEqual(['ollama-model', 'ollama-model'])
})

test('a routed subagent compacts its own transcript on its captured model', async () => {
  const f = fixture('subagent')
  const agentId = `${f.id}-worker`
  await executionSpawn(f.engine, { parentModel: 'claude-native', prompt: 'Work', description: 'Work', subagentType: 'Explore' } as Parameters<Hook<'agent.spawn'>>[1],
    (async () => ({ agentId, model: 'claude-native' })) as unknown as Parameters<Hook<'agent.spawn'>>[2])
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, model: 'other-model' } })
  await compact(f, { trigger: 'auto', agentId }, () => executionFetch(f.engine, compactionRequest(f.request('claude-native', agentId)), f.transport))
  expect(f.sent[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')
  expect(JSON.parse(String(f.sent[0]?.init?.body)).model).toBe('ollama-model')

  await compact(f, { trigger: 'auto', agentId: `${f.id}-native` }, () => executionFetch(f.engine, compactionRequest(f.request('claude-native', `${f.id}-native`)), f.transport))
  expect(f.sent[1]?.url).toBe('https://api.anthropic.com/v1/messages')
})

test('Off leaves a native auxiliary request alone even with an older model saved', async () => {
  const f = fixture()
  f.stored.set(`native-model-v1:${f.id}`, 'claude-saved')
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, enabled: false } })
  await f.step(f.id, 'ollama-model', async model => {
    expect(model).toBe('ollama-model')
    const request = f.request('ollama-model')
    await executionFetch(f.engine, { ...request, init: { ...request.init, headers: { ...request.init?.headers, 'anthropic-beta': 'auto-mode-classifier-2026' } } }, f.transport)
  })
  expect(f.sent.length).toBe(1)
  expect(JSON.parse(String(f.sent[0]?.init?.body)).model).toBe('ollama-model')
  expect(f.sent[0]?.url).toBe('https://api.anthropic.com/v1/messages')
})


test('a failed Ollama call does not forward a literal default alias in a native side request', async () => {
  const f = fixture()
  const next = Object.assign(async (e: FetchInput) => { f.sent.push(e); return { value: { ...ok.value, status: 503, ok: false } } }, { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  await f.step(f.id, 'ollama-model', async model => {
    const result = await executionFetch(f.engine, f.request(model), next)
    expect(result.deny?.includes('/model') === true).toBe(true)
  })
  expect(f.sent.length).toBe(1)
  expect(f.sent[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')
  expect(JSON.parse(String(f.sent[0]?.init?.body)).model).toBe('ollama-model')
  const request = f.request('default')
  const auxiliary = await executionFetch(f.engine, { ...request, init: { ...request.init, headers: { ...request.init?.headers, 'anthropic-beta': 'auto-mode-classifier-2026' } } }, next)
  expect(auxiliary.deny?.includes('/model') === true).toBe(true)
  expect(f.sent.length).toBe(1)
})

test('a native conversation request that still names the default alias is refused', async () => {
  const f = fixture()
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, enabled: false } })
  await f.step(f.id, 'default', async model => {
    expect((await executionFetch(f.engine, f.request(model), f.transport)).deny).toContain('Choose a Claude model with /model')
  })
  expect(f.sent).toEqual([])
})

test('the host resolves the default without the mod writing a model preference', async () => {
  const f = fixture()
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, enabled: false } })
  await f.step(f.id, 'default', async model => {
    expect(model).toBe('default')
    await executionFetch(f.engine, f.request('claude-resolved'), f.transport)
  })
  expect(f.sent.length).toBe(1)
  expect(f.sent[0]?.url).toBe('https://api.anthropic.com/v1/messages')
  await f.step(`${f.id}-resolved`, 'claude-resolved', async model => { expect(model).toBe('claude-resolved') })
  expect(f.stored.has(`native-model-v1:${f.id}`)).toBe(false)
  expect(f.stored.has('native-model-v1:last')).toBe(false)
})


test('Subagents and Off respect a host selection even when a former native fallback is saved', async () => {
  for (const enabled of [true, false]) {
    const f = fixture('subagent')
    f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, enabled } })
    f.stored.set('native-model-v1:last', 'claude-global')
    await f.step(f.id, 'ollama-model', async model => {
      expect(model).toBe('ollama-model')
      await executionFetch(f.engine, f.request(model), f.transport)
    })
    expect(f.sent[0]?.url).toBe('https://api.anthropic.com/v1/messages')
    expect(JSON.parse(String(f.sent[0]?.init?.body)).model).toBe('ollama-model')
    const agentId = `${f.id}-worker`
    let startupModel = ''
    await executionSpawn(f.engine, { parentModel: 'ollama-model', prompt: 'task', description: 'task', subagentType: 'Explore', tool_use_id: 'tool', provider: { plugin: 'engine', tier: 'core' } } as Parameters<Hook<'agent.spawn'>>[1], (async (e: Parameters<Hook<'agent.spawn'>>[1]) => {
      startupModel = e.model ?? e.parentModel
      return { model: startupModel, agentId }
    }) as Parameters<Hook<'agent.spawn'>>[2])
    expect(startupModel).toBe('ollama-model')
    await f.step(`${f.id}-worker`, startupModel, async model => {
      expect(model).toBe(startupModel)
      await executionFetch(f.engine, f.request(model, agentId), f.transport)
    }, agentId)
    expect(f.sent[1]?.url).toBe(enabled ? 'http://127.0.0.1:11434/v1/messages' : 'https://api.anthropic.com/v1/messages')
    expect(JSON.parse(String(f.sent[1]?.init?.body)).model).toBe('ollama-model')
  }
})

test('returning from Full to a native model keeps prior Ollama history safe for Claude', async () => {
  const f = fixture()
  await f.step(f.id, 'claude-old', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, enabled: false } })
  await f.step(`${f.id}-native`, 'claude-selected', async model => {
    expect(model).toBe('claude-selected')
    const request = f.request(model)
    const body = JSON.parse(String(request.init?.body))
    body.messages.push({ role: 'assistant', content: [{ type: 'thinking', thinking: 'unsigned' }, { type: 'text', text: 'prior answer' }] })
    await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify(body) } }, f.transport)
  })
  expect(f.sent[1]?.url).toBe('https://api.anthropic.com/v1/messages')
  const body = JSON.parse(String(f.sent[1]?.init?.body))
  expect(body.model).toBe('claude-selected')
  expect(body.messages[1].content).toEqual([{ type: 'text', text: 'prior answer' }])
})

test('an Inkling worker keeps its model when Full routes new work to Kimi', async () => {
  const f = fixture()
  f.stored.delete(`preferences:${f.id}`)
  const worker = `${f.id}-worker`
  await executionSpawn(f.engine, { parentModel: 'claude-opus', prompt: 'task', description: 'task', subagentType: 'Explore' } as Parameters<Hook<'agent.spawn'>>[1],
    (async () => ({ model: 'claude-haiku', agentId: worker })) as unknown as Parameters<Hook<'agent.spawn'>>[2])
  await savePreference(f.engine, f.id, 'mode', 'full')
  await f.step(`${worker}-turn`, 'claude-haiku', async model => { await executionFetch(f.engine, f.request(model, worker), f.transport) }, worker)
  await f.step(f.id, 'claude-opus', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
  expect(f.sent.map(request => JSON.parse(String(request.init?.body)).model)).toEqual(['inkling-2-small:cloud', 'kimi-k3.1-pro:cloud'])
})

test('Full sends the main request and parallel native Haiku agents to the selected Ollama model', async () => {
  const f = fixture()
  const selected = 'deepseek-v4.1-flash:cloud'
  f.stored.set(`preferences:${f.id}:model`, { version: 1, value: selected })
  await f.step(f.id, 'claude-opus', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
  const ids = [`${f.id}-haiku-a`, `${f.id}-haiku-b`]
  const spawned: string[] = []
  await Promise.all(ids.map(async agentId => {
    await executionSpawn(f.engine, { model: 'haiku', parentModel: 'claude-main', prompt: 'task', description: 'task', subagentType: 'general-purpose', tool_use_id: agentId, provider: { plugin: 'engine', tier: 'core' } } as Parameters<Hook<'agent.spawn'>>[1], (async (e: Parameters<Hook<'agent.spawn'>>[1]) => {
      spawned.push(e.model ?? '')
      return { model: 'claude-haiku-resolved', agentId }
    }) as Parameters<Hook<'agent.spawn'>>[2])
  }))
  expect(spawned).toEqual(['haiku', 'haiku'])
  // Switching the model after launch affects new work only.
  f.stored.set(`preferences:${f.id}:model`, { version: 1, value: 'kimi-k3.1-pro:cloud' })
  await Promise.all(ids.map(agentId => f.step(`${agentId}-turn`, 'claude-haiku-resolved', async model => {
    expect(model).toBe('claude-haiku-resolved')
    await executionFetch(f.engine, f.request(model, agentId), f.transport)
  }, agentId)))
  expect(f.sent.every(request => request.url === 'http://127.0.0.1:11434/v1/messages')).toBe(true)
  expect(f.sent.map(request => JSON.parse(String(request.init?.body)).model)).toEqual([selected, selected, selected])
  await f.step(`${f.id}-next`, 'claude-opus', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
  expect(JSON.parse(String(f.sent[3]?.init?.body)).model).toBe('kimi-k3.1-pro:cloud')
})


test('parallel workers keep their model through tool-result and inline-system continuations', async () => {
  const f = fixture('subagent')
  const ids = [`${f.id}-system-a`, `${f.id}-system-b`]
  const replies = new Map<string, object>()
  f.engine.session.messages = (async (args: { agentId?: string }) => [
    { role: 'user', content: [{ type: 'text', text: 'normalized initial prompt' }] },
    replies.get(args.agentId ?? ''),
    { role: 'user', content: [{ type: 'text', text: 'normalized pending results' }] },
  ]) as unknown as typeof f.engine.session.messages
  await Promise.all(ids.map(async agentId => {
    await executionSpawn(f.engine, { model: 'claude-worker', parentModel: 'claude-main', prompt: 'task', description: 'task', subagentType: 'Explore', tool_use_id: agentId, provider: { plugin: 'engine', tier: 'core' } } as Parameters<Hook<'agent.spawn'>>[1], (async () => ({ model: 'claude-worker', agentId })) as unknown as Parameters<Hook<'agent.spawn'>>[2])
    const inline = { role: 'system', content: [{ type: 'text', text: `initial context ${agentId}` }] }
    await f.step(`${agentId}-turn`, 'claude-worker', async model => {
      const request = f.request(model, agentId)
      const body = JSON.parse(String(request.init?.body))
      body.messages.push(inline)
      await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify(body) } }, f.transport)
    }, agentId)
    for (let index = 1; index <= 2; index++) {
      const callIds = [`${agentId}-${index}-read-a`, `${agentId}-${index}-read-b`]
      replies.set(agentId, { role: 'assistant', content: callIds.map(id => ({ type: 'tool_use', id, name: 'Read', input: { file_path: '/tmp/sample' } })) })
      const delta = [
        { role: 'user', content: callIds.map(tool_use_id => ({ type: 'tool_result', tool_use_id, content: 'read output' })) },
        { role: 'system', content: [{ type: 'text', text: `native reminder ${index}` }] },
      ]
      await f.step(`${agentId}-turn`, 'claude-worker', async model => {
        expect(model).toBe('claude-worker')
        const request = f.request(model, agentId)
        await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify({ model, thread: { type: 'continue' }, messages: delta }) } }, f.transport)
      }, agentId, index)
      // Ollama requests intentionally have no native headers; inspect the
      // body by the unique initial system context instead.
      const own = f.sent.map(request => JSON.parse(String(request.init?.body))).filter(body => body.messages?.some((message: { role: string; content: unknown }) => JSON.stringify(message) === JSON.stringify(inline))).at(-1)
      expect(own.messages[1]).toEqual(inline)
      expect(own.messages.slice(-2)).toEqual(delta)
      expect(own.messages.filter((message: { role: string }) => message.role === 'assistant').length).toBe(index)
    }
  }))
  expect(f.sent.length).toBe(6)
  expect(f.sent.every(request => request.url === 'http://127.0.0.1:11434/v1/messages')).toBe(true)
  expect(f.sent.every(request => JSON.parse(String(request.init?.body)).model === 'ollama-model')).toBe(true)
})


test('Ollama failures retain response bodies only in debug logs, with safe notices and no request data', async () => {
  for (const phase of ['connection', 'preparation', 'transport', 'response', 'restriction'] as const) {
    const f = fixture()
    if (phase === 'connection') f.stored.set('connection-v1', 123)
    if (phase === 'preparation') f.engine.http.fetch = async () => ({ status: 429, ok: false, text: '{"error":"model lookup rate limit"}', headers: {} })
    const next = Object.assign(async (e: FetchInput) => {
      f.sent.push(e)
      if (phase === 'transport') throw new Error('secret transport token')
      return { value: { ...ok.value, status: 429, ok: false, text: '{"error":"inference rate limit"}' } }
    }, { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
    await f.step(f.id, 'claude-original', async model => {
      const request = f.request(model)
      const body = JSON.parse(String(request.init?.body))
      body.messages = [{ role: 'user', content: 'secret prompt' }]
      if (phase === 'restriction') body.tools.push({ type: 'web_search_20250305', name: 'web_search', allowed_domains: ['private.example'] })
      const result = await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify(body) } }, next)
      if (phase === 'connection' || phase === 'transport') expect(result.deny).toContain('Settings → Advanced')
      else expect(result.deny).toContain('/model')
      if (phase === 'preparation' || phase === 'response') {
        expect(result.deny?.includes('HTTP 429')).toBe(true)
        expect(result.deny?.includes('Rate limit')).toBe(true)
      }
    })
    expect(f.sent.length).toBe(phase === 'transport' || phase === 'response' ? 1 : 0)
    const debug = f.logs.filter(log => log.to === 'debug')
    expect(debug).toHaveLength(1)
    const diagnostic = JSON.parse(debug[0]!.text.replace('Ollama failure: ', ''))
    expect(diagnostic).toEqual({ requestId: null, responseBody: phase === 'preparation' ? '{"error":"model lookup rate limit"}'
      : phase === 'response' ? '{"error":"inference rate limit"}' : null })
    const visible = f.logs.filter(log => log.to === 'transcript')
    expect(visible).toHaveLength(1)
    expect(visible[0]!.text).toContain('Ollama request failed (ollama-model')
    expect(visible[0]!.text).not.toContain('model lookup rate limit')
    expect(visible[0]!.text).not.toContain('inference rate limit')
    expect(f.logs.some(log => /secret|private.example|native-key|native-secret/.test(log.text))).toBe(false)
  }
})

test('cloud error bodies redact credentials and stay out of denials and UI state', async () => {
  for (const phase of ['preparation', 'response'] as const) {
    const f = fixture('full', true)
    f.stored.set('connection-v1', 'https://ollama.com')
    f.engine.env.get = async name => name === 'OLLAMA_API_KEY' ? 'cloud-key-123' : undefined
    const errorBody = '{"error":"backend runner crashed","detail":"cloud-key-123","api_key":"another-key"}'
    const response = { ...ok.value, ok: false, status: 500, text: errorBody }
    if (phase === 'preparation') f.engine.http.fetch = async () => response
    const next = Object.assign(async (e: FetchInput) => { f.sent.push(e); return { value: response } },
      { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
    await f.step(f.id, 'claude-native', async model => {
      const result = await executionFetch(f.engine, f.request(model), next)
      expect(result.deny).toContain('HTTP 500')
      expect(result.deny).not.toContain('backend runner crashed')
      expect(await executionFetch(f.engine, f.request(model), next)).toEqual(result)
    })
    expect(f.sent).toHaveLength(phase === 'preparation' ? 0 : 1)
    const debug = f.logs.filter(log => log.to === 'debug')
    expect(debug).toHaveLength(1)
    expect(JSON.parse(debug[0]!.text.replace('Ollama failure: ', '')).responseBody).toBe('{"error":"backend runner crashed","detail":"[REDACTED]","api_key":"[REDACTED]"}')
    expect(f.logs.some(log => /cloud-key-123|another-key/.test(log.text))).toBe(false)
    expect(f.logs.filter(log => log.to === 'transcript').some(log => log.text.includes('backend runner crashed'))).toBe(false)
    expect((await readView(f.engine)).notice).not.toContain('backend runner crashed')
  }
})

test('a native streaming HTTP error logs the missing body without replaying the request', async () => {
  const f = fixture()
  const next = Object.assign(async (e: FetchInput) => {
    f.sent.push(e)
    return { value: { ...ok.value, ok: false, status: 502, text: '', isStreaming: true as const,
      headers: { 'X-Request-ID': 'ollama-request-123', 'Retry-After': '30' } } }
  }, { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  await f.step(f.id, 'claude-native', async model => {
    const result = await executionFetch(f.engine, f.request(model), next)
    expect(result.deny).toContain('HTTP 502')
    expect(await executionFetch(f.engine, f.request(model), next)).toEqual(result)
  })
  expect(f.sent).toHaveLength(1)
  const debug = f.logs.filter(log => log.to === 'debug')
  expect(debug).toHaveLength(1)
  expect(JSON.parse(debug[0]!.text.replace('Ollama failure: ', ''))).toEqual({ requestId: 'ollama-request-123', responseBody: null })
})

test('failed diagnostic formatting or logging cannot change the HTTP denial or trigger a fallback', async () => {
  for (const phase of ['preparation', 'response']) for (const failure of ['format', 'log']) {
    const f = fixture()
    if (failure === 'log') f.engine.ui.log = () => { throw new Error('Debug log unavailable') }
    const response = { ...ok.value, ok: false, status: 500, get text() {
      if (failure === 'format') throw new Error('Body unavailable')
      return 'runner crashed'
    } }
    if (phase === 'preparation') f.engine.http.fetch = async () => response
    const next = Object.assign(async (e: FetchInput) => { f.sent.push(e); return { value: response } },
      { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
    await f.step(f.id, 'claude-native', async model => {
      const result = await executionFetch(f.engine, f.request(model), next)
      expect(result.deny).toContain('HTTP 500')
      expect(await executionFetch(f.engine, f.request(model), next)).toEqual(result)
    })
    expect(f.sent).toHaveLength(phase === 'preparation' ? 0 : 1)
  }
})

test('a disconnected subagent stops at the saved address while the native main chat can continue', async () => {
  const f = fixture('subagent', true)
  f.stored.set('connection-v1', 'http://127.0.0.1:49172')
  f.engine.http.fetch = async () => { throw new Error('unreachable') }
  const agentId = `${f.id}-worker`
  await executionSpawn(f.engine, { parentModel: 'claude-native', prompt: 'Work', description: 'Work', subagentType: 'Explore' } as Parameters<Hook<'agent.spawn'>>[1],
    (async () => ({ agentId, model: 'claude-native' })) as unknown as Parameters<Hook<'agent.spawn'>>[2])
  await f.step(`${f.id}-newer`, 'claude-native', async () => {})
  await f.step(agentId, 'claude-native', async model => {
    const failure = await executionFetch(f.engine, f.request(model, agentId), f.transport)
    expect(failure.deny).toContain("Can't reach Ollama at 127.0.0.1:49172")
    expect(failure.deny).toContain('Settings → Advanced')
    expect(await executionFetch(f.engine, f.request('claude-native', agentId), f.transport)).toEqual(failure)
  }, agentId)
  expect(f.sent).toHaveLength(0)
  await executionComplete(f.engine, { agentId, turnId: agentId, answer: '', durationMs: 1, isAborted: false, reason: 'error' },
    (async () => ({})) as unknown as Parameters<Hook<'turn.complete'>>[2])
  const visible = f.logs.filter(log => log.to === 'transcript')
  expect(visible).toHaveLength(1)
  expect(visible[0]!.text).toContain("Ollama subagent failed (ollama-model). Can't reach Ollama at 127.0.0.1:49172")
  await f.step(`${f.id}-main`, 'claude-native', async model => {
    expect(await executionFetch(f.engine, f.request(model), f.transport)).toBe(ok)
  })
  expect(f.sent.map(request => request.url)).toEqual(['https://api.anthropic.com/v1/messages'])
})

test('completion-only errors surface for Ollama while cancellation and native turns stay quiet', async () => {
  for (const [mode, reason] of [['full', 'error'], ['full', 'aborted'], ['subagent', 'error']] as const) for (const newStep of [false, true]) {
    const f = fixture(mode)
    const transport = Object.assign(async () => ({ value: { ...ok.value, headers: { 'x-request-id': 'completed-request' } } }),
      { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
    await f.step(f.id, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), transport) })
    if (newStep) await f.step(f.id, 'claude-native', async () => {}, undefined, 1)
    await executionComplete(f.engine, { turnId: f.id, answer: '', durationMs: 1, isAborted: reason === 'aborted', reason },
      (async () => ({})) as unknown as Parameters<Hook<'turn.complete'>>[2])
    const visible = f.logs.filter(log => log.to === 'transcript')
    if (mode === 'full' && reason === 'error') {
      expect(visible).toHaveLength(1)
      expect(visible[0]!.text).toContain('Claude Code reported an API error')
      expect(JSON.parse(f.logs.find(log => log.to === 'debug')!.text.replace('Ollama failure: ', ''))).toEqual({ requestId: newStep ? null : 'completed-request', responseBody: null })
    } else expect(visible).toHaveLength(0)
  }
})

test('a retry after Ollama restarts clears its connection warning and keeps other notices', async () => {
  const f = fixture('full', true)
  await updateView(f.engine, state => ({ ...state, endpoint: 'http://127.0.0.1:11434' }))
  const online = f.engine.http.fetch
  f.engine.http.fetch = async () => { throw new Error('Connection refused') }
  await f.step(f.id, 'claude-native', async model => {
    const failure = await executionFetch(f.engine, f.request(model), f.transport)
    expect((await readView(f.engine)).connectionIssue).toBe(failure.deny)
    expect((await readView(f.engine)).connected).toBe(false)
  })
  f.engine.http.fetch = online
  await updateView(f.engine, state => ({ ...state, notice: 'Another notice' }))
  await f.step(`${f.id}-retry`, 'claude-native', async model => {
    expect(await executionFetch(f.engine, f.request(model), f.transport)).toBe(ok)
  })
  expect(await readView(f.engine)).toMatchObject({ connected: true, notice: 'Another notice' })
  expect((await readView(f.engine)).connectionIssue).toBeUndefined()
})

test('a host denial is preserved and cannot trigger a native or Ollama retry', async () => {
  const f = fixture()
  const denied = { deny: 'Stopped by the host policy.' }
  const next = Object.assign(async (e: FetchInput) => { f.sent.push(e); return denied }, { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  await f.step(f.id, 'claude-original', async model => {
    expect(await executionFetch(f.engine, f.request(model), next)).toBe(denied)
    expect(await executionFetch(f.engine, f.request('claude-original'), next)).toEqual(denied)
  })
  expect(f.sent.length).toBe(1)
})


test('unsupported threaded requests and malformed bodies never leak to native inference', async () => {
  for (const body of ['{broken', JSON.stringify({ model: 'ollama-model', thread: { type: 'unknown' }, messages: [{ role: 'user', content: 'next' }] })]) {
    const f = fixture()
    await f.step(f.id, 'claude-original', async model => {
      const request = f.request(model)
      const result = await executionFetch(f.engine, { ...request, init: { ...request.init, body } }, f.transport)
      expect(result.deny?.includes('/model')).toBe(true)
    })
    expect(f.sent.length).toBe(0)
  }
})


test('routed failures publish one safe model-specific notice while retaining the original failure', async () => {
  for (const phase of ['response', 'host', 'stream'] as const) {
    const f = fixture('full', true)
    const original = new Error('secret interrupted stream')
    const denied = { deny: 'secret host denial' }
    const next = Object.assign(async () => phase === 'host' ? denied : phase === 'stream' ? ok : { value: { ...ok.value, status: 404, ok: false, text: 'secret response body' } },
      { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
    let caught: unknown
    let notice = ''
    try {
      await f.step(f.id, 'claude-native', async model => {
        const result = await executionFetch(f.engine, f.request(model), next)
        if (phase === 'stream') throw original
        if (phase === 'host') expect(result).toBe(denied)
        else expect(result.deny?.includes('HTTP 404')).toBe(true)
        notice = (await readView(f.engine)).notice
        await updateView(f.engine, state => ({ ...state, notice: 'Retrying now' }))
        await executionFetch(f.engine, f.request(model), next)
        expect((await readView(f.engine)).notice).toBe('Retrying now')
      })
    } catch (error) { caught = error }
    if (phase === 'stream') {
      expect(caught).toBe(original)
      notice = (await readView(f.engine)).notice
    }
    expect(notice.includes('ollama-model')).toBe(true)
    expect(notice.includes(phase)).toBe(true)
    if (phase === 'response') expect(notice.includes('HTTP 404')).toBe(true)
    expect(notice.includes('/model')).toBe(true)
    expect(notice.includes('secret')).toBe(false)
  }
})

test('a later success on the same model clears its failure notice and leaves other notices', async () => {
  const f = fixture('full', true)
  const unavailable = Object.assign(async () => ({ value: { ...ok.value, status: 503, ok: false } }),
    { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  await f.step(f.id, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), unavailable) })
  expect((await readView(f.engine)).notice).toContain('Ollama ollama-model · response · HTTP 503')
  await f.step(`${f.id}-recovered`, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
  expect((await readView(f.engine)).notice).toBe('')
  await updateView(f.engine, state => ({ ...state, notice: 'Could not save this change. Try again.' }))
  await f.step(`${f.id}-saved`, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), f.transport) })
  expect((await readView(f.engine)).notice).toBe('Could not save this change. Try again.')
})

test('late failures cannot overwrite a new chat, newer turn, model choice or retry notice', async () => {
  for (const changed of ['chat', 'turn', 'model', 'notice']) {
    const f = fixture('full', true)
    let release!: () => void
    let reached!: () => void
    const ready = new Promise<void>(resolve => { reached = resolve })
    const wait = new Promise<void>(resolve => { release = resolve })
    const next = Object.assign(async () => { reached(); await wait; return { value: { ...ok.value, status: 404, ok: false } } },
      { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
    const pending = f.step(f.id, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), next) })
    await ready
    if (changed === 'chat') f.setSessionId(`${f.id}-new`)
    if (changed === 'turn') await f.step(`${f.id}-new`, 'claude-native', async () => {})
    if (changed === 'model') f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, model: 'different-model' } })
    if (changed === 'notice') await updateView(f.engine, state => ({ ...state, notice: 'Retrying now' }))
    const before = (await readView(f.engine)).notice
    release()
    await pending
    expect((await readView(f.engine)).notice).toBe(before)
    expect(f.logs.filter(log => log.to === 'transcript')).toHaveLength(changed === 'chat' ? 0 : 1)
  }
})
