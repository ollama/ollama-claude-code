import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { loadModels } from '../hooks/discovery'
import { isOllamaModel } from '../hooks/models'

test('the guard recognizes configured, cached and legacy names without modifying Claude settings', async () => {
  const base = 'http://127.0.0.1:11434'
  const values = new Map<string, unknown>([
    ['preferences:guard', { version: 2, value: { enabled: false, mode: 'full', model: 'selected' } }],
    ['model-catalog-v1', [{ model: 'old:latest' }]],
  ])
  const engine = {
    session: { id: async () => 'guard' },
    env: { get: async () => undefined },
    clock: { now: async () => 0 },
    http: { fetch: async (url: string) => ({ ok: true, text: JSON.stringify({ models: url.startsWith(base) ? [{ name: 'cached:cloud' }] : [] }) }) },
    store: { get: async (key: string) => values.get(key) },
    state: { get: async () => ({ value: { shape: 'view-v2', value: { endpoint: base, models: [] } }, version: 0 }) },
  } as unknown as EngineInterface
  await loadModels(engine, { base, key: '' })
  for (const model of ['selected', 'old', 'old:latest', 'cached:cloud']) expect(await isOllamaModel(engine, model)).toBe(true)
  for (const model of ['old:cloud', 'cached', 'claude-sonnet']) expect(await isOllamaModel(engine, model)).toBe(false)
})
