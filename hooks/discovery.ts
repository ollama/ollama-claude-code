import type { EngineInterface } from 'claude-code'
import { mergeModels } from './catalog'
import { discoverModels, type Connection, type Discovery } from './ollama'

const MAX_AGE = 5 * 60 * 1000
const RETRY_AFTER = 30 * 1000

// Keep only the current endpoint's list. A late response for an old endpoint
// can finish for its caller but cannot replace the new endpoint's cache.
type Catalog = { base: string; expires: number; result?: Discovery; pending?: Promise<Discovery> }
let catalog: Catalog | undefined

export function cachedModels(base: string) {
  return catalog && catalog.base === base ? catalog.result?.models ?? [] : []
}

export function invalidateStaleConnection(base: string, connected: boolean): void {
  if (catalog?.base === base && catalog.result?.connected !== connected) catalog.expires = 0
}

export async function loadModels($: EngineInterface, connection: Connection, force = false): Promise<Discovery> {
  const { base } = connection
  if (catalog?.base !== base) catalog = { base, expires: 0 }
  const current = catalog
  const now = await $.clock.now()
  if (current.pending) return current.pending
  if (!force && current.result && now < current.expires) return current.result

  current.pending = discoverModels($, connection).then(result => {
    // Keep this session's choices through a temporary outage of either list.
    if (!result.complete && current.result) result.models = mergeModels(result.models, current.result.models)
    current.expires = now + (result.complete ? MAX_AGE : RETRY_AFTER)
    current.result = result
    return result
  })
  try { return await current.pending }
  finally { current.pending = undefined }
}
