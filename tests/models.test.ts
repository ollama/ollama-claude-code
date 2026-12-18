import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { loadModels } from '../hooks/discovery'
import { allowNativeModel } from '../hooks/models'

test('only the configured gateway can accept custom names and known Ollama models stay blocked', async () => {
  const base = 'http://127.0.0.1:11434'
  const gateway = 'https://provider.example'
  const native = 'https://api.anthropic.com'
  const values = new Map<string, unknown>([
    ['preferences:guard', { version: 2, value: { enabled: false, mode: 'full', model: 'selected' } }],
    ['model-catalog-v1', [{ model: 'old:latest' }]],
  ])
  const engine = {
    session: { id: async () => 'guard' },
    env: { get: async (key: string) => key === 'ANTHROPIC_BASE_URL' ? gateway : undefined },
    http: { fetch: async (url: string) => ({ ok: true, text: JSON.stringify({ models: url.startsWith(base) ? [{ name: 'cached:cloud' }] : [] }) }) },
    store: { get: async (key: string) => values.get(key) },
    state: { get: async () => ({ value: { shape: 'view-v2', value: { endpoint: base, models: [] } }, version: 0 }) },
  } as unknown as EngineInterface
  await loadModels(engine, { base, key: '' })
  for (const model of ['selected', 'old', 'old:latest', 'cached:cloud']) expect(await allowNativeModel(engine, gateway, model)).toBe(false)
  for (const model of ['old:cloud', 'cached', 'claude-sonnet']) expect(await allowNativeModel(engine, gateway, model)).toBe(true)
  expect(await allowNativeModel(engine, native, 'unknown')).toBe(false)
  expect(await allowNativeModel(engine, native, 'claude-sonnet')).toBe(true)
  engine.env.get = async () => native
  expect(await allowNativeModel(engine, native, 'unknown')).toBe(false)
})
