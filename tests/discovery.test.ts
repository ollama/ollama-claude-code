import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { invalidateStaleConnection, loadModels } from '../hooks/discovery'
import { CLOUD_CATALOG } from '../hooks/catalog'

function fixture(name: string) {
  const base = `http://${name}:11434`
  const values = new Map<string, unknown>([['connection-v1', base]])
  const requests: string[] = []
  const writes: string[] = []
  let now = 0
  let local = ['old-local']
  let cloud = ['old-remote']
  let offline = false
  let cloudOffline = false
  const engine = {
    clock: { now: async () => now },
    store: { get: async (key: string) => values.get(key), set: async (key: string, value: unknown) => { writes.push(key); values.set(key, value) } },
    http: { fetch: async (url: string) => {
      requests.push(url)
      if (offline || cloudOffline && url === CLOUD_CATALOG) throw new Error('offline')
      if (url === CLOUD_CATALOG) return { ok: true, text: JSON.stringify({ models: cloud.map(name => ({ name, capabilities: ['tools'] })) }) }
      if (url.endsWith('/api/tags')) return { ok: true, text: JSON.stringify({ models: local.map(name => ({ name })) }) }
      throw new Error('Unexpected request while listing models')
    } },
  } as unknown as EngineInterface
  return {
    engine, values, requests, writes, connection: { base, key: '' },
    advance: (ms: number) => { now += ms },
    models: (names: string[], cloudNames = cloud) => { local = names; cloud = cloudNames },
    offline: (value: boolean) => { offline = value },
    cloudOffline: (value: boolean) => { cloudOffline = value },
  }
}

test('opening a cold picker reads only the local and cloud lists regardless of model count', async () => {
  const f = fixture('cold-picker')
  f.models(Array.from({ length: 4 }, (_, n) => `local-${n}`), Array.from({ length: 8 }, (_, n) => `remote-${n}`))
  const discovery = await loadModels(f.engine, f.connection)
  expect(discovery.models).toHaveLength(12)
  expect(f.requests.sort()).toEqual([`${f.connection.base}/api/tags`, CLOUD_CATALOG])

  const cloud = fixture('direct-cloud')
  const direct = await loadModels(cloud.engine, { base: 'https://ollama.com', key: 'test' }, true)
  expect(direct.complete).toBe(true)
  expect(direct.models.map(model => model.name)).toEqual(['old-remote:cloud'])
  expect(cloud.requests).toEqual([CLOUD_CATALOG])
})

test('a rediscovered model list is written to the store only when it changes', async () => {
  const f = fixture('unchanged-discovery')
  const key = `model-discovery-v2:${encodeURIComponent(f.connection.base)}`
  await loadModels(f.engine, f.connection, true)
  f.advance(1000)
  await loadModels(f.engine, f.connection, true)
  expect(f.writes.filter(name => name === key)).toHaveLength(1)
  f.models(['new-local'])
  await loadModels(f.engine, f.connection, true)
  expect(f.writes.filter(name => name === key)).toHaveLength(2)
})

test('a new session reuses another session complete discovery from the last five minutes', async () => {
  const saved = [{ name: 'shared', isCloud: false, isDecision: false, contextLength: 0, efforts: [] }]
  for (const [name, age, unreachable] of [['fresh-discovery', 60000, false], ['stale-discovery', 300000, false], ['unreachable-discovery', 60000, true]] as const) {
    const f = fixture(name)
    const key = `model-discovery-v2:${encodeURIComponent(f.connection.base)}`
    f.advance(600000)
    f.values.set(key, { models: saved, complete: true, at: 600000 - age })
    if (unreachable) invalidateStaleConnection(f.connection.base, false)
    const discovery = await loadModels(f.engine, f.connection)
    if (name !== 'fresh-discovery') {
      // A complete discovery records when it finished, for the next session.
      expect(f.requests.length).toBeGreaterThan(0)
      expect(f.values.get(key)).toEqual({ at: 600000, complete: true, models: discovery.models })
      continue
    }
    expect(discovery).toEqual({ models: saved, complete: true, connected: true })
    expect(f.requests).toEqual([`${f.connection.base}/api/tags`])
    expect(f.writes).toEqual([])
    // A refresh the user asks for still asks Ollama.
    await loadModels(f.engine, f.connection, true)
    expect(f.requests).toContain(CLOUD_CATALOG)
  }
})

test('a partial refresh cannot inherit an earlier complete timestamp, even with identical rows', async () => {
  const f = fixture('partial-snapshot')
  const key = `model-discovery-v2:${encodeURIComponent(f.connection.base)}`
  const first = await loadModels(f.engine, f.connection)
  f.advance(1000)
  f.cloudOffline(true)
  const partial = await loadModels(f.engine, f.connection, true)
  expect(partial.models).toEqual(first.models)
  expect(f.values.get(key)).toEqual({ at: 1000, complete: false, models: first.models })
  const next = fixture('partial-next-process')
  next.values.set(`model-discovery-v2:${encodeURIComponent(next.connection.base)}`, f.values.get(key))
  next.advance(2000)
  next.offline(true)
  expect(await loadModels(next.engine, next.connection)).toMatchObject({ complete: false, connected: false, models: first.models })
  expect(next.requests).toContain(CLOUD_CATALOG)
})

test('refresh compares against the shared snapshot after another process changes it', async () => {
  const f = fixture('shared-snapshot')
  const key = `model-discovery-v2:${encodeURIComponent(f.connection.base)}`
  const first = await loadModels(f.engine, f.connection)
  f.values.set(key, { at: 1, complete: true, models: [{ ...first.models[0], name: 'other' }] })
  f.advance(1000)
  const live = await loadModels(f.engine, f.connection, true)
  expect(f.values.get(key)).toEqual({ at: 1000, complete: true, models: live.models })
})

test('legacy timestamps and damaged snapshots cannot authorize removal of picker rows', async () => {
  for (const legacy of [false, true]) {
    const f = fixture(`unverified-${legacy}`)
    const endpoint = encodeURIComponent(f.connection.base)
    const models = [{ name: 'retained', isCloud: false, isDecision: false, contextLength: 0, efforts: [] }]
    if (legacy) {
      f.values.set(`model-discovery-v1:${endpoint}`, models)
      f.values.set(`model-discovery-at-v1:${endpoint}`, 0)
    } else f.values.set(`model-discovery-v2:${endpoint}`, { at: 0, complete: true, models: [...models, {}] })
    f.cloudOffline(true)
    const discovery = await loadModels(f.engine, f.connection)
    expect(discovery.complete).toBe(false)
    expect(discovery.models).toContainEqual(models[0])
    expect(f.requests).toContain(CLOUD_CATALOG)
  }
})

test('model discovery shares pending requests, caches for five minutes, and finds newly released models', async () => {
  const f = fixture('cached-discovery')
  const [first, concurrent] = await Promise.all([loadModels(f.engine, f.connection), loadModels(f.engine, f.connection)])
  expect(concurrent).toEqual(first)
  expect(f.requests.filter(url => url === CLOUD_CATALOG)).toHaveLength(1)
  const count = f.requests.length
  f.models(['new-local'], ['new-remote'])
  f.advance(299999)
  expect(await loadModels(f.engine, f.connection)).toEqual(first)
  expect(f.requests).toHaveLength(count)
  f.advance(1)
  const refreshed = await loadModels(f.engine, f.connection)
  expect(refreshed.models.map(model => model.name)).toEqual(['new-local', 'new-remote:cloud'])
  expect(refreshed.complete).toBe(true)
  f.models(['forced-local'], [])
  expect((await loadModels(f.engine, f.connection, true)).models.map(model => model.name)).toEqual(['forced-local'])
})

test('partial catalogs keep cached rows until a successful refresh', async () => {
  const f = fixture('partial-discovery')
  await loadModels(f.engine, f.connection)
  f.models(['new-local'])
  f.cloudOffline(true)
  const partial = await loadModels(f.engine, f.connection, true)
  expect(partial.complete).toBe(false)
  expect(partial.connected).toBe(true)
  expect(partial.models.map(model => model.name)).toEqual(['new-local', 'old-local', 'old-remote:cloud'])
  const requests = f.requests.length
  expect(await loadModels(f.engine, f.connection)).toEqual(partial)
  expect(f.requests).toHaveLength(requests)
  f.advance(30000)
  f.offline(true)
  const offline = await loadModels(f.engine, f.connection)
  expect(offline.models).toEqual(partial.models)
  expect(offline.connected).toBe(false)
  f.offline(false)
  f.cloudOffline(false)
  f.models(['new-local'], [])
  f.advance(30000)
  expect((await loadModels(f.engine, f.connection)).models.map(model => model.name)).toEqual(['new-local'])
})

test('an offline startup recovers saved discovery without borrowing another endpoint catalog', async () => {
  const f = fixture('saved-discovery')
  const saved = [{ name: 'saved-local', isCloud: false, isDecision: false, contextLength: 8192, efforts: [] }]
  f.values.set(`model-discovery-v1:${encodeURIComponent(f.connection.base)}`, saved)
  f.offline(true)
  expect((await loadModels(f.engine, f.connection)).models).toEqual(saved)
  const other = fixture('different-discovery')
  other.offline(true)
  expect((await loadModels(other.engine, other.connection)).models).toEqual([])
})
