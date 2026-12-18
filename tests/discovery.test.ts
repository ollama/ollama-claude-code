import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { cachedModels, loadModels } from '../hooks/discovery'
import { CLOUD_CATALOG } from '../hooks/catalog'

function fixture(name: string) {
  const base = `http://${name}:11434`
  const requests: string[] = []
  const storage: string[] = []
  const recordAccess = async (key: string) => { storage.push(key) }
  let local = ['old-local']
  let cloud = ['old-remote']
  let offline = false
  let cloudOffline = false
  const engine = {
    store: { get: recordAccess, set: recordAccess },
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
  const direct = await loadModels(cloud.engine, { base: 'https://ollama.com', key: 'test' })
  expect(direct.complete).toBe(true)
  expect(direct.models.map(model => model.name)).toEqual(['old-remote:cloud'])
  expect(cloud.requests).toEqual([CLOUD_CATALOG])
})

test('concurrent opens share a request and the next open finds changes without writing to storage', async () => {
  const f = fixture('memory-only')
  const [first, concurrent] = await Promise.all([loadModels(f.engine, f.connection), loadModels(f.engine, f.connection)])
  expect(concurrent).toEqual(first)
  expect(f.requests).toHaveLength(2)
  expect(cachedModels(f.connection.base)).toEqual(first.models)
  f.models(['new-local'], ['new-remote'])
  const refreshed = await loadModels(f.engine, f.connection)
  expect(refreshed.models.map(model => model.name)).toEqual(['new-local', 'new-remote:cloud'])
  expect(cachedModels(f.connection.base)).toEqual(refreshed.models)
  expect(f.requests).toHaveLength(4)
  expect(f.storage).toEqual([])
})

test('partial catalogs keep cached rows and the next open retries immediately', async () => {
  const f = fixture('partial-discovery')
  await loadModels(f.engine, f.connection)
  f.models(['new-local'])
  f.cloudOffline(true)
  const partial = await loadModels(f.engine, f.connection)
  expect(partial.complete).toBe(false)
  expect(partial.connectionIssue).toBeUndefined()
  expect(partial.models.map(model => model.name)).toEqual(['new-local', 'old-local', 'old-remote:cloud'])
  f.offline(true)
  const offline = await loadModels(f.engine, f.connection)
  expect(offline.models).toEqual(partial.models)
  expect(offline.connectionIssue).toContain('partial-discovery')
  f.offline(false)
  f.cloudOffline(false)
  f.models(['new-local'], [])
  const recovered = await loadModels(f.engine, f.connection)
  expect(recovered.models.map(model => model.name)).toEqual(['new-local'])
  expect(recovered.connectionIssue).toBeUndefined()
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
