import { expect, test } from 'claude-code/testing'
import type { EngineInterface, Hook } from 'claude-code'
import type { Preferences } from '../types'
import { executionCompact, executionComplete, executionFetch, executionSpawn, executionStep, executionWebFetch, forgetChat, recordResponse } from '../hooks/execution'
import { readView, updateView } from '../hooks/runtime'
import { OllamaConnectionError } from '../hooks/ollama'

type FetchInput = Parameters<Hook<'http.fetch'>>[1]
type FetchNext = Parameters<Hook<'http.fetch'>>[2]
type FetchResult = Awaited<ReturnType<FetchNext>>
type SpawnInput = Parameters<Hook<'agent.spawn'>>[1]
const native = 'https://api.anthropic.com/v1/messages'
const ollama = 'http://127.0.0.1:11434/v1/messages'
const ok = { value: { status: 200, ok: true, headers: {}, text: '{}' } }

function continuation(messages: unknown[] = [{ role: 'user', content: 'next' }]) {
  return { thread: { type: 'continue' }, messages }
}

function bodyOf(input: FetchInput | undefined) {
  return JSON.parse(String(input?.init?.body))
}

let sequence = 0
function fixture(mode: Preferences['mode'] = 'full', reporting = false) {
  const id = `execution-${++sequence}`
  let sessionId = id
  let sessionModel = 'claude-native'
  const preferences: Preferences = { enabled: true, mode, model: 'ollama-model' }
  const stored = new Map<string, unknown>([
    [`preferences:${id}`, { version: 1, value: preferences }],
    [`preferences:${id}:endpoint`, 'http://127.0.0.1:11434'],
  ])
  const states = new Map<string, { value: unknown; version: number }>()
  const logs: { text: string; to: string }[] = []
  const writes: string[] = []
  let failedWrite: string | undefined
  const session = {
    id: async () => sessionId,
    model: async () => sessionModel,
    messages: async (_args: { agentId?: string; after?: string; last?: number }): Promise<unknown> =>
      [{ role: 'user', content: 'hello' }, { role: 'assistant', content: [{ type: 'text', text: 'previous reply' }] }],
  }
  const engine = {
    ui: { log: (text: string, options?: { to?: string }) => logs.push({ text, to: options?.to ?? 'transcript' }) },
    session,
    store: {
      get: async (key: string) => stored.get(key),
      set: async (key: string, value: unknown) => {
        if (key === failedWrite) throw new Error('store full')
        writes.push(key)
        stored.set(key, value)
      },
    },
    fs: { write: async (path: string) => { writes.push(path) } },
    env: { get: async () => undefined },
    state: {
      get: async (ref: { key: string }) => states.get(ref.key) ?? { value: ref.key === 'view' ? { shape: 'view-v2', value: { preferences, models: [], endpoint: '', settingsOpen: false, notice: '' } } : undefined, version: 0 },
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
  const transport = Object.assign(async (input: FetchInput) => {
    sent.push(input)
    return host.respond()
  }, {
    signal: controller.signal, origin: { plugin: 'engine', tier: 'core' },
  }) as unknown as FetchNext
  const fetch = (input: FetchInput) => executionFetch(engine, input, transport)
  const request = (model: string, agentId?: string, fields: object = {
    system: 'instructions', messages: [{ role: 'user', content: 'hello' }],
    tools: [{ type: 'custom', name: 'Read', input_schema: {} }],
  }): FetchInput => {
    const headers = { authorization: 'native-secret', 'x-api-key': 'native-key', ...(agentId && { 'x-claude-code-agent-id': agentId }) }
    return { url: native, init: { method: 'POST', headers, body: JSON.stringify({ model, ...fields }) } }
  }
  const send = (model: string, fields?: object, agentId?: string) => fetch(request(model, agentId, fields))

  async function step(turnId: string, nativeModel: string, action: (model: string) => Promise<void>, agentId?: string, index = 0) {
    const downstream = async function* (e: { model: string }) {
      await action(e.model)
      yield { kind: 'text', index: 0, text: 'done' }
      return { turnId, index, answer: 'done', toolUses: [], stopReason: 'end_turn' as const }
    }
    const stream = executionStep(engine, { turnId, index, model: nativeModel, messageCount: 1, ...(agentId ? { agentId } : {}) }, downstream as unknown as Parameters<Hook<'turn.step'>>[2])
    for await (const _chunk of stream) { /* drain */ }
  }

  async function run({ agentId, turnId = agentId ?? id, index = 0, model = 'claude-native', body }: {
    agentId?: string; turnId?: string; index?: number; model?: string; body?: object
  } = {}) {
    let result: FetchResult | undefined
    await step(turnId, model, async selected => {
      expect(selected).toBe(model)
      result = await send(selected, body, agentId)
    }, agentId, index)
    expect(result?.value?.ok).toBe(true)
  }

  function spawn(agentId: string, fields: Partial<SpawnInput> = {}, resolved = fields.model ?? 'claude-native') {
    const input: SpawnInput = { parentModel: 'claude-native', prompt: 'Work', description: 'Work', subagentType: 'Explore',
      background: false, fork: false, tool_use_id: agentId, provider: { plugin: 'engine', tier: 'core' }, ...fields }
    return executionSpawn(engine, input, (async (e: SpawnInput) => {
      expect(e).toEqual(input)
      return { agentId, model: resolved }
    }) as Parameters<Hook<'agent.spawn'>>[2])
  }

  function finish(turnId: string, agentId?: string, reason: 'error' | 'aborted' | 'answer' = 'answer', action?: () => Promise<void>) {
    const answer = reason === 'answer' ? 'done' : ''
    return executionComplete(engine, { turnId, agentId, answer, durationMs: 1, isAborted: reason === 'aborted', reason },
      (async () => { await action?.(); return { text: answer } }) as unknown as Parameters<Hook<'turn.complete'>>[2])
  }

  function diagnostic() {
    const debug = logs.filter(log => log.to === 'debug')
    expect(debug).toHaveLength(1)
    return JSON.parse(debug[0]!.text.replace('Ollama failure: ', ''))
  }

  const host = {
    id, engine, session, preferences, stored, writes, controller, sent, logs,
    failWrite: (key: string) => { failedWrite = key },
    request, fetch, step, send, run, spawn, finish, diagnostic,
    respond: (): FetchResult | Promise<FetchResult> => ok,
    setSessionId: (value: string) => { sessionId = value },
    setSessionModel: (value: string) => { sessionModel = value },
  }
  return host
}

test('Full preserves the host step and applies Ollama model and effort to its HTTP request', async () => {
  const f = fixture('full', true)
  f.preferences.fullEffort = 'low'
  f.engine.http.fetch = async () => ({ ...ok.value, text: JSON.stringify({ capabilities: ['tools'], thinking: { values: ['low', 'max'] } }) })
  const step = { turnId: f.id, index: 0, model: 'claude-opus-5-5', effort: 'max' as const, messageCount: 1 }
  const chunks = [{ kind: 'thinking', index: 0, text: 'Working' }, { kind: 'text', index: 1, text: 'Done' }]
  const result = { turnId: f.id, index: 0, answer: 'Done', toolUses: [], stopReason: 'end_turn' }
  const next = async function* (input: typeof step) {
    expect(input).toEqual(step)
    await f.send(input.model)
    yield* chunks
    return result
  }
  const stream = executionStep(f.engine, step, next as unknown as Parameters<Hook<'turn.step'>>[2])
  for (const chunk of chunks) expect((await stream.next()).value).toEqual(chunk)
  expect(await stream.next()).toEqual({ done: true, value: result })
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]?.url).toBe(ollama)
  expect(f.sent[0]?.init?.headers?.authorization).toBeUndefined()
  expect(f.sent[0]?.init?.headers?.['x-api-key']).toBeUndefined()
  expect(bodyOf(f.sent[0])).toMatchObject({ model: 'ollama-model', output_config: { effort: 'low' } })
})

test('interrupted streams preserve the original error and never replay', async () => {
  const f = fixture('full', true)
  f.respond = () => ({ value: { ...ok.value, headers: { 'X-Request-ID': 'interrupted-request' }, text: '', isStreaming: true } })
  const error = new Error('secret stream detail')
  const step = f.step(f.id, 'claude-native', async model => {
    await f.send(model)
    throw error
  })
  await expect(step).rejects.toBe(error)
  expect(f.diagnostic()).toEqual({ requestId: 'interrupted-request', responseBody: null })
  expect(f.sent).toHaveLength(1)
  const message = f.logs.find(log => log.to === 'transcript')!.text
  expect(message).toContain('interrupted')
  expect(message).not.toContain(error.message)
  expect((await readView(f.engine)).notice).toBe('')
})

test('HTTP failures stay in the conversation and never replay on Claude', async () => {
  for (const status of [400, 429, 502]) {
    const f = fixture('full', true)
    const streaming = status === 502
    f.respond = () => ({ value: { status, ok: false, headers: { 'X-Request-ID': 'request-id' },
      text: streaming ? '' : 'secret response body', ...(streaming && { isStreaming: true }) } })
    await f.step(f.id, 'claude-original', async model => {
      const result = await f.send(model)
      expect(result.deny).toContain(`HTTP ${status}`)
      expect(result.deny).toContain('/ollama model')
      if (status === 429) expect(result.deny).toContain('Rate limit')
      expect(await f.send(model)).toEqual(result)
    })
    await f.step(f.id, 'claude-original', async model => {
      expect((await f.send(model)).deny).toContain('/ollama model')
    }, undefined, 1)
    expect(f.sent.map(request => request.url)).toEqual([ollama])
    expect(f.writes).toEqual([])
    expect(f.diagnostic()).toEqual({ requestId: 'request-id', responseBody: streaming ? null : 'secret response body' })
    const visible = f.logs.filter(log => log.to === 'transcript')
    expect(visible).toHaveLength(1)
    expect(visible[0]!.text).toContain(`HTTP ${status}`)
    expect(visible[0]!.text).not.toContain('secret response body')
    expect((await readView(f.engine)).notice).toBe('')
    f.preferences.enabled = false
    f.respond = () => ok
    await f.run({ turnId: `${f.id}-changed` })
    expect(f.sent[1]?.url).toBe(native)
  }
})

test('aborted transport never starts a native fallback', async () => {
  const f = fixture()
  const error = new Error('aborted')
  f.respond = () => { f.controller.abort(); throw error }
  await expect(f.run()).rejects.toBe(error)
  expect(f.sent).toHaveLength(1)
})

test('only confirmed subagents appear in their chat until completion or failure', async () => {
  const f = fixture('subagent', true)
  const first = `${f.id}-first`
  const second = `${f.id}-second`
  const active = async () => (await readView(f.engine)).workers?.map(w => w.model) ?? []
  await f.step(first, 'claude-native', async model => {
    expect(await active()).toEqual([])
    await f.send(model, undefined, first)
    expect(await active()).toEqual(['ollama-model'])
  }, first)
  await f.run({ agentId: first, index: 1 })
  f.preferences.model = 'second-model'
  await f.run({ agentId: second })
  expect(await active()).toEqual(['ollama-model', 'second-model'])
  f.setSessionId('another-chat')
  expect(await active()).toEqual([])
  f.setSessionId(f.id)
  await f.finish(first, first)
  expect(await active()).toEqual(['second-model'])
  await f.step(second, 'claude-native', async model => {
    expect((await f.send(model, { thread: { type: 'invalid' } }, second)).deny).toContain('not supported')
  }, second, 1)
  expect(await active()).toEqual([])
  await f.finish(second, second)
  expect(f.writes).toEqual([])
})

test('after reload only a confirmed worker can resume its own tool results on the same route', async () => {
  for (const change of ['none', 'agentId', 'turnId', 'model', 'endpoint', 'disabled', 'new thread', 'tool', 'missing tools', 'no results']) {
    const f = fixture('subagent', true)
    const agentId = `${f.id}-worker`
    const turnId = `${f.id}-turn`
    const worker = { agentId, turnId, model: f.preferences.model, endpoint: 'http://127.0.0.1:11434' }
    if (change in worker) Object.assign(worker, { [change]: 'different' })
    if (change === 'disabled') f.preferences.enabled = false
    if (change === 'new thread') f.preferences.model = 'different'
    await updateView(f.engine, state => ({ ...state, workers: [worker] }))
    const prompt = { role: 'user', content: 'worker task' }
    const reply = { role: 'assistant', content: [{ type: 'tool_use', id: 'read', name: 'Read', input: {} }] }
    const results = { role: 'user', content: [{ type: 'tool_result', tool_use_id: change === 'tool' ? 'different' : 'read', content: 'answer' }] }
    f.session.messages = async args => {
      expect(args).toEqual({ agentId, as: 'api' })
      return [prompt, reply, results]
    }
    await f.step(turnId, 'claude-native', async model => {
      const response = await f.send(model, {
        thread: { type: change === 'new thread' ? 'create' : 'continue' }, system: 'worker instructions',
        tools: change === 'missing tools' ? undefined : [{ name: 'Read', input_schema: {} }],
        messages: [change === 'no results' ? prompt : results],
      }, agentId)
      if (change === 'none') {
        expect(response).toBe(ok)
        expect(bodyOf(f.sent[0]).messages).toEqual([prompt, reply, results])
        expect((await readView(f.engine)).workers).toEqual([worker])
      } else {
        expect(response.deny).toContain('Rerun this subagent.')
        expect(f.sent).toHaveLength(0)
      }
    }, agentId, 1)
    await f.finish(turnId, agentId)
    expect(f.writes).toEqual([])
  }
})

test('a resumed worker keeps its original settings until completion and then picks up changes', async () => {
  const f = fixture('subagent')
  const agentId = `${f.id}-worker`
  const resume = { prompt: 'Continue', resume: { agentId } }
  await f.run()
  await f.spawn(agentId)
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, model: 'replacement' } })
  await f.finish(f.id)
  await f.spawn(agentId, resume)
  await f.run({ agentId })
  await f.finish(agentId, agentId)
  await f.spawn(agentId, resume)
  await f.run({ turnId: `${agentId}-next`, agentId })
  expect(f.sent.map(input => bodyOf(input).model)).toEqual(['claude-native', 'ollama-model', 'replacement'])
})

function forkRequest(f: ReturnType<typeof fixture>, model: string): FetchInput {
  const request = f.request(model)
  return { ...request, init: { ...request.init, headers: { ...request.init?.headers, 'x-claude-code-agent-type': 'general-purpose' } } }
}

test('a fork without an agent ID routes independently of the main request until completion', async () => {
  const f = fixture('subagent')
  const agentId = `${f.id}-forked-skill`
  await f.step(`${f.id}-fork`, 'claude-native', async forkModel => {
    await f.step(`${f.id}-main`, 'claude-native', async mainModel => {
      await f.send(mainModel)
      await f.fetch(forkRequest(f, forkModel))
    })
  }, agentId)
  await f.finish(`${f.id}-fork`, agentId)
  await f.fetch(forkRequest(f, 'claude-native'))
  expect(f.sent.map(request => [request.url, bodyOf(request).model])).toEqual([
    [native, 'claude-native'],
    [ollama, 'ollama-model'],
    [native, 'claude-native'],
  ])
})

test('ambiguous fork requests cannot fall through to Claude while routing is enabled', async () => {
  for (const enabled of [true, false]) {
    const f = fixture('full')
    f.preferences.enabled = enabled
    await f.step(`${f.id}-first`, 'claude-native', async () => {
      await f.step(`${f.id}-second`, 'claude-native', async model => {
        const result = await f.fetch(forkRequest(f, model))
        if (enabled) expect(result.deny).toContain('subagent')
        else expect(result).toBe(ok)
      }, `${f.id}-second-fork`)
    }, `${f.id}-first-fork`)
    expect(f.sent).toHaveLength(enabled ? 0 : 1)
  }
})

test('a reused worker ID picks up new settings and ignores late completion of its prior turn', async () => {
  for (const prior of ['failed', 'answered', 'completing']) {
    const f = fixture('subagent', true)
    const agentId = `${f.id}-worker`
    const old = `${f.id}-old`
    const replacement = `${f.id}-next`
    if (prior === 'failed') {
      f.respond = () => ({ value: { ...ok.value, status: 503, ok: false } })
      await f.step(old, 'claude-native', async model => {
        expect((await f.send(model, undefined, agentId)).deny).toContain('HTTP 503')
      }, agentId)
      f.respond = () => ok
    } else await f.run({ turnId: old, agentId })
    f.preferences.model = 'replacement'
    const send = () => f.step(replacement, 'claude-native', async model => {
      expect((await readView(f.engine)).workers ?? []).toEqual([])
      if (prior !== 'completing') await f.finish(old, agentId)
      await f.send(model, undefined, agentId)
    }, agentId)
    if (prior === 'completing') await f.finish(old, agentId, 'answer', send)
    else await send()
    expect(bodyOf(f.sent[1]).model).toBe('replacement')
    await f.run({ turnId: replacement, agentId, index: 1, body: continuation() })
    await f.finish(replacement, agentId)
    await f.step(`${f.id}-later`, 'claude-native', async model => {
      expect((await f.send(model, continuation(), agentId)).deny).toContain('Rerun this subagent.')
    }, agentId)
    expect(f.sent).toHaveLength(3)
  }
})

test('Off and Subagents leave native continuations intact across a reload', async () => {
  const delta = { thread: { type: 'continue', previous_message_id: 'msg_claude' }, messages: [{ role: 'user', content: 'next' }] }
  for (const enabled of [false, true]) {
    const f = fixture('subagent')
    f.preferences.enabled = enabled
    await f.run()
    await f.finish(f.id)
    forgetChat(f.id)
    await f.step('resumed', 'claude-fallback', async model => {
      await f.send(model, delta)
      expect(bodyOf(f.sent.at(-1))).toEqual({ model: 'claude-fallback', ...delta })
    })
    await f.finish('resumed')
  }
})

test('Off → Full → Off → Full keeps the current thread’s instructions, tools and conversation', async () => {
  const f = fixture('subagent', true)
  f.preferences.enabled = false
  const system = [{ type: 'text', text: 'chat instructions' }]
  const tools = [{ name: 'Agent', input_schema: {} }]
  const first = { role: 'user', content: 'first message' }
  const transcript = [first]
  f.session.messages = async () => transcript
  await f.run({ body: { thread: { type: 'create' }, system, tools, messages: [first] } })
  await f.finish(f.id)

  for (const [i, content] of ['follow-up', 'back to Claude', 'back to Ollama'].entries()) {
    const turnId = `${f.id}-${i}`
    f.preferences.enabled = i !== 1
    f.preferences.mode = 'full'
    const user = { role: 'user', content }
    transcript.push({ role: 'assistant', content: `answer ${i}` }, user)
    await f.run({ turnId, body: continuation([user]) })
    await f.finish(turnId)
    const sent = bodyOf(f.sent.at(-1))
    expect(f.sent.at(-1)?.url).toBe(i === 1 ? native : ollama)
    expect(sent.thread).toEqual(i === 1 ? { type: 'create' } : undefined)
    expect(sent.system).toEqual(system)
    expect(sent.tools).toEqual(tools)
    expect(sent.messages).toEqual(transcript)
  }
  expect(f.sent).toHaveLength(4)
  expect(f.writes).toEqual([])
})

test('a request with no server-side threading ("none") is treated as a fresh turn, not denied', async () => {
  const f = fixture('full', true)
  await f.run({ body: { thread: { type: 'none' }, system: 'instructions', tools: [], messages: [{ role: 'user', content: 'hello' }] } })
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]?.url).toBe(ollama)
  expect(bodyOf(f.sent[0]).thread).toBeUndefined()
})

test('Full inherits only the accepted main thread’s prompt and tool updates', async () => {
  const f = fixture('subagent')
  f.preferences.enabled = false
  const tools = [{ name: 'Read', input_schema: {} }]
  await f.run({ body: { thread: { type: 'create' }, system: 'old', tools: [], messages: [{ role: 'user', content: 'hello' }] } })
  await f.finish(f.id)
  await f.run({ turnId: 'off', body: { ...continuation(), system: 'updated' } })
  await f.finish('off')
  f.preferences.enabled = true
  const update = { ...continuation(), tools, system: [{ type: 'text', text: 'x-anthropic-billing-header: test' }] }
  await f.step('subagents', 'claude-native', async model => {
    const request = f.request(model, undefined, update)
    expect(await f.fetch(request)).toBe(ok)
    expect(f.sent.at(-1)).toBe(request)
    const side = f.request(model, undefined, { ...continuation(), system: 'side', tools: [] })
    await f.fetch({ ...side, init: { ...side.init, headers: { 'x-claude-code-request-class': 'auxiliary' } } })
    f.respond = () => ({ value: { ...ok.value, ok: false, status: 503 } })
    await f.send(model, { ...continuation(), system: 'failed', tools: [] })
  })
  await f.finish('subagents')
  f.respond = () => ok
  f.preferences.mode = 'full'
  await f.run({ turnId: 'full', body: continuation() })
  expect(bodyOf(f.sent.at(-1))).toMatchObject({ system: 'updated', tools })
  expect(f.writes).toEqual([])
})

test('a conversation with a different model stops before either provider receives it', async () => {
  const f = fixture()
  await f.step(f.id, 'claude-original', async model => {
    await f.finish('unknown') // An unrelated completion cannot unroute this step.
    const mismatch = await f.send('claude-unrelated')
    expect(mismatch.deny).toContain('did not match')
    const retry = await f.send(model)
    expect(retry.deny).toEqual(mismatch.deny)
  })
  expect(f.sent).toEqual([])
})

test('Full blocks bare side requests without consuming the default step or bypassing the replay guard', async () => {
  for (const withTools of [true, false]) {
    const f = fixture()
    f.setSessionModel('claude-opus-5-5[1m]')
    const withoutTools = (model: string) => {
      const request = f.request(model)
      const { tools: _tools, ...body } = bodyOf(request)
      return { ...request, init: { ...request.init, body: JSON.stringify(body) } }
    }
    await f.step(f.id, 'default', async () => {
      const side = withoutTools('claude-small')
      const main = withTools ? f.request('claude-opus-5-5') : withoutTools('claude-opus-5-5')
      expect((await f.fetch(side)).deny).toContain('Full')
      expect((await f.fetch(main)).deny).toBeUndefined()
      expect((await f.fetch(side)).deny).toContain('Full')
      expect((await f.fetch(main)).deny).toContain('cannot be replayed')
    })
    expect(f.sent.map(request => bodyOf(request).model)).toEqual(['ollama-model'])
  }
})

test('routes the resolved default and extended-context wire IDs without changing the host step', async () => {
  const f = fixture()
  for (const [selected, wire] of [['default', 'claude-opus-5-5'], ['claude-opus-4-6[1m]', 'claude-opus-4-6']] as const) {
    await f.step(`${f.id}-${selected}`, selected, async model => {
      expect(model).toBe(selected)
      expect((await f.send(wire)).deny).toBeUndefined()
    })
  }
  expect(f.sent.map(request => bodyOf(request).model)).toEqual(['ollama-model', 'ollama-model'])
})

test('Full routes titles and suggestions before, between and after steps without forwarding Claude credentials', async () => {
  const f = fixture()
  f.stored.set('preference-defaults-v1', { version: 2, value: { enabled: false, mode: 'subagent', model: null } })
  const messages = [{ role: 'user', content: '<session>private prompt</session>' }]
  const format = { type: 'json_schema', schema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } }
  const title = f.request('claude-native', undefined, { messages, tools: [], stream: true,
    metadata: { user_id: 'native-id' }, output_config: { effort: 'medium', format } })
  const context = { messages, system: 'private context', tools: [{ name: 'Read', input_schema: {} }] }
  const suggestions = f.request('claude-native', undefined, { ...context, fallbacks: ['claude-haiku'], diagnostics: { id: 'native-id' } })
  const followUp = { ...suggestions, init: { ...suggestions.init, headers: { 'X-Claude-1P-Request-Class': 'followup-generation' } } }
  expect(await f.fetch({ ...title, url: native + '?beta=true' })).toBe(ok)
  expect(bodyOf(f.sent[0])).toEqual({ model: 'ollama-model', messages, tools: [], stream: true, output_config: { format } })
  await f.run()
  expect(await f.fetch(followUp)).toBe(ok)
  await f.run({ index: 1 })
  await f.finish(f.id)
  expect(await f.fetch(suggestions)).toBe(ok)
  expect(bodyOf(f.sent[4])).toEqual({ ...context, model: 'ollama-model' })
  expect(f.sent.map(request => request.url)).toEqual([ollama, ollama, ollama, ollama, ollama])
  expect(JSON.stringify(f.sent)).not.toMatch(/native-secret|native-key|native-id/)
  expect(f.logs).toEqual([])
})

test('Full routes auxiliary requests on the worker’s captured connection even if the chat switches Off', async () => {
  const f = fixture()
  const agent = f.id + '-worker'
  const request = f.request('claude-haiku', agent)
  const side = (headers: Record<string, string>) => f.fetch({ ...request, init: { ...request.init,
    headers: { ...request.init?.headers, ...headers } } })
  await f.step(agent, 'claude-native', async model => {
    const variants: Record<string, string>[] = [
      { 'Anthropic-Beta': 'auto-mode-classifier-2026' }, { 'anthropic-beta': 'claude-code-side-query-2026' },
      { 'x-claude-code-request-class': 'auxiliary' }, { 'x-claude-1p-request-class': 'summary-extraction' },
    ]
    for (const headers of variants) expect(await side(headers)).toBe(ok)
    expect(await f.send(model, undefined, agent)).toBe(ok)
  }, agent)
  f.preferences.enabled = false
  f.stored.set(`preferences:${f.id}:endpoint`, 'https://another.example')
  expect(await side({ 'anthropic-beta': 'auto-mode-classifier-2026' })).toBe(ok)
  expect(f.sent.map(request => request.url)).toEqual(Array(6).fill(ollama))
  expect(f.sent.map(request => bodyOf(request).model)).toEqual(Array(6).fill('ollama-model'))
  await f.finish(agent, agent)
})

test('the untagged auto-mode check preserves its policy, limits, and the host verdict', async () => {
  const f = fixture()
  f.preferences.fullEffort = 'high'
  f.engine.http.fetch = async () => ({ ...ok.value, text: JSON.stringify({ capabilities: ['tools'], thinking: { values: ['high', false] } }) })
  await f.run()
  const check = { messages: [{ role: 'user', content: '<transcript>check this command</transcript>' }],
    system: [{ type: 'text', text: 'classifier policy' }], max_tokens: 64, thinking: { type: 'disabled' }, stop_sequences: ['</block>'] }
  const verdict = { value: { ...ok.value, text: '{"content":[{"type":"text","text":"<block>yes"}]}' } }
  f.respond = () => verdict
  expect(await f.send('claude-sonnet-5', check)).toBe(verdict)
  expect(f.sent[1]?.url).toBe(ollama)
  expect(bodyOf(f.sent[1])).toEqual({ ...check, model: 'ollama-model' })
})

test('Full routes auto-mode checks that arrive beside their step and still refuses a retry of the step', async () => {
  const f = fixture()
  const check = { system: 'classifier policy', messages: [{ role: 'user', content: 'check this command' }], max_tokens: 64 }
  await f.step(f.id, 'claude-native', async model => {
    // A background agent's check can arrive before the main reply starts.
    let reply!: (result: FetchResult) => void
    let main!: Promise<FetchResult>
    await new Promise<void>(sent => {
      f.respond = () => { sent(); return new Promise(resolve => { reply = resolve }) }
      main = f.send(model)
    })
    f.respond = () => ok
    expect(await f.send(model, check)).toBe(ok)
    reply(ok)
    expect(await main).toBe(ok)
    // The host checks a tool while the rest of the reply streams.
    expect(await f.send(model, check)).toBe(ok)
    expect((await f.send(model)).deny).toContain('cannot be replayed')
    expect((await f.send(model, { ...check, stream: true })).deny).toContain('cannot be replayed')
  })
  await f.run({ index: 1 })
  expect(f.sent.map(request => request.url)).toEqual(Array(4).fill(ollama))
  expect(f.sent.map(request => bodyOf(request).system)).toEqual(['instructions', 'classifier policy', 'classifier policy', 'instructions'])
  expect(f.logs).toEqual([])
})

test('short background answers turn thinking off for every model', async () => {
  for (const values of [['high', false], ['low', 'high'], undefined]) {
    const f = fixture()
    const show = { ...ok.value, text: JSON.stringify({ capabilities: ['tools', 'thinking'], thinking: values && { values } }) }
    f.engine.http.fetch = async () => show
    await f.run()
    await f.send('claude-sonnet-5', { messages: [{ role: 'user', content: 'check' }], max_tokens: 64, thinking: { type: 'disabled' } })
    expect(bodyOf(f.sent[0]).thinking).toBeUndefined()
    expect(bodyOf(f.sent[1]).thinking).toEqual({ type: 'disabled' })
  }
})

test('switching to Full leaves a running turn’s checks and WebFetch on the route it started with', async () => {
  const check = { system: 'classifier policy', messages: [{ role: 'user', content: 'check' }] }
  for (const [mode, worker] of [['off', false], ['off', true], ['subagent', false]] as const) {
    const f = fixture(mode === 'off' ? 'full' : mode)
    if (mode === 'off') f.preferences.enabled = false
    const agentId = worker ? f.id + '-worker' : undefined
    await f.run({ agentId })
    f.preferences.enabled = true
    f.preferences.mode = 'full'
    expect(await executionWebFetch(f.engine, { ...page, agentId }, f.controller.signal)).toBeUndefined()
    expect(await f.send('claude-sonnet-5', check, agentId)).toBe(ok)
    expect(f.sent.map(request => request.url)).toEqual([native, native])
    await f.finish(agentId ?? f.id, agentId)
    // The next turn starts in Full.
    expect(await f.send('claude-sonnet-5', check)).toBe(ok)
    expect(f.sent.at(-1)?.url).toBe(ollama)
  }
})

test('background failures stay off Claude and out of the transcript without failing the chat', async () => {
  const f = fixture()
  const check = { system: 'classifier policy', messages: [{ role: 'user', content: 'private transcript' }] }
  await f.run()
  f.respond = () => ({ value: { ...ok.value, ok: false, status: 503, text: 'private response' } })
  expect((await f.send('claude-sonnet-5', check)).deny).toBeDefined()
  f.respond = () => { throw new Error('private error') }
  expect((await f.send('claude-sonnet-5', check)).deny).toBeDefined()
  f.respond = () => ok
  await f.run({ index: 1 })
  await f.finish(f.id)
  f.engine.http.fetch = async () => { throw new Error('unreachable') }
  expect((await f.send('claude-haiku', check)).deny).toBeDefined()
  expect(f.sent.map(request => request.url)).toEqual([ollama, ollama, ollama, ollama])
  expect(f.logs).toEqual([])
})

test('Full blocks token counts and opaque Messages bodies without interfering with other endpoints', async () => {
  const f = fixture()
  const input = f.request('claude-native')
  expect((await f.fetch({ ...input, url: native + '/count_tokens?beta=true' })).deny).toContain('Full')
  expect((await f.fetch({ ...input, init: { ...input.init, body: { base64: 'dGVzdA==' } } })).deny).toContain('Full')
  expect(f.sent).toEqual([])
  const models = { url: 'https://api.anthropic.com/v1/models' }
  expect(await f.fetch(models)).toBe(ok)
  expect(f.sent).toEqual([models])
})

test('Subagents keeps classifier requests native and omits thinking-only Ollama replies', async () => {
  const f = fixture('subagent')
  const followUp = { role: 'user', content: 'try again' }
  await f.step(f.id, 'claude-original', async model => {
    for (const requested of [model, 'claude-classifier']) {
      const request = f.request(requested)
      const body = bodyOf(request)
      body.messages.push({ role: 'assistant', content: [{ type: 'thinking', thinking: 'unfinished' }] }, followUp)
      const headers = { ...request.init?.headers, 'anthropic-beta': 'auto-mode-classifier-2026' }
      await f.fetch({ ...request, init: { ...request.init, headers, body: JSON.stringify(body) } })
    }
  })
  const bodies = f.sent.map(bodyOf)
  expect(bodies.map(body => body.model)).toEqual(['claude-original', 'claude-classifier'])
  for (const [index, request] of f.sent.entries()) {
    expect(request.url).toBe(native)
    expect(bodies[index].messages).toEqual([{ role: 'user', content: 'hello' }, followUp])
  }
})

const page = { url: 'https://example.org/article?q=green', prompt: 'What color is it?' }

test('WebFetch keeps the Full turn’s connection and processes only the requested page in isolation', async () => {
  const f = fixture('full', true)
  f.engine.env.get = async key => key === 'OLLAMA_API_KEY' ? 'cloud-key' : undefined
  await f.run()
  f.preferences.enabled = false
  f.preferences.model = 'different-model'
  f.stored.set(`preferences:${f.id}:endpoint`, 'https://ollama.com')
  const calls: FetchInput[] = []
  const content = 'abc' + 'x'.repeat(32_000) + 'more'
  f.engine.http.fetch = async (url, init) => {
    calls.push({ url, init })
    return { ...ok.value, text: JSON.stringify(url === ollama
      ? { content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'green' }] }
      : { title: 'Color', content }) }
  }
  const url = 'http://example.org/article?q=green#secret'
  const answer = await executionWebFetch(f.engine, { ...page, url, offset: 3 }, f.controller.signal)
  expect(calls.map(c => c.url)).toEqual(['http://127.0.0.1:11434/api/experimental/web_fetch', ollama])
  for (const call of calls) {
    expect(call.init?.redirect).toBe('manual')
    expect(call.init?.headers?.authorization).toBeUndefined()
  }
  expect(bodyOf(calls[0])).toEqual({ url: page.url })
  const body = bodyOf(calls[1])
  expect(body.model).toBe('ollama-model')
  expect(body.tools).toBeUndefined()
  expect(body.messages).toHaveLength(1)
  expect(JSON.parse(body.messages[0].content)).toEqual({ prompt: page.prompt, title: 'Color', content: 'x'.repeat(32_000) })
  expect(answer?.result).toMatchObject({ url: page.url, code: 200, bytes: content.length })
  expect(!answer?.isError && answer?.result?.result).toMatch(/^green.*offset 32003/s)
  await f.finish(f.id)
  expect(await executionWebFetch(f.engine, page, f.controller.signal)).toBeUndefined()
  expect(calls).toHaveLength(2)
})

test('Full workers use the signed cloud WebFetch endpoint and never follow redirects', async () => {
  const f = fixture()
  const agentId = f.id + '-worker'
  f.engine.env.get = async key => key === 'OLLAMA_API_KEY' ? 'cloud-key' : undefined
  f.stored.set(`preferences:${f.id}:endpoint`, 'https://ollama.com')
  await f.run({ agentId })
  const calls: FetchInput[] = []
  f.engine.http.fetch = async (url, init) => {
    calls.push({ url, init })
    return { ...ok.value, ok: false, status: 307, headers: { location: 'https://elsewhere.test' } }
  }
  const answer = await executionWebFetch(f.engine, { ...page, agentId }, f.controller.signal)
  expect(answer?.deny).toContain('HTTP 307')
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ url: 'https://ollama.com/api/web_fetch',
    init: { redirect: 'manual', headers: { authorization: 'Bearer cloud-key' } } })
  await f.finish(agentId, agentId)
})

test('WebFetch rejects private addresses, invalid offsets and unknown Full routes before sending the URL', async () => {
  const f = fixture()
  await f.run()
  let calls = 0
  f.engine.http.fetch = async () => { calls++; return ok.value }
  for (const url of ['not a url', 'file:///etc/hosts', 'https://user:pw@example.org', 'https://localhost',
    'http://127.1', 'http://[::1]', 'http://169.254.169.254', 'https://intranet', 'https://app.internal.', 'http://printer.local']) {
    expect((await executionWebFetch(f.engine, { ...page, url }, f.controller.signal))?.deny).toContain('public')
  }
  expect((await executionWebFetch(f.engine, { ...page, offset: -1 }, f.controller.signal))?.deny).toContain('offset')
  expect((await executionWebFetch(f.engine, { ...page, agentId: 'unknown' }, f.controller.signal))?.deny).toBeTruthy()
  const cancelled = new AbortController()
  cancelled.abort()
  expect((await executionWebFetch(f.engine, page, cancelled.signal))?.deny).toContain('cancelled')
  expect(calls).toBe(0)
  // Cancel while the model is reading the page.
  f.engine.http.fetch = async url => {
    if (url === ollama) f.controller.abort()
    return { ...ok.value, text: JSON.stringify(url === ollama ? { content: [{ type: 'text', text: 'late' }] } : { content: 'page' }) }
  }
  expect((await executionWebFetch(f.engine, page, f.controller.signal))?.deny).toContain('cancelled')
  await f.finish(f.id)
  const native = fixture('subagent')
  expect(await executionWebFetch(native.engine, page, native.controller.signal)).toBeUndefined()
})

test('a step still running from another chat never lends its route to this chat', async () => {
  const check = { system: 'classifier policy', messages: [{ role: 'user', content: 'check' }], max_tokens: 64 }
  for (const enabled of [false, true]) {
    const f = fixture()
    const other = f.id + '-other'
    const agentId = f.id + '-worker'
    f.stored.set(`preferences:${other}`, { version: 1, value: { ...f.preferences, enabled } })
    f.stored.set(`preferences:${other}:endpoint`, 'http://other:11434')
    await f.step(agentId, 'claude-native', async () => {
      await f.step(f.id, 'claude-native', async model => {
        await f.send(model)
        f.setSessionId(other)
        const urls: string[] = []
        f.engine.http.fetch = async url => {
          urls.push(url)
          return { ...ok.value, text: JSON.stringify(url === ollama ? { content: [{ type: 'text', text: 'green' }] } : { content: 'page' }) }
        }
        // Either chat could have sent these, so neither route is safe.
        expect((await executionWebFetch(f.engine, page, f.controller.signal))?.deny).toContain('cancelled')
        expect((await f.send('claude-native', check)).deny).toContain('cancelled')
        expect(urls).toEqual([])
        expect(f.sent).toHaveLength(1)
        // A worker is known by its ID and keeps its own route.
        expect((await executionWebFetch(f.engine, { ...page, agentId }, f.controller.signal))?.result).toBeDefined()
      })
    }, agentId)
    await f.finish(agentId, agentId)
  }
})

const webSearch = { type: 'web_search_20250305', name: 'web_search', max_uses: 8 }
const query = { messages: [{ role: 'user', content: 'search' }], tools: [webSearch], stream: true }

test('a Claude step still running from another chat cannot carry this Full chat’s requests to Claude', async () => {
  for (const mode of ['off', 'subagent'] as const) {
    const f = fixture(mode === 'off' ? 'full' : mode)
    if (mode === 'off') f.preferences.enabled = false
    const other = f.id + '-other'
    f.stored.set(`preferences:${other}`, { version: 1, value: { ...f.preferences, enabled: true, mode: 'full' } })
    f.stored.set(`preferences:${other}:endpoint`, 'http://127.0.0.1:11434')
    await f.step(f.id, 'claude-native', async model => {
      f.setSessionId(other)
      const messages = [{ role: 'user', content: 'private to the Full chat' }]
      for (const body of [{ messages }, { messages, max_tokens: 64 }, { ...query, messages },
        { messages, stream: true, output_config: { format: { type: 'json_schema' } } }]) {
        expect((await f.send('claude-haiku', body)).deny).toContain('cancelled')
      }
      const count = f.request(model, undefined, { messages })
      expect((await f.fetch({ ...count, url: native + '/count_tokens' })).deny).toBeTruthy()
      expect(f.sent).toEqual([])
      // The old step's own request has its tools and keeps its route.
      expect(await f.send(model)).toBe(ok)
      expect(f.sent.map(request => request.url)).toEqual([native])
    })
  }
})

test('a check without an ID uses the running Full subagents’ server, never a newer one', async () => {
  const check = { system: 'classifier policy', messages: [{ role: 'user', content: 'check' }], max_tokens: 64 }
  const other = 'http://other:11434'
  for (const enabled of [true, false]) {
    const f = fixture('full', true)
    const start = async (name: string, model: string, endpoint = 'http://127.0.0.1:11434') => {
      f.preferences.model = model
      f.stored.set(`preferences:${f.id}:endpoint`, endpoint)
      await f.spawn(f.id + name, { background: true })
    }
    await start('-first', 'local-model')
    f.preferences.enabled = enabled
    // The chat has moved to another model and server, with no turn running.
    f.preferences.model = 'newer-model'
    f.stored.set(`preferences:${f.id}:endpoint`, other)
    expect(await f.send('claude-native', check)).toBe(ok)
    expect(f.sent.map(request => [request.url, bodyOf(request).model])).toEqual([[ollama, 'local-model']])
    // Prefer the local model when a cloud one shares its server.
    f.preferences.enabled = true
    await start('-second', 'hosted:cloud')
    f.preferences.enabled = enabled
    expect(await f.send('claude-native', check)).toBe(ok)
    expect(bodyOf(f.sent[1]).model).toBe('local-model')
    // Never guess between servers.
    f.preferences.enabled = true
    await start('-third', 'local-model', other)
    f.preferences.enabled = enabled
    expect((await f.send('claude-native', check)).deny).toBeTruthy()
    expect(f.sent).toHaveLength(2)
    for (const name of ['-first', '-second', '-third']) await f.finish(f.id + name, f.id + name)
  }
})

test('checks for a Full subagent stay on Ollama after the chat leaves Full', async () => {
  const check = { system: 'classifier policy', messages: [{ role: 'user', content: 'check' }], max_tokens: 64 }
  for (const mode of ['off', 'subagent'] as const) {
    const f = fixture('full', true)
    const agentId = f.id + '-worker'
    await f.spawn(agentId, { background: true })
    await f.step(agentId, 'claude-native', async model => { await f.send(model, undefined, agentId) }, agentId)
    if (mode === 'off') f.preferences.enabled = false
    else f.preferences.mode = mode
    // Between turns, then while the chat's own Claude turn is running.
    expect(await f.send('claude-native', check)).toBe(ok)
    await f.step(f.id, 'claude-native', async model => {
      expect(await f.send(model)).toBe(ok)
      expect(await f.send('claude-native', check)).toBe(ok)
    })
    expect(f.sent.map(request => request.url)).toEqual([ollama, ollama, native, ollama])
    await f.finish(agentId, agentId)
    await f.finish(f.id)
    expect(await f.send('claude-native', check)).toBe(ok)
    expect(f.sent.at(-1)?.url).toBe(native)
  }
})

test('WebSearch uses the requesting turn’s Ollama model and connection only until completion', async () => {
  const f = fixture('full', true)
  await f.run()
  f.preferences.enabled = false
  f.preferences.model = 'different-model'
  f.stored.set(`preferences:${f.id}:endpoint`, 'https://another.example')
  const request = f.request('claude-haiku', undefined, { ...query, metadata: { user_id: 'native-id' },
    tools: [{ ...webSearch, allowed_domains: [], blocked_domains: [] }] })
  expect(await f.fetch(request)).toBe(ok)
  expect(f.sent[1]?.url).toBe(ollama)
  expect(f.sent[1]?.init?.headers?.authorization).toBeUndefined()
  expect(f.sent[1]?.init?.headers?.['x-api-key']).toBeUndefined()
  expect(bodyOf(f.sent[1])).toEqual({ model: 'ollama-model', ...query })
  await f.finish(f.id)
  expect(await f.fetch(request)).toBe(ok)
  expect(f.sent[2]?.url).toBe(native)
})

test('a failed or restricted WebSearch never falls back to Claude or stops the next step', async () => {
  const f = fixture('subagent', true)
  const agentId = f.id + '-worker'
  await f.run({ agentId })
  const send = (tool: object) => f.send('claude-haiku', { ...query, tools: [tool] }, agentId)
  for (const field of ['allowed_domains', 'blocked_domains']) {
    expect((await send({ ...webSearch, [field]: ['example.org'] })).deny).toContain('domain restrictions')
  }
  f.respond = () => ({ value: { ...ok.value, ok: false, status: 403 } })
  expect((await send(webSearch)).deny).toContain('HTTP 403')
  f.respond = () => ok
  await f.run({ agentId, index: 1 })
  expect(f.sent.map(request => request.url)).toEqual([ollama, ollama, ollama])
  expect(bodyOf(f.sent[1]).tools).toEqual([webSearch])
  await f.finish(agentId, agentId)
})

test('native web search omits empty domain lists and preserves real restrictions', async () => {
  for (const { domains, expected } of [
    { domains: { allowed_domains: [], blocked_domains: [] }, expected: {} },
    { domains: { allowed_domains: ['ollama.com'], blocked_domains: [] }, expected: { allowed_domains: ['ollama.com'] } },
    { domains: { allowed_domains: [], blocked_domains: ['example.com'] }, expected: { blocked_domains: ['example.com'] } },
  ]) {
    const f = fixture('subagent')
    const tool = { type: 'web_search_20250305', name: 'web_search', ...domains }
    const body = { model: 'claude-haiku', tools: [tool], messages: [{ role: 'user', content: 'search' }] }
    const request = f.request(body.model, undefined, body)
    await f.fetch(request)
    const sent = bodyOf(f.sent[0])
    expect(f.sent[0]?.url).toBe(request.url)
    expect(f.sent[0]?.init?.headers).toEqual(request.init?.headers)
    expect(sent.model).toBe(body.model)
    expect(sent.messages).toEqual(body.messages)
    expect(sent.tools).toEqual([{ type: tool.type, name: tool.name, ...expected }])
  }
})

test('each turn checks capabilities once and pins the model through tool steps', async () => {
  const f = fixture()
  let checks = 0
  f.engine.http.fetch = async url => {
    if (url.endsWith('/api/show')) checks++
    return { ...ok.value, text: '{"capabilities":["tools"]}' }
  }
  await f.run()
  f.preferences.model = 'different-model'
  await f.run({ index: 1 })
  expect(checks).toBe(1)
  await f.run({ turnId: `${f.id}-new` })
  expect(checks).toBe(2)
  expect(f.sent.map(request => bodyOf(request).model)).toEqual(['ollama-model', 'ollama-model', 'different-model'])
})

type Append = Hook<'session.append'>
async function appendReply(f: ReturnType<typeof fixture>, uuid: string, content: Parameters<Append>[1]['message']['content'], agentId?: string) {
  const event = { agentId, door: 'response', uuid, message: { type: 'assistant', role: 'assistant', content } } as Parameters<Append>[1]
  await recordResponse(f.engine, event, (async () => ({ uuid, message: event.message })) as unknown as Parameters<Append>[2])
}

test('ordinary and workflow workers continue from their own replies when the transcript is empty', async () => {
  const f = fixture('subagent', true)
  f.session.messages = async () => []
  const workers = [`${f.id}-left`, `${f.id}-right`]
  await Promise.all(workers.map(async (agentId, index) => {
    const workflow = index === 0 ? { runId: f.id, agentIndex: 1 } : undefined
    await f.spawn(agentId, { workflow })
    await f.run({ agentId })

    let rowIndex = 0
    const append = (content: Parameters<Append>[1]['message']['content']) => appendReply(f, `${agentId}-${++rowIndex}`, content, agentId)
    const thinking = { type: 'thinking', thinking: agentId }
    const call = { type: 'tool_use', id: agentId, name: 'Read', input: { file_path: agentId } }
    const otherCall = { ...call, id: `${agentId}-parallel` }
    await append([thinking])
    await append([call, otherCall])
    const result = { role: 'user', content: [otherCall, call].map(tool => ({ type: 'tool_result', tool_use_id: tool.id, content: 'fixture' })) }
    const update = { role: 'system', content: [{ type: 'text', text: `context for ${agentId}` }] }
    await f.run({ agentId, index: 1, body: continuation([result, update]) })
    const followup = f.sent.map(bodyOf).find(body =>
      body.messages?.at(-1)?.content?.[0]?.text === update.content[0]!.text)
    expect(followup.messages).toEqual([{ role: 'user', content: 'hello' }, { role: 'assistant', content: [thinking, call, otherCall] }, result, update])

    await append([{ ...call, id: `${agentId}-next` }])
    // A previous step's result must not satisfy this step's tool call.
    const stale = { ...result, content: result.content.slice(0, 1) }
    await f.step(agentId, 'claude-native', async model => {
      const denied = await f.send(model, continuation([stale]), agentId)
      expect(denied.deny).toContain('could not be matched')
      expect(denied.deny).toContain(workflow ? 'Rerun the workflow.' : 'Rerun this subagent.')
      expect(denied.deny).not.toContain('/ollama model')
    }, agentId, 2)
  }))
  expect(f.sent).toHaveLength(4)
  expect(f.logs.filter(entry => entry.to === 'transcript')).toHaveLength(2)
  expect((await readView(f.engine)).notice).toBe('')
})

test('a missing main reply stays visible and gives recovery advice for the conversation', async () => {
  const f = fixture('full', true)
  f.session.messages = async () => []
  await f.run()
  await f.step(f.id, 'claude-native', async model => {
    const denied = await f.send(model, continuation())
    expect(denied.deny).toContain('Start a new conversation.')
    expect(denied.deny).not.toContain('/ollama model')
  }, undefined, 1)
  expect(f.sent).toHaveLength(1)
  expect(f.logs.find(log => log.to === 'transcript')!.text).toContain('The previous assistant response is unavailable.')
  expect((await readView(f.engine)).notice).toBe('')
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
    f.session.messages = async args => {
      reads.push(args)
      if (args.after) {
        if (branch === 'rewind') return { deny: 'missing row' }
        if (branch === 'advanced') return [hostReply, result]
        return [result]
      }
      return [replacement, hostReply, result]
    }
    await f.run()
    await appendReply(f, 'thinking', [thinking])
    await appendReply(f, 'tool', [branch === 'wrong call' ? { ...call, id: 'other' } : call])
    if (branch === 'compacted') await compact(f, { trigger: 'auto' })
    await f.run({ index: 1, body: continuation([result, update]) })
    const sent = bodyOf(f.sent.at(-1))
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
    f.session.messages = async args => {
      reads.push(args)
      return missing && args.last ? [user] : [reply, user]
    }
    await f.run()
    await f.run({ index: 1, body: continuation([user]) })
    expect(reads).toEqual([{ as: 'api', last: 2 }, ...(missing ? [{ as: 'api' }] : [])])
    expect(bodyOf(f.sent[1]).messages).toEqual([{ role: 'user', content: 'hello' }, reply, user])
  }
})

test('a fresh turn sends the exact user and system update once with its conversation history', async () => {
  for (const history of ['live', 'rewound', 'advanced'] as const) {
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
    f.session.messages = async args => {
      if (args.last) return [{ role: 'assistant', uuid: 'previous-row' }]
      if (args.after) {
        expect(args.after).toBe('previous-row')
        if (history === 'rewound') return { deny: 'row was rewound' }
        if (history === 'advanced') return [lastReply, followUp]
        return [followUp]
      }
      return [...prefix, lastReply, followUp]
    }

    await f.run({ body: { thread: { type: 'create' }, system, tools, messages: [first, earlierUpdate] } })
    await f.finish(f.id)
    await f.run({
      turnId: `${f.id}-next`,
      body: { thread: { type: 'continue', previous_message_id: 'msg_previous' }, messages: [decorated, effort] },
    })
    expect(f.sent).toHaveLength(2)
    expect(f.sent.at(-1)?.url).toBe(ollama)
    const sent = bodyOf(f.sent.at(-1))
    expect(sent.thread).toBeUndefined()
    expect(sent.system).toEqual(system)
    expect(sent.tools).toEqual(tools)
    expect(sent.messages).toEqual([...(history === 'live' ? [first, earlierUpdate] : prefix), lastReply, decorated, effort])
  }
})

test('tool continuations must match the preceding assistant call after either provider', async () => {
  for (const [mode, resultId] of [['full', 'call-1'], ['full', 'different-call'], ['subagent', 'call-1'], ['subagent', 'different-call']] as const) {
    const f = fixture(mode)
    await f.run()
    if (mode === 'subagent') {
      await f.finish(f.id)
      f.preferences.mode = 'full'
    }
    const reply = { role: 'assistant', content: [{ type: 'tool_use', id: 'call-1', name: 'Read', input: {} }] }
    const first = { role: 'user', content: 'hello' }
    f.session.messages = async () => [first, reply]
    const delta = [
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: resultId, content: 'fixture text' }] },
      { role: 'system', content: [{ type: 'text', text: 'updated context' }] },
    ]
    await f.step(f.id, 'claude-original', async model => {
      const result = await f.send(model, continuation(delta))
      if (resultId === 'call-1') {
        expect(result).toBe(ok)
        expect(bodyOf(f.sent.at(-1)).messages).toEqual([first, reply, ...delta])
      } else {
        expect(result.deny).toContain('tool results do not match')
        expect(f.sent).toHaveLength(1)
      }
    })
  }
})

test('a new chat cannot start a continuation with another chat’s system and tools', async () => {
  const f = fixture()
  await f.run()
  f.setSessionId('other-chat')
  f.stored.set('preferences:other-chat', { version: 1, value: f.preferences })
  await f.step('other-turn', 'claude-native', async model => {
    expect((await f.send(model, continuation())).deny).toContain('Retry this message.')
  })
  expect(f.sent).toHaveLength(1)
})

test('tool search updates the forwarded and cached tool definitions during continuation', async () => {
  const f = fixture()
  const system = [{ type: 'text', text: 'original system' }]
  const tools = [{ name: 'ToolSearch', input_schema: { type: 'object' } }]
  const loaded = [...tools, { name: 'WebSearch', input_schema: { type: 'object', properties: { query: { type: 'string' } } }, defer_loading: true }]
  const reply = { role: 'assistant', content: [{ type: 'tool_use', id: 'search-1', name: 'ToolSearch', input: { query: 'select:WebSearch' } }] }
  const delta = [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'search-1', content: [{ type: 'tool_reference', tool_name: 'WebSearch' }] }] }]
  await f.run({
    body: { system: [{ type: 'text', text: 'x-anthropic-billing-header: test' }, ...system], tools, messages: [{ role: 'user', content: 'search' }] },
  })
  const transcript = [{ role: 'user', content: 'search' }, reply, ...delta]
  f.session.messages = async () => transcript
  await f.run({ index: 1, body: { thread: { type: 'continue' }, tools: loaded, messages: delta } })
  const sent = bodyOf(f.sent.at(-1))
  expect(f.sent.at(-1)?.url).toBe(ollama)
  expect(sent.tools).toEqual(loaded)
  expect(sent.messages.at(-1)).toEqual(delta[0])

  transcript.push({ role: 'assistant', content: 'WebSearch is available.' })
  await f.run({ index: 2, body: continuation() })
  expect(f.sent).toHaveLength(3)
  expect(bodyOf(f.sent.at(-1)).tools).toEqual(loaded)
})

test('switching from Claude to a text-only model keeps the transcript and replaces images only in the request', async () => {
  const f = fixture('subagent')
  await f.run()
  await f.finish(f.id)
  f.preferences.mode = 'full'
  const image = { type: 'image', source: { type: 'base64', data: 'original' } }
  const text = { type: 'text', text: 'current branch' }
  const tool = { type: 'tool_result', tool_use_id: 'read', content: [image, text] }
  const transcript = [
    { role: 'user', content: [text, image] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'read', name: 'Read', input: {} }] },
    { role: 'user', content: [tool] },
    { role: 'assistant', content: 'answer' },
  ]
  const original = structuredClone(transcript)
  f.session.messages = async () => transcript
  await f.run({ turnId: `${f.id}-full`, body: continuation() })
  expect(f.sent[1]?.url).toBe(ollama)
  expect(bodyOf(f.sent[1]).tools).toEqual(bodyOf(f.sent[0]).tools)
  const marker = { type: 'text', text: '[Image omitted because this model cannot read images.]' }
  expect(bodyOf(f.sent[1]).messages).toEqual([
    { role: 'user', content: [text, marker] }, transcript[1],
    { role: 'user', content: [{ ...tool, content: [marker, text] }] }, transcript[3],
    { role: 'user', content: 'next' },
  ])
  expect(transcript).toEqual(original)
  await f.finish(`${f.id}-full`)
  f.engine.http.fetch = async () => ({ ...ok.value, text: '{"capabilities":["tools","vision"]}' })
  await f.run({ turnId: `${f.id}-vision`, body: { messages: transcript } })
  expect(bodyOf(f.sent[2]).messages).toEqual(original)
})

test('first use persists only the preferences and origin, even for a cloud account', async () => {
  const f = fixture()
  f.stored.clear()
  f.stored.set('preference-defaults-v1', { version: 2, value: f.preferences })
  f.engine.env.get = async key => key === 'OLLAMA_HOST' ? 'https://ollama.com:443/path' :
    key === 'OLLAMA_API_KEY' ? 'fixture-cloud-key' : undefined
  await f.run()
  await f.finish(f.id)
  const base = `preferences:${f.id}`
  expect(f.writes).toEqual([base, `${base}:endpoint`])
  expect(f.stored.get(base)).toEqual({ version: 2, value: f.preferences })
  expect(f.stored.get(`${base}:endpoint`)).toBe('https://ollama.com')
  expect(f.sent[0]?.init?.headers?.authorization).toBe('Bearer fixture-cloud-key')
})

test('a failed initial settings save prevents sending the conversation', async () => {
  for (const field of ['', ':endpoint']) {
    const f = fixture()
    f.stored.clear()
    f.stored.set('preference-defaults-v1', { version: 2, value: f.preferences })
    f.failWrite(`preferences:${f.id}${field}`)
    await f.step(f.id, 'claude-native', async model => {
      expect((await f.send(model)).deny).toContain('settings')
    })
    expect(f.sent).toEqual([])
    await f.finish(f.id)
  }
})

test('chat and worker requests with saved settings never write to files or the plugin store', async () => {
  for (const mode of ['full', 'subagent', 'off'] as const) {
    const f = fixture(mode === 'off' ? 'full' : mode)
    f.preferences.enabled = mode !== 'off'
    const agent = `${f.id}-worker`
    await f.run()
    await f.run({ agentId: agent })
    await f.finish(agent, agent)
    await f.finish(f.id)
    forgetChat(f.id)
    expect(f.sent).toHaveLength(2)
    expect(f.writes).toEqual([])
  }
})

test('a model switch keeps the current conversation even after a plugin reload', async () => {
  for (const reload of [false, true]) {
    const f = fixture()
    const system = [{ type: 'text', text: 'current instructions' }]
    const tools = [{ type: 'custom', name: 'Read', input_schema: {} }]
    const first = { role: 'user', content: 'hello' }
    const second = { role: 'user', content: 'next' }
    await f.run({ body: { thread: { type: 'create' }, system, tools, messages: [first] } })
    await f.finish(f.id)
    if (reload) forgetChat(f.id)
    f.preferences.model = 'ergo:cloud'
    await f.run({ turnId: `${f.id}-switch`, body: { thread: { type: 'continue' }, system, tools, messages: [second] } })
    expect(f.sent).toHaveLength(2)
    const body = bodyOf(f.sent[1])
    expect(body.model).toBe('ergo:cloud')
    expect(body.thread).toBeUndefined()
    expect(body.system).toEqual(system)
    expect(body.tools).toEqual(tools)
    expect(body.messages).toEqual([first, { role: 'assistant', content: [{ type: 'text', text: 'previous reply' }] }, second])
    expect(f.writes).toEqual([])
    await f.finish(`${f.id}-switch`)
    forgetChat(f.id)
  }
})

test('a resumed chat ignores old disk data and stops when the prompt or tools are missing', async () => {
  const f = fixture('full', true)
  await f.run()
  await f.finish(f.id)
  forgetChat(f.id)
  const key = JSON.stringify([f.id, 'main'])
  f.stored.set(`request-template-v1:${key}`, { version: 1, system: 'stale' })
  const partial = [{}, { system: 'prompt' }, { tools: [] }, { system: [{ type: 'text', text: 'x-anthropic-billing-header: test' }], tools: [] }]
  for (const [i, fields] of partial.entries()) {
    const id = `${f.id}-partial-${i}`
    await f.step(id, 'claude-native', async model => {
      const response = await f.send(model, { thread: { type: 'continue' }, messages: [{ role: 'user', content: 'next' }], ...fields })
      expect(response.deny).toContain('Retry this message.')
    })
    await f.finish(id)
  }
  expect((await readView(f.engine)).notice).toBe('')
  expect(f.sent).toHaveLength(1)
  await f.run({
    turnId: `${f.id}-fresh`,
    body: { thread: { type: 'create' }, system: 'fresh', tools: [], messages: [{ role: 'user', content: 'new' }] },
  })
  await f.run({ turnId: `${f.id}-fresh`, index: 1, body: continuation() })
  expect(bodyOf(f.sent.at(-1)).system).toBe('fresh')
  expect((await readView(f.engine)).notice).toBe('')
  expect(f.writes).toEqual([])
})

test('ending a chat retires uncompleted main turns but keeps an active worker pinned', async () => {
  const f = fixture()
  const worker = `${f.id}-worker`
  await f.run()
  await f.run({ agentId: worker })
  forgetChat(f.id) // The host never delivered turn.complete.
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, model: 'after-resume' } })
  await f.run()
  await f.run({ agentId: worker })
  expect(f.sent.map(request => bodyOf(request).model))
    .toEqual(['ollama-model', 'ollama-model', 'after-resume', 'ollama-model'])
  await f.finish(worker, worker)
  forgetChat(f.id)
})

test('a late response cannot repopulate history after a chat or worker ends', async () => {
  for (const end of ['clear', 'answer', 'worker']) {
    const f = fixture()
    const agent = end === 'worker' ? `${f.id}-worker` : undefined
    f.respond = async () => {
      if (end === 'clear') forgetChat(f.id)
      else await f.finish(f.id, agent)
      return ok
    }
    await f.run({ turnId: f.id, agentId: agent })
    expect((await readView(f.engine)).workers).toBeUndefined()
    await f.step(`${f.id}-resume`, 'claude-native', async model => {
      const result = await f.send(model, continuation(), agent)
      expect(result.deny).toContain(agent ? 'Rerun this subagent.' : 'Retry this message.')
    }, agent)
    expect(f.sent).toHaveLength(1)
  }
})

test('a cached prompt cannot restore the missing start of a capped transcript', async () => {
  const f = fixture('subagent')
  await f.run()
  await f.finish(f.id)
  f.preferences.mode = 'full'
  f.session.messages = async () => Array.from({ length: 4096 }, (_, i) =>
    ({ role: i % 2 ? 'assistant' : 'user', content: 'part of a long conversation' }))
  await f.step(`${f.id}-continue`, 'claude-native', async model => {
    expect((await f.send(model, continuation())).deny).toContain('only part of this conversation')
  })
  expect(f.sent).toHaveLength(1)
})

test('threaded tool results and new user input both survive normalized transcript reconstruction', async () => {
  const f = fixture()
  await f.run()
  const toolUse = { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: '/tmp/sample' } }
  const toolResult = { type: 'tool_result', tool_use_id: 'read-1', content: 'file contents' }
  const userText = { type: 'text', text: 'continue with that result' }
  f.session.messages = async () => [
    { role: 'user', content: [{ type: 'text', text: 'read the file' }] },
    { role: 'assistant', content: [toolUse] },
    { role: 'user', content: [toolResult, userText] },
  ]
  const delta = [{ role: 'user', content: [toolResult] }, { role: 'user', content: [{ ...userText, cache_control: { type: 'ephemeral' } }] }]
  await f.run({ index: 1, body: continuation(delta) })
  expect(f.sent[1]?.url).toBe(ollama)
  const messages = bodyOf(f.sent[1]).messages
  expect(messages.length).toBe(4)
  expect(messages[1].content).toEqual([toolUse])
  expect(messages.slice(2)).toEqual(delta)
})

test('concurrent and same-step retries cannot replay a stream or consume the next step', async () => {
  const f = fixture()
  f.respond = () => ({ value: { ...ok.value, isStreaming: true } })
  await f.step(f.id, 'claude-original', async model => {
    const request = f.request(model)
    const side = (headers: Record<string, string>) => f.fetch({ ...request, init: { ...request.init, headers } })
    expect(await side({ 'x-claude-1p-request-class': 'followup-generation' })).toMatchObject({ value: { isStreaming: true } })
    const results = await Promise.all([f.send(model), f.send(model)])
    expect(results.filter(r => r.deny)).toHaveLength(1)
    expect((await f.send(model)).deny).toContain('cannot be replayed')
    expect(await side({ 'anthropic-beta': 'auto-mode-classifier-2026' })).toMatchObject({ value: { isStreaming: true } })
    expect(f.sent.map(input => input.url)).toEqual([ollama, ollama, ollama])
  })
  await f.run({ index: 1, model: 'claude-original' })
  expect(f.sent[3]?.url).toBe(ollama)
})

test('Off passes ordinary Claude requests and custom provider requests through untouched on retry', async () => {
  const f = fixture('full', true)
  f.preferences.enabled = false
  for (const [model, provider] of [['claude-original', undefined], ['custom-provider', 'https://provider.example']] as const) {
    f.engine.env.get = async key => key === 'ANTHROPIC_BASE_URL' ? provider : undefined
    const body = provider ? { messages: [{ role: 'assistant', content: [{ type: 'thinking' }] }],
      tools: [{ type: 'web_search_20250305', allowed_domains: [] }] } : undefined
    const input = { ...f.request(model, undefined, body), url: provider ? provider + '/v1/messages' : native }
    const send = async () => {
      expect(await f.fetch(input)).toBe(ok)
      expect(f.sent.at(-1)).toBe(input)
    }
    await f.step(model, model, async () => { await send(); await send() })
    await f.finish(model)
    await send()
  }
  expect(f.writes).toEqual([])
})

test('Off cleans up unsigned thinking and empty search filters only on the outgoing Claude request', async () => {
  const f = fixture()
  f.preferences.enabled = false
  const signed = { type: 'thinking', thinking: 'signed', signature: 'signature' }
  const tool = { type: 'web_search_20250305', blocked_domains: ['example.com'] }
  const body = {
    messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'old' }, signed] }],
    tools: [{ ...tool, allowed_domains: [] }],
  }
  await f.step(f.id, 'claude-native', async model => {
    const input = f.request(model, undefined, body)
    expect(await f.fetch(input)).toBe(ok)
    expect(bodyOf(input)).toEqual({ model, ...body })
    expect(bodyOf(f.sent[0])).toEqual({ model, messages: [{ role: 'assistant', content: [signed] }], tools: [tool] })
  })
})

test('stale Ollama selections and unresolved aliases cannot reach Claude', async () => {
  const f = fixture()
  f.preferences.enabled = false
  for (const name of [f.preferences.model, 'uncached-model', 'default']) {
    await f.step(name, name, async model => { expect((await f.send(model)).deny).toContain('/model') })
    await f.finish(name)
  }
  expect((await f.send('previous:cloud')).deny).toContain('outside an active inference step')
  expect(f.sent).toEqual([])
  expect(f.logs.filter(log => log.to === 'transcript')).toEqual([])
})

type CompactInput = Parameters<Hook<'session.compact'>>[1]
type CompactNext = Parameters<Hook<'session.compact'>>[2]
const compactionUsage = { input_tokens: 70, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 7 }
function compactionRequest(input: FetchInput): FetchInput {
  return { ...input, init: { ...input.init, headers: { ...input.init?.headers, 'x-claude-code-compaction': 'true' } } }
}
async function compact(f: ReturnType<typeof fixture>, input: Omit<CompactInput, 'messages'>,
  send: () => Promise<FetchResult> = () => f.fetch(compactionRequest(f.request('claude-native', input.agentId)))) {
  let fetched: FetchResult | undefined
  const next = (async () => {
    fetched = await send()
    return fetched.deny === undefined ? { messages: [], usage: compactionUsage } : { skip: fetched.deny }
  }) as unknown as CompactNext
  const result = await executionCompact(f.engine, { ...input, messages: [] }, next)
  return { result, fetched }
}

test('unreadable chat settings stop inference and compaction without guessing the provider', async () => {
  const f = fixture()
  const key = `preferences:${f.id}`
  f.stored.set(key, { version: 2, value: { enabled: true } })
  expect((await f.send('claude-haiku')).deny).toContain('settings')
  const worker = `${f.id}-worker`
  for (const agentId of [undefined, worker]) {
    const turnId = agentId ?? f.id
    await f.step(turnId, 'claude-native', async model => {
      expect((await f.send(model, undefined, agentId)).deny).toContain('settings')
    }, agentId)
    const { fetched } = await compact(f, { trigger: 'auto', agentId })
    expect(fetched?.deny).toContain('settings')
    await f.finish(turnId, agentId)
  }
  expect(f.sent).toHaveLength(0)
  expect(f.writes).toEqual([])
  f.stored.set(key, { version: 2, value: f.preferences })
  await f.run({ turnId: `${f.id}-fixed` })
  expect(f.sent[0]?.url).toBe(ollama)
})

test('Full compacts a chat on a Claude model with Ollama while Subagents keeps it native', async () => {
  for (const mode of ['full', 'subagent'] as const) {
    const f = fixture(mode)
    await compact(f, { trigger: 'manual' })
    // Some providers omit the compaction header, leaving only the lifecycle hook.
    await compact(f, { trigger: 'manual' }, () => f.send('claude-native'))
    const expected = mode === 'full' ? 'ollama-model' : 'claude-native'
    expect(f.sent.map(request => bodyOf(request).model)).toEqual([expected, expected])
  }
})

test('Off checks the actual compaction model even after losing the Ollama catalog', async () => {
  const f = fixture('full', true)
  f.preferences.enabled = false
  const request = compactionRequest(f.request('previous:cloud'))
  const { result, fetched } = await compact(f, { trigger: 'manual' }, () => f.fetch(request))
  expect(fetched?.deny).toContain('Ollama routing is off')
  expect(result.skip).toBeDefined()
  const unannounced = await f.fetch(request)
  expect(unannounced.deny).toContain('outside an active inference step')
  expect(f.sent).toHaveLength(0)
})

test('compaction inside a routed step leaves the step free to send its own request', async () => {
  const f = fixture('full')
  await f.step(f.id, 'claude-native', async model => {
    const { fetched } = await compact(f, { trigger: 'auto' })
    expect(fetched?.deny).toBeUndefined()
    expect((await f.send(model)).deny).toBeUndefined()
  })
  expect(f.sent.map(input => bodyOf(input).model)).toEqual(['ollama-model', 'ollama-model'])
})

test('a routed subagent compacts its own transcript on its captured model', async () => {
  const f = fixture('subagent')
  const agentId = `${f.id}-worker`
  await f.spawn(agentId)
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, model: 'other-model' } })
  await compact(f, { trigger: 'auto', agentId })
  expect(f.sent[0]?.url).toBe(ollama)
  expect(bodyOf(f.sent[0]).model).toBe('ollama-model')

  await compact(f, { trigger: 'auto', agentId: `${f.id}-native` })
  expect(f.sent[1]?.url).toBe(native)
})

test('overlapping compactions require an owner before routing a transcript', async () => {
  const f = fixture('subagent')
  const agentId = `${f.id}-worker`
  await f.run({ agentId })
  await compact(f, { trigger: 'manual' }, async () => {
    const { fetched } = await compact(f, { trigger: 'auto', agentId }, () =>
      f.fetch(compactionRequest(f.request('claude-native'))))
    expect(fetched?.deny).toContain('compaction')
    return ok
  })
  expect(f.sent).toHaveLength(1)
  await f.finish(agentId, agentId)
})

test('a failed Ollama call does not forward a literal default alias in a native side request', async () => {
  const f = fixture()
  f.respond = () => ({ value: { ...ok.value, status: 503, ok: false } })
  await f.step(f.id, 'ollama-model', async model => {
    const result = await f.send(model)
    expect(result.deny).toContain('/ollama model')
  })
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]?.url).toBe(ollama)
  expect(bodyOf(f.sent[0]).model).toBe('ollama-model')
  const request = f.request('default')
  const auxiliary = await f.fetch({ ...request, init: { ...request.init, headers: { ...request.init?.headers, 'anthropic-beta': 'auto-mode-classifier-2026' } } })
  expect(auxiliary.deny).toContain('/model')
  expect(f.sent).toHaveLength(1)
})

test('returning from Full rebuilds only the first Claude request, even across reloads', async () => {
  const f = fixture('full', true)
  await f.run({ model: 'claude-old' })
  await f.finish(f.id)
  forgetChat(f.id)
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, enabled: false } })
  const delta = { thread: { type: 'continue', previous_message_id: 'msg_ollama' }, messages: [{ role: 'user', content: 'next' }] }
  await f.step(`${f.id}-partial`, 'claude-selected', async model => {
    expect((await f.send(model, delta)).deny).toContain('Retry this message.')
    expect(f.sent).toHaveLength(1)
  })
  await f.step(`${f.id}-native`, 'claude-selected', async model => {
    expect(model).toBe('claude-selected')
    f.session.messages = async () => [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'unsigned' }, { type: 'text', text: 'prior answer' }] },
    ]
    expect(await f.send(model, { ...delta, system: 'prompt', tools: [] })).toBe(ok)
  })
  expect(f.sent[1]?.url).toBe(native)
  const body = bodyOf(f.sent[1])
  expect(body.model).toBe('claude-selected')
  expect(body.thread).toEqual({ type: 'create' })
  expect(body.messages.map((m: { content: unknown }) => m.content)).toEqual(['hello', [{ type: 'text', text: 'prior answer' }], 'next'])
  await f.finish(`${f.id}-native`)
  forgetChat(f.id)
  await f.step(`${f.id}-later`, 'claude-selected', async model => {
    expect(await f.send(model, continuation())).toBe(ok)
    expect(bodyOf(f.sent.at(-1)).thread.type).toBe('continue')
  })
})

test('Full sends the main request and parallel native Haiku agents to the selected Ollama model', async () => {
  const f = fixture()
  const selected = 'deepseek-v4.1-flash:cloud'
  f.stored.set(`preferences:${f.id}:model`, { version: 1, value: selected })
  await f.run({ model: 'claude-opus' })
  const ids = [`${f.id}-haiku-a`, `${f.id}-haiku-b`]
  await Promise.all(ids.map(id => f.spawn(id, { model: 'haiku', subagentType: 'general-purpose' }, 'claude-haiku-resolved')))
  // Switching the model after launch affects new work only.
  f.stored.set(`preferences:${f.id}:model`, { version: 1, value: 'kimi-k3.1-pro:cloud' })
  await Promise.all(ids.map(agentId => f.run({ turnId: `${agentId}-turn`, agentId, model: 'claude-haiku-resolved' })))
  expect(f.sent.every(request => request.url === ollama)).toBe(true)
  expect(f.sent.map(request => bodyOf(request).model)).toEqual([selected, selected, selected])
  await f.run({ turnId: `${f.id}-next`, model: 'claude-opus' })
  expect(bodyOf(f.sent[3]).model).toBe('kimi-k3.1-pro:cloud')
})

test('parallel workers keep their model through tool-result and inline-system continuations', async () => {
  const f = fixture('subagent')
  const ids = [`${f.id}-system-a`, `${f.id}-system-b`]
  const replies = new Map<string, object>()
  f.session.messages = async args => [
    { role: 'user', content: [{ type: 'text', text: 'normalized initial prompt' }] },
    replies.get(args.agentId ?? ''),
    { role: 'user', content: [{ type: 'text', text: 'normalized pending results' }] },
  ]
  await Promise.all(ids.map(async agentId => {
    await f.spawn(agentId, { model: 'claude-worker' })
    const inline = { role: 'system', content: [{ type: 'text', text: `initial context ${agentId}` }] }
    const worker = { turnId: `${agentId}-turn`, agentId, model: 'claude-worker' }
    const body = bodyOf(f.request(worker.model))
    body.messages.push(inline)
    await f.run({ ...worker, body })
    for (let index = 1; index <= 2; index++) {
      const callIds = [`${agentId}-${index}-read-a`, `${agentId}-${index}-read-b`]
      replies.set(agentId, { role: 'assistant', content: callIds.map(id => ({ type: 'tool_use', id, name: 'Read', input: { file_path: '/tmp/sample' } })) })
      const delta = [
        { role: 'user', content: callIds.map(tool_use_id => ({ type: 'tool_result', tool_use_id, content: 'read output' })) },
        { role: 'system', content: [{ type: 'text', text: `native reminder ${index}` }] },
      ]
      await f.run({ ...worker, index, body: continuation(delta) })
      // Only the initial system context identifies the worker on the wire.
      const own = f.sent.map(bodyOf).findLast(body => body.messages[1]?.content?.[0]?.text === inline.content[0]!.text)
      expect(own.messages[1]).toEqual(inline)
      expect(own.messages.slice(-2)).toEqual(delta)
      expect(own.messages.filter((message: { role: string }) => message.role === 'assistant').length).toBe(index)
    }
  }))
  expect(f.sent).toHaveLength(6)
  expect(f.sent.every(request => request.url === ollama)).toBe(true)
  expect(f.sent.every(request => bodyOf(request).model === 'ollama-model')).toBe(true)
})

test('connection and policy errors keep request data out of logs and denials', async () => {
  for (const phase of ['connection', 'transport', 'restriction']) {
    const f = fixture()
    if (phase === 'connection') f.stored.set(`preferences:${f.id}:endpoint`, 123)
    f.respond = () => { throw new Error('secret transport token') }
    await f.step(f.id, 'claude-original', async model => {
      const body = bodyOf(f.request(model))
      body.messages[0].content = 'secret prompt'
      if (phase === 'restriction') body.tools.push({ type: 'web_search_20250305', name: 'web_search', allowed_domains: ['private.example'] })
      const { deny } = await f.send(model, body)
      expect(deny).toContain(phase === 'restriction' ? 'domain restrictions' : 'Settings → Advanced')
      expect(JSON.stringify([deny, ...f.logs])).not.toMatch(/secret|private\.example|native-key/)
    })
    expect(f.sent).toHaveLength(phase === 'transport' ? 1 : 0)
    expect(f.diagnostic()).toEqual({ requestId: null, responseBody: null })
  }
})

test('cloud error bodies redact credentials and stay out of denials and UI state', async () => {
  for (const phase of ['preparation', 'response'] as const) {
    const f = fixture('full', true)
    f.stored.set(`preferences:${f.id}:endpoint`, 'https://ollama.com')
    f.engine.env.get = async name => name === 'OLLAMA_API_KEY' ? 'cloud-key-123' : undefined
    const errorBody = '{"error":"backend runner crashed","detail":"cloud-key-123","api_key":"another-key"}'
    const response = { ...ok.value, ok: false, status: 429, text: errorBody }
    if (phase === 'preparation') f.engine.http.fetch = async () => response
    f.respond = () => ({ value: response })
    await f.step(f.id, 'claude-native', async model => {
      const result = await f.send(model)
      expect(result.deny).toContain('HTTP 429')
      expect(result.deny).toContain('Rate limit')
      expect(result.deny).not.toContain('backend runner crashed')
      expect(await f.send(model)).toEqual(result)
    })
    expect(f.sent).toHaveLength(phase === 'preparation' ? 0 : 1)
    expect(f.diagnostic().responseBody).toBe('{"error":"backend runner crashed","detail":"[REDACTED]","api_key":"[REDACTED]"}')
    expect(f.logs.some(log => /cloud-key-123|another-key/.test(log.text))).toBe(false)
    expect(f.logs.filter(log => log.to === 'transcript').some(log => log.text.includes('backend runner crashed'))).toBe(false)
    expect((await readView(f.engine)).notice).not.toContain('backend runner crashed')
  }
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
    f.respond = () => ({ value: response })
    await f.step(f.id, 'claude-native', async model => {
      const result = await f.send(model)
      expect(result.deny).toContain('HTTP 500')
      expect(await f.send(model)).toEqual(result)
    })
    expect(f.sent).toHaveLength(phase === 'preparation' ? 0 : 1)
  }
})

test('a disconnected subagent stops at the saved address while the native main chat can continue', async () => {
  const f = fixture('subagent', true)
  f.stored.set(`preferences:${f.id}:endpoint`, 'http://127.0.0.1:49172')
  f.engine.http.fetch = async () => { throw new Error('unreachable') }
  const agentId = `${f.id}-worker`
  await f.spawn(agentId)
  await f.step(`${f.id}-newer`, 'claude-native', async () => {})
  await f.step(agentId, 'claude-native', async model => {
    const failure = await f.send(model, undefined, agentId)
    expect(failure.deny).toContain("Can't reach Ollama at 127.0.0.1:49172")
    expect(failure.deny).toContain('Settings → Advanced')
    expect(await f.send('claude-native', undefined, agentId)).toEqual(failure)
  }, agentId)
  expect(f.sent).toHaveLength(0)
  await f.finish(agentId, agentId, 'error')
  const visible = f.logs.filter(log => log.to === 'transcript')
  expect(visible).toHaveLength(1)
  expect(visible[0]!.text).toContain("Ollama subagent failed (ollama-model). Can't reach Ollama at 127.0.0.1:49172")
  await f.run({ turnId: `${f.id}-main` })
  expect(f.sent.map(request => request.url)).toEqual([native])
})

test('completion-only errors surface for Ollama while cancellation and native turns stay quiet', async () => {
  for (const [mode, reason] of [['full', 'error'], ['full', 'aborted'], ['subagent', 'error']] as const) for (const newStep of [false, true]) {
    const f = fixture(mode, true)
    f.respond = () => ({ value: { ...ok.value, headers: { 'x-request-id': 'completed-request' } } })
    await f.run()
    if (newStep) await f.step(f.id, 'claude-native', async () => {}, undefined, 1)
    await f.finish(f.id, undefined, reason)
    expect((await readView(f.engine)).routingWarning).toBeUndefined()
    const visible = f.logs.filter(log => log.to === 'transcript')
    if (mode === 'full' && reason === 'error') {
      expect(visible).toHaveLength(1)
      expect(visible[0]!.text).toContain('Claude Code reported an API error')
      expect(f.diagnostic()).toEqual({ requestId: newStep ? null : 'completed-request', responseBody: null })
    } else expect(visible).toHaveLength(0)
  }
})

test('a host denial is preserved and cannot trigger a native or Ollama retry', async () => {
  const f = fixture()
  const denied = { deny: 'Stopped by the host policy.' }
  f.respond = () => denied
  await f.step(f.id, 'claude-original', async model => {
    expect(await f.send(model)).toBe(denied)
    expect(await f.send('claude-original')).toEqual(denied)
  })
  expect(f.sent).toHaveLength(1)
})

test('unsupported threaded requests and malformed bodies never leak to native inference', async () => {
  for (const body of ['{broken', 'null', '{"tools":{}}', '{"tools":[null]}', '{"thread":null}', '{"messages":{}}', '{"system":[null]}',
    JSON.stringify({ model: 'ollama-model', thread: { type: 'unknown' }, messages: [{ role: 'user', content: 'next' }] })]) {
    const f = fixture()
    await f.step(f.id, 'claude-original', async model => {
      const request = f.request(model)
      const result = await f.fetch({ ...request, init: { ...request.init, body } })
      expect(result.deny).toContain('/ollama model')
    })
    expect(f.sent).toHaveLength(0)
  }
})

test('a failed capability lookup stops the turn without a second lookup or an inference request', async () => {
  const f = fixture()
  let calls = 0
  f.engine.http.fetch = async url => {
    if (url.endsWith('/api/show')) calls++
    throw new Error('unreachable')
  }
  await f.step(f.id, 'claude-native', async model => {
    expect((await f.send(model)).deny).toContain("Can't reach Ollama")
  })
  expect(calls).toBe(1)
  expect(f.sent).toHaveLength(0)
})

test('a later success clears routing and connection warnings but keeps settings notices', async () => {
  const f = fixture('full', true)
  const endpoint = 'http://127.0.0.1:11434'
  await updateView(f.engine, state => ({ ...state, endpoint, notice: 'Could not save this change. Try again.' }))
  // A parallel worker's request neither counts for a missed turn nor clears its warning.
  const worker = `${f.id}-worker`
  const missed = `${f.id}-missed`
  await f.step(missed, 'claude-native', () => f.run({ agentId: worker }))
  await f.finish(missed)
  await f.finish(worker, worker)
  expect((await readView(f.engine)).routingWarning?.turnId).toBe(missed)
  await updateView(f.engine, state => ({ ...state, connectionIssue: new OllamaConnectionError(endpoint).message }))
  await f.run({ turnId: `${f.id}-saved` })
  expect((await readView(f.engine)).connectionIssue).toBeUndefined()
  // A later tool step without a request doesn't undo the earlier acceptance.
  await f.step(`${f.id}-saved`, 'claude-native', async () => {}, undefined, 1)
  await f.finish(`${f.id}-saved`)
  expect((await readView(f.engine)).routingWarning).toBeUndefined()
  expect((await readView(f.engine)).notice).toBe('Could not save this change. Try again.')
})

test('an error arriving after a chat switch stays out of the new conversation', async () => {
  const f = fixture('full', true)
  f.respond = async () => {
    f.setSessionId('other-chat')
    await updateView(f.engine, state => ({ ...state, notice: 'Retrying now' }))
    return { value: { ...ok.value, status: 404, ok: false } }
  }
  await f.step(f.id, 'claude-native', async model => {
    expect((await f.send(model)).deny).toContain('HTTP 404')
  })
  expect((await readView(f.engine)).notice).toBe('Retrying now')
  expect(f.logs.filter(log => log.to === 'transcript')).toHaveLength(0)
})
