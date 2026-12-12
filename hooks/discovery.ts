import type { EngineInterface } from 'claude-code'
import type { OllamaModel } from '../types'
import { mergeModels } from './catalog'
import { discoverModels } from './ollama'
import type { Connection, Discovery } from './ollama'

const MAX_AGE = 5 * 60 * 1000
const RETRY_AFTER = 30 * 1000
type Cached = { at: number; discovery: Discovery }
const cached = new Map<string, Cached>()
const pending = new Map<string, Promise<Discovery>>()

export function invalidateStaleConnection(base: string, connected: boolean): void {
  if (cached.get(base)?.discovery.connected !== connected) cached.delete(base)
}

function cacheKey(base: string): string {
  return `model-discovery-v1:${encodeURIComponent(base)}`
}

function savedModels(value: unknown): OllamaModel[] {
  if (!Array.isArray(value)) return []
  return value.filter((model): model is OllamaModel => model && typeof model === 'object' &&
    typeof model.name === 'string' && model.name.trim() && typeof model.isCloud === 'boolean' && model.isDecision === false &&
    Number.isSafeInteger(model.contextLength) && model.contextLength >= 0 && Array.isArray(model.efforts) &&
    (model.defaultEffort === undefined || model.efforts.includes(model.defaultEffort)) &&
    model.efforts.every((effort: unknown) => ['off', 'on', 'low', 'medium', 'high', 'xhigh', 'max'].includes(String(effort))))
}

export async function readCachedModels($: EngineInterface, connection: Connection): Promise<OllamaModel[]> {
  return savedModels(await $.store.get(cacheKey(connection.base)).catch(() => undefined))
}

export async function loadModels($: EngineInterface, connection: Connection, force = false): Promise<Discovery> {
  const base = connection.base
  const now = await $.clock.now()
  const previous = cached.get(base)
  // A retired model or unavailable server must not restart discovery on every click.
  const maxAge = previous?.discovery.complete ? MAX_AGE : RETRY_AFTER
  if (!force && previous && now >= previous.at && now - previous.at < maxAge) return previous.discovery
  const loading = pending.get(base)
  if (loading) return loading
  const operation = (async () => {
    const before = previous?.discovery.models ?? await readCachedModels($, connection)
    let discovery: Discovery
    try {
      discovery = await discoverModels($, connection)
      const receivedModels = discovery.connected || discovery.models.length > 0
      if (!discovery.complete) discovery.models = mergeModels(discovery.models, before)
      // Failure to save a cache must not discard a usable live catalog.
      if (receivedModels) await $.store.set(cacheKey(base), discovery.models).catch(() => undefined)
    } catch {
      discovery = { models: before, connected: false, complete: false, connectionIssue: 'Could not load the Ollama model list. Open Settings → Advanced and refresh.' }
    }
    cached.set(base, { at: now, discovery })
    return discovery
  })()
  pending.set(base, operation)
  try { return await operation }
  finally { if (pending.get(base) === operation) pending.delete(base) }
}
