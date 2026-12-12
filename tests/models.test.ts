import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { isOllamaModel } from '../hooks/models'

test('the guard recognizes configured, cached and legacy names without modifying Claude settings', async () => {
  const base = 'http://127.0.0.1:11434'
  const values = new Map<string, unknown>([
    ['preferences:guard', { version: 2, value: { enabled: false, mode: 'full', model: 'selected' } }],
    ['model-catalog-v1', [{ model: 'old:latest' }]],
    [`model-discovery-v2:${encodeURIComponent(base)}`, { at: 10, complete: true, models: [
      { name: 'cached:cloud', isCloud: true, isDecision: false, contextLength: 0, efforts: [] },
    ] }],
  ])
  const engine = {
    session: { id: async () => 'guard' },
    env: { get: async () => undefined },
    store: { get: async (key: string) => values.get(key) },
    state: { get: async () => ({ value: undefined, version: 0 }) },
  } as unknown as EngineInterface
  for (const model of ['selected', 'old', 'old:latest', 'cached:cloud']) expect(await isOllamaModel(engine, model)).toBe(true)
  for (const model of ['old:cloud', 'cached', 'claude-sonnet']) expect(await isOllamaModel(engine, model)).toBe(false)
})
