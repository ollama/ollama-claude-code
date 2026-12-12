import { expect, test } from 'claude-code/testing'
import type { EngineInterface, HttpInit } from 'claude-code'
import { discoverModels, getConnection, prepareRequest } from '../hooks/ollama'
import { CLOUD_CATALOG } from '../hooks/catalog'

type Sent = { url: string; init?: HttpInit }
function fixture(options: { host?: string; key?: string; capabilities?: string[]; efforts?: (string | boolean)[]; defaultEffort?: string | boolean } = {}) {
  const requests: Sent[] = []
  const engine = {
    store: { get: async () => options.host },
    env: { get: async (name: string) => name === 'OLLAMA_API_KEY' ? options.key : undefined },
    http: { fetch: async (url: string, init?: HttpInit) => {
      requests.push({ url, init })
      return { status: 200, ok: true, headers: {}, text: JSON.stringify({ capabilities: options.capabilities ?? ['tools'], thinking: { values: options.efforts ?? [], default: options.defaultEffort } }) }
    } },
  } as unknown as EngineInterface
  return { engine, requests }
}
const local = { base: 'http://localhost:11434', key: '' }
const body = { model: 'claude-native', messages: [{ role: 'user', content: 'hello' }], tools: [{ type: 'custom', input_schema: {} }] }

test('only the exact HTTPS Ollama cloud origin receives the configured API key', async () => {
  const cloud = fixture({ host: 'https://ollama.com:443', key: 'cloud-key' })
  expect(await getConnection(cloud.engine)).toEqual({ base: 'https://ollama.com', key: 'cloud-key' })
  for (const host of ['http://127.0.0.1:11434', 'https://ollama.com.example.org', 'http://ollama.com', 'https://ollama.com:444']) {
    const { engine } = fixture({ host, key: 'cloud-key' })
    expect((await getConnection(engine)).key).toBe('')
  }
})

test('request preparation builds fresh headers and never copies native credentials', async () => {
  const f = fixture({ key: 'cloud-key' })
  const prepared = await prepareRequest(f.engine, body, 'model:cloud', undefined, { base: 'https://ollama.com', key: 'cloud-key' })
  expect(prepared.init.headers).toEqual({ 'content-type': 'application/json', 'anthropic-version': '2023-06-01', authorization: 'Bearer cloud-key' })
  expect(prepared.init.headers?.['x-api-key']).toBe(undefined)
  expect(prepared.init.auth).toBe(undefined)
  expect(JSON.parse(String(prepared.init.body)).model).toBe('model')
  expect(f.requests[0]?.init?.headers).toEqual({ 'content-type': 'application/json', authorization: 'Bearer cloud-key' })
  const custom = await prepareRequest(f.engine, body, 'model:cloud', undefined, { base: 'https://custom.example.org', key: 'must-not-send' })
  expect(custom.init.headers?.authorization).toBe(undefined)
  expect(custom.init.headers?.['x-api-key']).toBe(undefined)
})

test('non-tool and decision models are rejected before an inference request is prepared', async () => {
  for (const capabilities of [['completion'], ['tools', 'decision']]) {
    const f = fixture({ capabilities })
    let rejected = false
    try { await prepareRequest(f.engine, body, 'unsupported-model', undefined, local) }
    catch { rejected = true }
    expect(rejected).toBe(true)
    expect(f.requests.length).toBe(1)
    expect(f.requests[0]?.url).toBe('http://localhost:11434/api/show')
  }
})

test('named effort and thinking switches replace inherited Claude settings without mutating them', async () => {
  const { engine } = fixture({ efforts: ['medium', true, false] })
  const native = { ...body, thinking: { type: 'disabled' }, output_config: { effort: 'high' } }
  const original = structuredClone(native)
  const named = await prepareRequest(engine, native, 'model', 'medium', local)
  const sent = JSON.parse(String(named.init.body))
  expect(sent.output_config).toEqual({ effort: 'medium' })
  expect(sent.thinking).toBeUndefined()
  const switched = await prepareRequest(engine, native, 'model', 'on', local)
  const enabled = JSON.parse(String(switched.init.body))
  expect(enabled.thinking).toEqual({ type: 'enabled' })
  expect(enabled.output_config).toBeUndefined()
  const disabled = await prepareRequest(engine, enabled, 'model', 'off', local)
  expect(JSON.parse(String(disabled.init.body)).thinking).toEqual({ type: 'disabled' })
  expect(native).toEqual(original)
})

test('unsupported or unset effort leaves the model default in control', async () => {
  const { engine } = fixture({ efforts: ['high', false], defaultEffort: false })
  const native = { ...body, thinking: { type: 'enabled', budget_tokens: 4096 }, output_config: { effort: 'high' } }
  for (const effort of ['max', undefined] as const) {
    const request = await prepareRequest(engine, native, 'model', effort, local)
    expect(request.effectiveEffort).toBe('off')
    const sent = JSON.parse(String(request.init.body))
    expect(sent.thinking).toBeUndefined()
    expect(sent.output_config).toBeUndefined()
  }
})

test('the picker filters advertised capabilities and merges local and cloud lists without probing individual models', async () => {
  const requests: Sent[] = []
  const engine = { http: { fetch: async (url: string, init?: HttpInit) => {
    requests.push({ url, init })
    if (url === CLOUD_CATALOG) return { ok: true, text: JSON.stringify({ models: [
      { name: 'glm', capabilities: ['tools'], details: { context_length: 32768 } },
      { name: 'gemma:31b', capabilities: ['tools'] },
      { name: 'gemma:31b-cloud', capabilities: ['tools'] },
      { name: 'embed', capabilities: ['embedding'] },
      { name: 'decision', capabilities: ['tools', 'decision'] },
    ] }) }
    if (url.endsWith('/api/tags')) return { ok: true, text: JSON.stringify({ models: [
      { name: 'local' }, { name: 'glm:cloud' }, { name: 'local-decision', capabilities: ['tools', 'decision'] },
      { name: 'embedding', capabilities: ['embedding'] },
    ] }) }
    throw new Error('Only tags are needed for the picker')
  } } } as unknown as EngineInterface
  const { models, complete, connected } = await discoverModels(engine, local)
  expect(complete).toBe(true)
  expect(connected).toBe(true)
  expect(models.map(model => model.name)).toEqual(['gemma:31b-cloud', 'glm:cloud', 'local'])
  expect(models[1]).toMatchObject({ efforts: [], contextLength: 32768, isCloud: true })
  expect(models[0]?.isCloud).toBe(true)
  expect(requests.find(request => request.url === CLOUD_CATALOG)?.init).toBeUndefined()
  expect(requests.map(request => request.url).sort()).toEqual(['http://localhost:11434/api/tags', CLOUD_CATALOG])
})
