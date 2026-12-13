import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { cachedModels, invalidateStaleConnection, loadModels } from '../hooks/discovery'
import { CLOUD_CATALOG } from '../hooks/catalog'

function fixture(name: string) {
  const base = `http://${name}:11434`
  const requests: string[] = []
  const storage: string[] = []
  let now = 0
  let local = ['old-local']
  let cloud = ['old-remote']
  let offline = false
  let cloudOffline = false
  const engine = {
    clock: { now: async () => now },
    store: { get: async (key: string) => storage.push(key), set: async (key: string) => storage.push(key) },
    http: { fetch: async (url: string) => {
      requests.push(url)
      if (offline || cloudOffline && url === CLOUD_CATALOG) throw new Error('offline')
      if (url === CLOUD_CATALOG) return { ok: true, text: JSON.stringify({ models: cloud.map(name => ({ name, capabilities: ['tools'] })) }) }
      if (url.endsWith('/api/tags')) return { ok: true, text: JSON.stringify({ models: local.map(name => ({ name })) }) }
      throw new Error('Unexpected request while listing models')
    } },
  } as unknown as EngineInterface
  return {
    engine, requests, storage, connection: { base, key: '' },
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

test('first load, cached opens and refreshes keep the catalog out of the store', async () => {
  const f = fixture('memory-only')
  const { base } = f.connection
  const first = await loadModels(f.engine, f.connection)
  expect(cachedModels(base)).toEqual(first.models)
  await loadModels(f.engine, f.connection)
  f.models(['replacement'], [])
  await loadModels(f.engine, f.connection, true)
  expect(cachedModels(base).map(model => model.name)).toEqual(['replacement'])
  expect(f.storage).toEqual([])
})

test('connection changes invalidate freshness without dropping the current list', async () => {
  const f = fixture('changed-health')
  const first = await loadModels(f.engine, f.connection)
  f.offline(true)
  invalidateStaleConnection(f.connection.base, false)
  expect(await loadModels(f.engine, f.connection)).toMatchObject({ connected: false, models: first.models })
  f.offline(false)
  invalidateStaleConnection(f.connection.base, true)
  expect((await loadModels(f.engine, f.connection)).connected).toBe(true)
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

test('changing the endpoint drops its catalog even when an earlier fetch finishes late', async () => {
  const old = fixture('older')
  const current = fixture('current')
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  const fetch = old.engine.http.fetch
  old.engine.http.fetch = async (url, init) => { await waiting; return fetch(url, init) }
  const loading = loadModels(old.engine, old.connection)
  current.offline(true)
  expect((await loadModels(current.engine, current.connection)).models).toEqual([])
  release()
  expect((await loading).models.length).toBeGreaterThan(0)
  expect(cachedModels(current.connection.base)).toEqual([])
  expect(cachedModels(old.connection.base)).toEqual([])
})
