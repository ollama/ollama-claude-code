import { expect, test } from 'claude-code/testing'
import type { EngineInterface, Hook } from 'claude-code'
import type { Preferences } from '../types'
import { executionCompact, executionComplete, executionFetch, executionSpawn, executionStep, forgetChat, recordResponse } from '../hooks/execution'
import { readView, updateView } from '../hooks/runtime'
import { OllamaConnectionError } from '../hooks/ollama'

// Direct hook fixtures exercise the local routing decisions. They do not claim
// to simulate native transport, permissions or the host's streaming reader.
type FetchInput = Parameters<Hook<'http.fetch'>>[1]
type FetchNext = Parameters<Hook<'http.fetch'>>[2]
const ok = { value: { status: 200, ok: true, headers: {}, text: '{}' } }

function bodyOf(input: FetchInput | undefined) {
  return JSON.parse(String(input?.init?.body))
}

let sequence = 0
function fixture(mode: Preferences['mode'] = 'full', reporting = false) {
  const id = `execution-${++sequence}`
  let sessionId = id
  let sessionModel = 'claude-native'
  const preferences: Preferences = { enabled: true, mode, model: 'ollama-model' }
  const stored = new Map<string, unknown>([[`preferences:${id}`, { version: 1, value: preferences }]])
  const states = new Map<string, { value: unknown; version: number }>()
  const logs: { text: string; to: string }[] = []
  const writes: string[] = []
  const store = {
    get: async (key: string) => stored.get(key),
    set: async (key: string, value: unknown) => { writes.push(key); stored.set(key, value) },
    keys: async () => [...stored.keys()],
    delete: async (key: string) => { stored.delete(key) },
  }
  const engine = {
    ui: { log: (text: string, options?: { to?: string }) => logs.push({ text, to: options?.to ?? 'transcript' }) },
    session: { id: async () => sessionId, model: async () => sessionModel, messages: async () => [{ role: 'user', content: 'hello' }, { role: 'assistant', content: [{ type: 'text', text: 'previous reply' }] }] },
    store,
    fs: { write: async (path: string) => { writes.push(path) } },
    process: { hookEnv: async () => ({ CLAUDE_PLUGIN_DATA: '/plugin-data' }) },
    env: { get: async () => undefined },
    settings: { read: async () => ({}) },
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
  const transport = Object.assign(async (input: FetchInput) => { sent.push(input); return ok }, {
    signal: controller.signal, origin: { plugin: 'engine', tier: 'core' },
  }) as unknown as FetchNext
  const request = (model: string, agentId?: string): FetchInput => ({
    url: 'https://api.anthropic.com/v1/messages',
    init: { method: 'POST', headers: { authorization: 'native-secret', 'x-api-key': 'native-key', ...(agentId ? { 'x-claude-code-agent-id': agentId } : {}) }, body: JSON.stringify({ model, system: 'instructions', messages: [{ role: 'user', content: 'hello' }], tools: [{ type: 'custom', name: 'Read', input_schema: {} }] }) },
  })
  async function step(turnId: string, nativeModel: string, action: (model: string) => Promise<void>, agentId?: string, index = 0) {
    const downstream = async function* (e: { model: string }) {
      await action(e.model)
      yield { kind: 'text', index: 0, text: 'done' }
      return { turnId, index, answer: 'done', toolUses: [], stopReason: 'end_turn' as const }
    }
    const stream = executionStep(engine, { turnId, index, model: nativeModel, messageCount: 1, ...(agentId ? { agentId } : {}) }, downstream as unknown as Parameters<Hook<'turn.step'>>[2])
    for await (const _chunk of stream) { /* drain */ }
  }

  function send(model: string, fields?: object, agentId?: string) {
    const input = request(model, agentId)
    const init = fields ? { ...input.init, body: JSON.stringify({ model, ...fields }) } : input.init
    return executionFetch(engine, { ...input, init }, transport)
  }

  function continueWith(model: string, messages: unknown[] = [{ role: 'user', content: 'next' }], agentId?: string) {
    return send(model, { thread: { type: 'continue' }, messages }, agentId)
  }

  function run(turnId = id, agentId?: string, index = 0) {
    return step(turnId, 'claude-native', async model => {
      expect(await send(model, undefined, agentId)).toBe(ok)
    }, agentId, index)
  }

  function finish(turnId: string, agentId?: string, action?: () => Promise<void>) {
    return executionComplete(engine, { turnId, agentId, answer: 'done', durationMs: 1, isAborted: false, reason: 'answer' },
      (async () => { await action?.(); return { text: 'done' } }) as unknown as Parameters<Hook<'turn.complete'>>[2])
  }

  return {
    id, engine, preferences, stored, writes, controller, sent, transport, logs,
    request, step, send, continueWith, run, finish,
    setSessionId: (value: string) => { sessionId = value },
    setSessionModel: (value: string) => { sessionModel = value },
  }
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
  expect(f.sent[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')
  expect(bodyOf(f.sent[0])).toMatchObject({ model: 'ollama-model', output_config: { effort: 'low' } })
})

test('interrupted streams preserve the original error and never replay', async () => {
  const f = fixture('full', true)
  const transport = Object.assign(async (input: FetchInput) => {
    f.sent.push(input)
    return { value: { ...ok.value, headers: { 'X-Request-ID': 'interrupted-request' }, text: '', isStreaming: true as const } }
  }, { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  const error = new Error('secret stream detail')
  let caught: unknown
  try {
    await f.step(f.id, 'claude-native', async model => {
      await executionFetch(f.engine, f.request(model), transport)
      throw error
    })
  } catch (failure) { caught = failure }
  expect(caught).toBe(error)
  expect(JSON.parse(f.logs.find(log => log.to === 'debug')!.text.replace('Ollama failure: ', ''))).toEqual({ requestId: 'interrupted-request', responseBody: null })
  expect(f.sent).toHaveLength(1)
  const message = f.logs.find(log => log.to === 'transcript')!.text
  expect(message).toContain('interrupted')
  expect(message).not.toContain(error.message)
  expect((await readView(f.engine)).notice).toBe('')
})

test('HTTP failures stop routed requests, retain Ollama selection, and never replay on Claude', async () => {
  for (const status of [400, 429, 503]) {
    const f = fixture('full', true)
    const next = Object.assign(async (e: FetchInput) => {
      f.sent.push(e)
      return { value: { ...ok.value, status, ok: false, text: 'secret response body' } }
    }, { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
    await f.step(f.id, 'claude-original', async model => {
      const result = await executionFetch(f.engine, f.request(model), next)
      expect(result.deny).toContain(`HTTP ${status}`)
      expect(result.deny).toContain('/ollama model')
      const message = f.logs.find(log => log.to === 'transcript')!.text
      expect(message).toContain(`HTTP ${status}`)
      expect(message).not.toContain('secret response body')
      expect((await readView(f.engine)).notice).toBe('')
      await updateView(f.engine, state => ({ ...state, notice: 'Retrying now' }))
      const retry = await executionFetch(f.engine, f.request('claude-original'), next)
      expect(retry).toEqual(result)
      expect((await readView(f.engine)).notice).toBe('Retrying now')
    })
    await f.step(f.id, 'claude-original', async model => {
      expect(model).toBe('claude-original')
      expect((await executionFetch(f.engine, f.request(model), next)).deny).toContain('/ollama model')
    }, undefined, 1)
    expect(f.sent).toHaveLength(1)
    expect(f.sent[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')
    expect(f.writes).toEqual([])
    expect(f.sent[0]?.init?.headers?.authorization).toBe(undefined)
    expect(f.sent[0]?.init?.headers?.['x-api-key']).toBe(undefined)
    // A fresh turn captures an explicit model change without inheriting failure.
    f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, enabled: false } })
    await f.step(`${f.id}-changed`, 'claude-new', async model => {
      expect(model).toBe('claude-new')
      await f.send(model)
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
  await f.run(first, first, 1)
  f.preferences.model = 'second-model'
  await f.run(second, second)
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
    f.engine.session.messages = (async (args: { agentId?: string }) => {
      expect(args).toEqual({ agentId, as: 'api' })
      return [prompt, reply, results]
    }) as unknown as typeof f.engine.session.messages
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
  const spawn = { parentModel: 'claude-native', prompt: 'Work', description: 'Work', subagentType: 'Explore' } as Parameters<Hook<'agent.spawn'>>[1]
  const resume = { ...spawn, prompt: 'Continue', resume: { agentId } }
  async function start(input: typeof spawn) {
    await executionSpawn(f.engine, input, (async (received: typeof spawn) => {
      expect(received).toEqual(input)
      return { agentId, model: 'claude-native' }
    }) as unknown as Parameters<Hook<'agent.spawn'>>[2])
  }
  await f.run()
  await start(spawn)
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, model: 'replacement' } })
  await f.finish(f.id)
  await start(resume)
  await f.run(agentId, agentId)
  await f.finish(agentId, agentId)
  await start(resume)
  await f.run(`${agentId}-next`, agentId)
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
      await executionFetch(f.engine, f.request(mainModel), f.transport)
      await executionFetch(f.engine, forkRequest(f, forkModel), f.transport)
    })
  }, agentId)
  await f.finish(`${f.id}-fork`, agentId)
  await executionFetch(f.engine, forkRequest(f, 'claude-native'), f.transport)
  expect(f.sent.map(request => [request.url, bodyOf(request).model])).toEqual([
    ['https://api.anthropic.com/v1/messages', 'claude-native'],
    ['http://127.0.0.1:11434/v1/messages', 'ollama-model'],
    ['https://api.anthropic.com/v1/messages', 'claude-native'],
  ])
})

test('ambiguous fork requests cannot fall through to Claude while routing is enabled', async () => {
  for (const enabled of [true, false]) {
    const f = fixture('full')
    f.preferences.enabled = enabled
    await f.step(`${f.id}-first`, 'claude-native', async () => {
      await f.step(`${f.id}-second`, 'claude-native', async model => {
        const result = await executionFetch(f.engine, forkRequest(f, model), f.transport)
        if (enabled) expect(result.deny).toContain('subagent')
        else expect(result).toBe(ok)
      }, `${f.id}-second-fork`)
    }, `${f.id}-first-fork`)
    expect(f.sent).toHaveLength(enabled ? 0 : 1)
  }
})

test('a worker keeps its own history until the matching turn completes', async () => {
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
    const send = () => f.step(replacement, 'claude-native', async model => {
      if (!duringCallback) await f.finish(old, agentId)
      await f.send(model, undefined, agentId)
    }, agentId)
    if (duringCallback) await f.finish(old, agentId, send)
    else await send()
    expect(bodyOf(f.sent[0]).model).toBe('replacement')
    await f.step(replacement, 'claude-native', async model => {
      expect(await f.continueWith(model, undefined, agentId)).toBe(ok)
    }, agentId, 1)
    await f.finish(replacement, agentId)
    await f.step(`${f.id}-later`, 'claude-native', async model => {
      expect((await f.continueWith(model, undefined, agentId)).deny).toContain('Rerun this subagent.')
    }, agentId)
    expect(f.sent).toHaveLength(2)
  }
})

test('a late completion from a different main turn cannot unroute an active step', async () => {
  const f = fixture()
  await f.step(f.id, 'claude-native', async model => {
    await executionComplete(f.engine, { turnId: 'unknown', answer: '', durationMs: 1, isAborted: true, reason: 'aborted' },
      (async () => ({})) as unknown as Parameters<Hook<'turn.complete'>>[2])
    await f.send(model)
  })
  expect(f.sent[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')
})

test('Off and Subagents preserve native model changes and let Claude continue after a reload', async () => {
  for (const enabled of [false, true]) {
    const f = fixture('subagent')
    f.preferences.enabled = enabled
    for (const [index, nativeModel] of ['claude-original', 'claude-native-fallback'].entries()) {
      await f.step(f.id, nativeModel, async model => {
        expect(model).toBe(nativeModel)
        await f.send(model)
      }, undefined, index)
      expect(f.sent[index]?.url).toBe('https://api.anthropic.com/v1/messages')
      expect(bodyOf(f.sent[index]).model).toBe(nativeModel)
    }
    await f.finish(f.id)
    forgetChat(f.id)
    const delta = { thread: { type: 'continue', previous_message_id: 'msg_claude' }, messages: [{ role: 'user', content: 'next' }] }
    await f.step(`${f.id}-reload`, 'claude-native-fallback', async model => {
      expect(await f.send(model, delta)).toBe(ok)
      expect(bodyOf(f.sent.at(-1))).toEqual({ model, ...delta })
    })
  }
})

test('a conversation with a different model stops before either provider receives it', async () => {
  const f = fixture()
  await f.step(f.id, 'claude-original', async model => {
    const mismatch = await executionFetch(f.engine, f.request('claude-unrelated'), f.transport)
    expect(mismatch.deny?.includes('did not match')).toBe(true)
    const retry = await f.send(model)
    expect(retry.deny).toEqual(mismatch.deny)
  })
  expect(f.sent).toEqual([])
})

test('a side request cannot consume the default step or bypass the replay guard', async () => {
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
      expect((await executionFetch(f.engine, side, f.transport)).deny).toBeUndefined()
      expect((await executionFetch(f.engine, main, f.transport)).deny).toBeUndefined()
      expect((await executionFetch(f.engine, side, f.transport)).deny).toBeUndefined()
      expect((await executionFetch(f.engine, main, f.transport)).deny).toContain('cannot be replayed')
    })
    expect(f.sent.map(request => bodyOf(request).model)).toEqual(['claude-small', 'ollama-model', 'claude-small'])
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
  expect(f.sent.map(request => bodyOf(request).model)).toEqual(['ollama-model', 'ollama-model'])
})

test('classifier requests stay native and omit thinking-only Ollama replies', async () => {
  const f = fixture()
  const followUp = { role: 'user', content: 'try again' }
  await f.step(f.id, 'claude-original', async model => {
    for (const requested of [model, 'claude-classifier']) {
      const request = f.request(requested)
      const body = bodyOf(request)
      body.messages.push({ role: 'assistant', content: [{ type: 'thinking', thinking: 'unfinished' }] }, followUp)
      const headers = { ...request.init?.headers, 'anthropic-beta': 'auto-mode-classifier-2026' }
      await executionFetch(f.engine, { ...request, init: { ...request.init, headers, body: JSON.stringify(body) } }, f.transport)
    }
  })
  const bodies = f.sent.map(request => bodyOf(request))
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
    const sent = bodyOf(f.sent[0])
    expect(f.sent[0]?.url).toBe(request.url)
    expect(f.sent[0]?.init?.headers).toEqual(request.init?.headers)
    expect(sent.model).toBe(body.model)
    expect(sent.messages).toEqual(body.messages)
    expect(sent.tools).toEqual([{ type: tool.type, name: tool.name, ...expected }])
  }
})

test('a model change takes effect on the next turn', async () => {
  const f = fixture()
  await f.step(f.id, 'claude-original', async model => {
    expect(model).toBe('claude-original')
    await f.send(model)
  })
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, model: 'different-model' } })
  await f.step(f.id, 'claude-fallback', async model => {
    expect(model).toBe('claude-fallback')
    await f.send(model)
  }, undefined, 1)
  await f.run(`${f.id}-new`)
  expect(f.sent.map(request => bodyOf(request).model)).toEqual(['ollama-model', 'ollama-model', 'different-model'])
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
    await f.run(agentId, agentId)

    let rowIndex = 0
    const append = (content: Parameters<Append>[1]['message']['content']) => appendReply(f, `${agentId}-${++rowIndex}`, content, agentId)
    const thinking = { type: 'thinking', thinking: agentId }
    const call = { type: 'tool_use', id: agentId, name: 'Read', input: { file_path: agentId } }
    const otherCall = { ...call, id: `${agentId}-parallel` }
    await append([thinking])
    await append([call, otherCall])
    const result = { role: 'user', content: [otherCall, call].map(tool => ({ type: 'tool_result', tool_use_id: tool.id, content: 'fixture' })) }
    const update = { role: 'system', content: [{ type: 'text', text: `context for ${agentId}` }] }
    await f.step(agentId, 'claude-native', async model => { expect(await f.continueWith(model, [result, update], agentId)).toBe(ok) }, agentId, 1)
    const followup = f.sent.map(input => bodyOf(input)).find(body =>
      body.messages?.at(-1)?.content?.[0]?.text === update.content[0]!.text)
    expect(followup.messages).toEqual([{ role: 'user', content: 'hello' }, { role: 'assistant', content: [thinking, call, otherCall] }, result, update])

    await append([{ ...call, id: `${agentId}-next` }])
    // A previous step's result must not satisfy this step's tool call.
    const stale = { ...result, content: result.content.slice(0, 1) }
    await f.step(agentId, 'claude-native', async model => {
      const denied = await f.continueWith(model, [stale], agentId)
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
  f.engine.session.messages = async () => []
  await f.run()
  await f.step(f.id, 'claude-native', async model => {
    const denied = await f.continueWith(model)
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
    f.engine.session.messages = (async (args: { after?: string }) => {
      reads.push(args)
      if (args.after) {
        if (branch === 'rewind') return { deny: 'missing row' }
        if (branch === 'advanced') return [hostReply, result]
        return [result]
      }
      return [replacement, hostReply, result]
    }) as unknown as typeof f.engine.session.messages
    await f.run()
    await appendReply(f, 'thinking', [thinking])
    await appendReply(f, 'tool', [branch === 'wrong call' ? { ...call, id: 'other' } : call])
    if (branch === 'compacted') await compact(f, { trigger: 'auto' }, async () => ok)
    await f.step(f.id, 'claude-native', async model => {
      expect(await f.continueWith(model, [result, update])).toBe(ok)
    }, undefined, 1)
    const sent = bodyOf(f.sent[1])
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
    await f.run()
    await f.step(f.id, 'claude-native', async model => {
      expect(await f.continueWith(model, [user])).toBe(ok)
    }, undefined, 1)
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

    await f.step(f.id, 'claude-original', async model => {
      await f.send(model, { thread: { type: 'create' }, system, tools, messages: [first, earlierUpdate] })
    })
    await f.finish(f.id)
    await f.step(`${f.id}-next`, 'claude-original', async model => {
      expect(await f.send(model, { thread: { type: 'continue', previous_message_id: 'msg_previous' }, messages: [decorated, effort] })).toBe(ok)
    })
    expect(f.sent).toHaveLength(2)
    expect(f.sent.at(-1)?.url).toBe('http://127.0.0.1:11434/v1/messages')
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
    f.engine.session.messages = (async () => [first, reply]) as unknown as typeof f.engine.session.messages
    const delta = [
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: resultId, content: 'fixture text' }] },
      { role: 'system', content: [{ type: 'text', text: 'updated context' }] },
    ]
    await f.step(f.id, 'claude-original', async model => {
      const result = await f.continueWith(model, delta)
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
    expect((await f.continueWith(model)).deny).toContain('Retry this message.')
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
  await f.step(f.id, 'claude-original', async model => {
    await f.send(model, { system: [{ type: 'text', text: 'x-anthropic-billing-header: test' }, ...system], tools, messages: [{ role: 'user', content: 'search' }] })
  })
  const transcript = [{ role: 'user', content: 'search' }, reply, ...delta]
  f.engine.session.messages = (async () => transcript) as unknown as typeof f.engine.session.messages
  await f.step(f.id, 'claude-original', async model => {
    expect(await f.send(model, { thread: { type: 'continue' }, tools: loaded, messages: delta })).toBe(ok)
  }, undefined, 1)
  const sent = bodyOf(f.sent.at(-1))
  expect(f.sent.at(-1)?.url).toBe('http://127.0.0.1:11434/v1/messages')
  expect(sent.tools).toEqual(loaded)
  expect(sent.messages.at(-1)).toEqual(delta[0])

  transcript.push({ role: 'assistant', content: 'WebSearch is available.' })
  await f.step(f.id, 'claude-original', async model => {
    expect(await f.continueWith(model)).toBe(ok)
  }, undefined, 2)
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
  f.engine.session.messages = (async () => transcript) as unknown as typeof f.engine.session.messages
  await f.step(`${f.id}-full`, 'claude-native', async model => {
    expect(await f.continueWith(model)).toBe(ok)
  })
  expect(f.sent[1]?.url).toBe('http://127.0.0.1:11434/v1/messages')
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
  await f.step(`${f.id}-vision`, 'claude-native', async model => {
    expect(await f.send(model, { messages: transcript })).toBe(ok)
  })
  expect(bodyOf(f.sent[2]).messages).toEqual(original)
})

test('chat and worker requests never write to files or the plugin store in any mode', async () => {
  for (const mode of ['full', 'subagent', 'off'] as const) {
    const f = fixture(mode === 'off' ? 'full' : mode)
    f.preferences.enabled = mode !== 'off'
    const agent = `${f.id}-worker`
    await f.run()
    await f.run(agent, agent)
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
    await f.step(f.id, 'claude-native', async model => {
      expect(await f.send(model, { thread: { type: 'create' }, system, tools, messages: [first] })).toBe(ok)
    })
    await f.finish(f.id)
    if (reload) forgetChat(f.id)
    f.preferences.model = 'ergo:cloud'
    await f.step(`${f.id}-switch`, 'claude-native', async model => {
      expect(await f.send(model, { thread: { type: 'continue' }, system, tools, messages: [second] })).toBe(ok)
    })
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
  await f.step(`${f.id}-fresh`, 'claude-native', async model => {
    expect(await f.send(model, { thread: { type: 'create' }, system: 'fresh', tools: [], messages: [{ role: 'user', content: 'new' }] })).toBe(ok)
  })
  await f.step(`${f.id}-fresh`, 'claude-native', async model => {
    expect(await f.continueWith(model)).toBe(ok)
  }, undefined, 1)
  expect(bodyOf(f.sent.at(-1)).system).toBe('fresh')
  expect((await readView(f.engine)).notice).toBe('')
  expect(f.writes).toEqual([])
})

test('ending a chat retires uncompleted main turns but keeps an active worker pinned', async () => {
  const f = fixture()
  const worker = `${f.id}-worker`
  await f.run()
  await f.run(worker, worker)
  forgetChat(f.id) // The host never delivered turn.complete.
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, model: 'after-resume' } })
  await f.run()
  await f.run(worker, worker)
  expect(f.sent.map(request => bodyOf(request).model))
    .toEqual(['ollama-model', 'ollama-model', 'after-resume', 'ollama-model'])
  await f.finish(worker, worker)
  forgetChat(f.id)
})

test('a late response cannot repopulate history after a chat or worker ends', async () => {
  for (const end of ['clear', 'answer', 'worker']) {
    const f = fixture()
    const agent = end === 'worker' ? `${f.id}-worker` : undefined
    const late = Object.assign(async () => {
      if (end === 'clear') forgetChat(f.id)
      else await f.finish(f.id, agent)
      return ok
    }, { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
    await f.step(f.id, 'claude-native', async model => {
      await executionFetch(f.engine, f.request(model, agent), late)
    }, agent)
    expect((await readView(f.engine)).workers).toBeUndefined()
    await f.step(`${f.id}-resume`, 'claude-native', async model => {
      const result = await f.continueWith(model, undefined, agent)
      expect(result.deny).toContain(agent ? 'Rerun this subagent.' : 'Retry this message.')
    }, agent)
    expect(f.sent).toHaveLength(0)
  }
})

test('a cached prompt cannot restore the missing start of a capped transcript', async () => {
  const f = fixture('subagent')
  await f.run()
  await f.finish(f.id)
  f.preferences.mode = 'full'
  f.engine.session.messages = (async () => Array.from({ length: 4096 }, (_, i) =>
    ({ role: i % 2 ? 'assistant' : 'user', content: 'part of a long conversation' }))) as unknown as typeof f.engine.session.messages
  await f.step(`${f.id}-continue`, 'claude-native', async model => {
    expect((await f.continueWith(model)).deny).toContain('only part of this conversation')
  })
  expect(f.sent).toHaveLength(1)
})

test('threaded tool results and new user input both survive normalized transcript reconstruction', async () => {
  const f = fixture()
  await f.run()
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
    expect(await f.continueWith(model, delta)).toBe(ok)
  }, undefined, 1)
  expect(f.sent[1]?.url).toBe('http://127.0.0.1:11434/v1/messages')
  const messages = bodyOf(f.sent[1]).messages
  expect(messages.length).toBe(4)
  expect(messages[1].content).toEqual([toolUse])
  expect(messages.slice(2)).toEqual(delta)
})

test('concurrent retries in one step send only one Ollama request', async () => {
  const f = fixture()
  await f.step(f.id, 'claude-native', async model => {
    const responses = await Promise.all([f.send(model), f.send(model)])
    expect(f.sent).toHaveLength(1)
    expect(responses.filter(r => r.deny)).toHaveLength(1)
  })
  await f.run(f.id, undefined, 1)
  expect(f.sent).toHaveLength(2)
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
    expect(f.sent).toHaveLength(2)
    const classifier = { ...request, init: { ...request.init, headers: { ...request.init?.headers, 'anthropic-beta': 'auto-mode-classifier-2026' } } }
    await executionFetch(f.engine, classifier, next)
    expect(f.sent).toHaveLength(3)
    expect(f.sent[2]?.url).toBe('https://api.anthropic.com/v1/messages')
  })
  await f.step(f.id, 'claude-original', async model => { await executionFetch(f.engine, f.request(model), next) }, undefined, 1)
  expect(f.sent).toHaveLength(4)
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
  expect(f.sent).toHaveLength(2)
  expect(f.sent.every(request => request.url === 'https://api.anthropic.com/v1/messages')).toBe(true)
})

test('an older Ollama picker selection cannot reach Claude after routing is switched off', async () => {
  const f = fixture()
  f.preferences.enabled = false
  await f.step(f.id, f.preferences.model, async model => {
    expect((await f.send(model)).deny).toContain('/model')
  })
  expect(f.sent).toHaveLength(0)
})

test('an untracked Ollama request is denied without reporting a failed chat turn', async () => {
  const f = fixture('full', true)
  const result = await executionFetch(f.engine, f.request('ollama-model'), f.transport)
  expect(result.deny).toBeDefined()
  expect(f.sent).toHaveLength(0)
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

test('unreadable chat settings stop inference and compaction without guessing the provider', async () => {
  const f = fixture()
  const key = `preferences:${f.id}`
  f.stored.set(key, { version: 2, value: { enabled: true } })
  const worker = `${f.id}-worker`
  for (const agentId of [undefined, worker]) {
    const turnId = agentId ?? f.id
    await f.step(turnId, 'claude-native', async model => {
      expect((await f.send(model, undefined, agentId)).deny).toContain('settings')
    }, agentId)
    const { fetched } = await compact(f, { trigger: 'auto', agentId }, () =>
      executionFetch(f.engine, compactionRequest(f.request('claude-native', agentId)), f.transport))
    expect(fetched?.deny).toContain('settings')
    await f.finish(turnId, agentId)
  }
  expect(f.sent).toHaveLength(0)
  expect(f.writes).toEqual([])
  f.stored.set(key, { version: 2, value: f.preferences })
  await f.run(`${f.id}-fixed`)
  expect(f.sent[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')
})

test('Full compacts a chat on a Claude model with Ollama while Subagents keeps it native', async () => {
  const full = fixture('full')
  await compact(full, { trigger: 'manual' }, () => full.send('claude-native'))
  expect(full.sent[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')
  expect(bodyOf(full.sent[0]).model).toBe('ollama-model')

  const subagent = fixture('subagent')
  await compact(subagent, { trigger: 'auto' }, () => executionFetch(subagent.engine, compactionRequest(subagent.request('claude-native')), subagent.transport))
  expect(subagent.sent[0]?.url).toBe('https://api.anthropic.com/v1/messages')
  expect(bodyOf(subagent.sent[0]).model).toBe('claude-native')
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
    expect((await f.send(model)).deny).toBeUndefined()
  })
  expect(f.sent.map(input => bodyOf(input).model)).toEqual(['ollama-model', 'ollama-model'])
})

test('a routed subagent compacts its own transcript on its captured model', async () => {
  const f = fixture('subagent')
  const agentId = `${f.id}-worker`
  await executionSpawn(f.engine, { parentModel: 'claude-native', prompt: 'Work', description: 'Work', subagentType: 'Explore' } as Parameters<Hook<'agent.spawn'>>[1],
    (async () => ({ agentId, model: 'claude-native' })) as unknown as Parameters<Hook<'agent.spawn'>>[2])
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, model: 'other-model' } })
  await compact(f, { trigger: 'auto', agentId }, () => executionFetch(f.engine, compactionRequest(f.request('claude-native', agentId)), f.transport))
  expect(f.sent[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')
  expect(bodyOf(f.sent[0]).model).toBe('ollama-model')

  await compact(f, { trigger: 'auto', agentId: `${f.id}-native` }, () => executionFetch(f.engine, compactionRequest(f.request('claude-native', `${f.id}-native`)), f.transport))
  expect(f.sent[1]?.url).toBe('https://api.anthropic.com/v1/messages')
})

test('overlapping compactions require an owner before routing a transcript', async () => {
  const f = fixture('subagent')
  const agentId = `${f.id}-worker`
  await f.run(agentId, agentId)
  await compact(f, { trigger: 'manual' }, async () => {
    const { fetched } = await compact(f, { trigger: 'auto', agentId }, () =>
      executionFetch(f.engine, compactionRequest(f.request('claude-native')), f.transport))
    expect(fetched?.deny).toContain('compaction')
    return ok
  })
  expect(f.sent).toHaveLength(1)
  await f.finish(agentId, agentId)
})

test('a failed Ollama call does not forward a literal default alias in a native side request', async () => {
  const f = fixture()
  const next = Object.assign(async (e: FetchInput) => { f.sent.push(e); return { value: { ...ok.value, status: 503, ok: false } } }, { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
  await f.step(f.id, 'ollama-model', async model => {
    const result = await executionFetch(f.engine, f.request(model), next)
    expect(result.deny).toContain('/ollama model')
  })
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]?.url).toBe('http://127.0.0.1:11434/v1/messages')
  expect(bodyOf(f.sent[0]).model).toBe('ollama-model')
  const request = f.request('default')
  const auxiliary = await executionFetch(f.engine, { ...request, init: { ...request.init, headers: { ...request.init?.headers, 'anthropic-beta': 'auto-mode-classifier-2026' } } }, next)
  expect(auxiliary.deny).toContain('/model')
  expect(f.sent).toHaveLength(1)
})

test('a native conversation request that still names the default alias is refused', async () => {
  const f = fixture()
  f.stored.set(`preferences:${f.id}`, { version: 1, value: { ...f.preferences, enabled: false } })
  await f.step(f.id, 'default', async model => {
    expect((await f.send(model)).deny).toContain('Choose a Claude model with /model')
  })
  expect(f.sent).toEqual([])
})

test('returning from Full rebuilds only the first Claude request, even across reloads', async () => {
  const f = fixture('full', true)
  await f.step(f.id, 'claude-old', async model => { await f.send(model) })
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
    Object.assign(f.engine.session, { messages: async () => [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'unsigned' }, { type: 'text', text: 'prior answer' }] },
    ] })
    expect(await f.send(model, { ...delta, system: 'prompt', tools: [] })).toBe(ok)
  })
  expect(f.sent[1]?.url).toBe('https://api.anthropic.com/v1/messages')
  const body = bodyOf(f.sent[1])
  expect(body.model).toBe('claude-selected')
  expect(body.thread).toEqual({ type: 'create' })
  expect(body.messages.map((m: { content: unknown }) => m.content)).toEqual(['hello', [{ type: 'text', text: 'prior answer' }], 'next'])
  await f.finish(`${f.id}-native`)
  forgetChat(f.id)
  await f.step(`${f.id}-later`, 'claude-selected', async model => {
    expect(await f.continueWith(model)).toBe(ok)
    expect(bodyOf(f.sent.at(-1)).thread.type).toBe('continue')
  })
})

test('Full sends the main request and parallel native Haiku agents to the selected Ollama model', async () => {
  const f = fixture()
  const selected = 'deepseek-v4.1-flash:cloud'
  f.stored.set(`preferences:${f.id}:model`, { version: 1, value: selected })
  await f.step(f.id, 'claude-opus', async model => { await f.send(model) })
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
    await f.send(model, undefined, agentId)
  }, agentId)))
  expect(f.sent.every(request => request.url === 'http://127.0.0.1:11434/v1/messages')).toBe(true)
  expect(f.sent.map(request => bodyOf(request).model)).toEqual([selected, selected, selected])
  await f.step(`${f.id}-next`, 'claude-opus', async model => { await f.send(model) })
  expect(bodyOf(f.sent[3]).model).toBe('kimi-k3.1-pro:cloud')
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
      const body = bodyOf(request)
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
        expect(await f.continueWith(model, delta, agentId)).toBe(ok)
      }, agentId, index)
      // Ollama requests intentionally have no native headers; inspect the
      // body by the unique initial system context instead.
      const own = f.sent.map(request => bodyOf(request)).filter(body => body.messages?.some((message: { role: string; content: unknown }) => JSON.stringify(message) === JSON.stringify(inline))).at(-1)
      expect(own.messages[1]).toEqual(inline)
      expect(own.messages.slice(-2)).toEqual(delta)
      expect(own.messages.filter((message: { role: string }) => message.role === 'assistant').length).toBe(index)
    }
  }))
  expect(f.sent).toHaveLength(6)
  expect(f.sent.every(request => request.url === 'http://127.0.0.1:11434/v1/messages')).toBe(true)
  expect(f.sent.every(request => bodyOf(request).model === 'ollama-model')).toBe(true)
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
      const body = bodyOf(request)
      body.messages = [{ role: 'user', content: 'secret prompt' }]
      if (phase === 'restriction') body.tools.push({ type: 'web_search_20250305', name: 'web_search', allowed_domains: ['private.example'] })
      const result = await executionFetch(f.engine, { ...request, init: { ...request.init, body: JSON.stringify(body) } }, next)
      if (phase === 'connection' || phase === 'transport') expect(result.deny).toContain('Settings → Advanced')
      else expect(result.deny).toContain('/ollama model')
      if (phase === 'preparation' || phase === 'response') {
        expect(result.deny?.includes('HTTP 429')).toBe(true)
        expect(result.deny?.includes('Rate limit')).toBe(true)
      }
    })
    expect(f.sent).toHaveLength(phase === 'transport' || phase === 'response' ? 1 : 0)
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
    const failure = await f.send(model, undefined, agentId)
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
    expect(await f.send(model)).toBe(ok)
  })
  expect(f.sent.map(request => request.url)).toEqual(['https://api.anthropic.com/v1/messages'])
})

test('completion-only errors surface for Ollama while cancellation and native turns stay quiet', async () => {
  for (const [mode, reason] of [['full', 'error'], ['full', 'aborted'], ['subagent', 'error']] as const) for (const newStep of [false, true]) {
    const f = fixture(mode, true)
    const transport = Object.assign(async () => ({ value: { ...ok.value, headers: { 'x-request-id': 'completed-request' } } }),
      { signal: f.controller.signal, origin: { plugin: 'engine', tier: 'core' } }) as unknown as FetchNext
    await f.step(f.id, 'claude-native', async model => { await executionFetch(f.engine, f.request(model), transport) })
    if (newStep) await f.step(f.id, 'claude-native', async () => {}, undefined, 1)
    await executionComplete(f.engine, { turnId: f.id, answer: '', durationMs: 1, isAborted: reason === 'aborted', reason },
      (async () => ({})) as unknown as Parameters<Hook<'turn.complete'>>[2])
    expect((await readView(f.engine)).routingWarning).toBeUndefined()
    const visible = f.logs.filter(log => log.to === 'transcript')
    if (mode === 'full' && reason === 'error') {
      expect(visible).toHaveLength(1)
      expect(visible[0]!.text).toContain('Claude Code reported an API error')
      expect(JSON.parse(f.logs.find(log => log.to === 'debug')!.text.replace('Ollama failure: ', ''))).toEqual({ requestId: newStep ? null : 'completed-request', responseBody: null })
    } else expect(visible).toHaveLength(0)
  }
})

test('a successful request clears an offline warning from settings and keeps other notices', async () => {
  const f = fixture('full', true)
  const endpoint = 'http://127.0.0.1:11434'
  await updateView(f.engine, state => ({ ...state, endpoint, connectionIssue: new OllamaConnectionError(endpoint).message, notice: 'Another notice' }))
  await f.step(`${f.id}-retry`, 'claude-native', async model => {
    expect(await f.send(model)).toBe(ok)
  })
  expect(await readView(f.engine)).toMatchObject({ notice: 'Another notice' })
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
  expect(f.sent).toHaveLength(1)
})

test('unsupported threaded requests and malformed bodies never leak to native inference', async () => {
  for (const body of ['{broken', 'null', '{"tools":{}}', '{"tools":[null]}', '{"thread":null}', '{"messages":{}}', '{"system":[null]}',
    JSON.stringify({ model: 'ollama-model', thread: { type: 'unknown' }, messages: [{ role: 'user', content: 'next' }] })]) {
    const f = fixture()
    await f.step(f.id, 'claude-original', async model => {
      const request = f.request(model)
      const result = await executionFetch(f.engine, { ...request, init: { ...request.init, body } }, f.transport)
      expect(result.deny).toContain('/ollama model')
    })
    expect(f.sent).toHaveLength(0)
  }
})

test('window capture and every routed step share one live capability lookup per turn', async () => {
  const f = fixture()
  const shows: string[] = []
  const answer = f.engine.http.fetch
  Object.assign(f.engine.http, { fetch: async (url: string, init?: unknown) => {
    if (url.endsWith('/api/show')) shows.push(url)
    return (answer as (url: string, init?: unknown) => Promise<unknown>)(url, init)
  } })
  await f.run()
  expect(shows).toHaveLength(1)
  for (const index of [1, 2]) {
    await f.run(f.id, undefined, index)
  }
  expect(shows).toHaveLength(1)
  expect(f.sent).toHaveLength(3)
  await f.run(`${f.id}-next`)
  expect(shows).toHaveLength(2)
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

test('a later success clears the routing warning and leaves settings notices alone', async () => {
  const f = fixture('full', true)
  await updateView(f.engine, state => ({ ...state, notice: 'Could not save this change. Try again.' }))
  // A parallel worker's request neither counts for a missed turn nor clears its warning.
  const worker = `${f.id}-worker`
  const missed = `${f.id}-missed`
  await f.step(missed, 'claude-native', () => f.run(worker, worker))
  await f.finish(missed)
  await f.finish(worker, worker)
  expect((await readView(f.engine)).routingWarning?.turnId).toBe(missed)
  await f.run(`${f.id}-saved`)
  // A later tool step without a request doesn't undo the earlier acceptance.
  await f.step(`${f.id}-saved`, 'claude-native', async () => {}, undefined, 1)
  await f.finish(`${f.id}-saved`)
  expect((await readView(f.engine)).routingWarning).toBeUndefined()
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
