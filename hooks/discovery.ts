import type { EngineInterface } from 'claude-code'
import type { OllamaModel } from '../types'
import { mergeModels } from './catalog'
import { discoverModels, readTags } from './ollama'
import type { Connection, Discovery } from './ollama'

const MAX_AGE = 5 * 60 * 1000
const RETRY_AFTER = 30 * 1000
type Cached = { at: number; discovery: Discovery }
const cached = new Map<string, Cached>()
const pending = new Map<string, Promise<Discovery>>()
// Endpoints a request from this process has failed to reach since its last
// success: a discovery another session saved is no evidence they are back.
const unreachable = new Set<string>()

export function invalidateStaleConnection(base: string, connected: boolean): void {
  if (cached.get(base)?.discovery.connected !== connected) cached.delete(base)
  if (connected) unreachable.delete(base)
  else unreachable.add(base)
}

function cacheKey(base: string): string {
  return `model-discovery-v2:${encodeURIComponent(base)}`
}

function savedModels(value: unknown): OllamaModel[] {
  if (!Array.isArray(value)) return []
  return value.filter((model): model is OllamaModel => model && typeof model === 'object' &&
    typeof model.name === 'string' && model.name.trim() && typeof model.isCloud === 'boolean' && model.isDecision === false &&
    Number.isSafeInteger(model.contextLength) && model.contextLength >= 0 && Array.isArray(model.efforts) &&
    (model.defaultEffort === undefined || model.efforts.includes(model.defaultEffort)) &&
    model.efforts.every((effort: unknown) => ['off', 'on', 'low', 'medium', 'high', 'xhigh', 'max'].includes(String(effort))))
}

// Catalog freshness and completeness belong to exactly these rows. Never
// persist connection health or pair a legacy array with its separate timestamp.
type Snapshot = { models: OllamaModel[]; complete: boolean; at: number }

async function readSnapshot($: EngineInterface, base: string): Promise<Snapshot> {
  const value = await $.store.get(cacheKey(base)).catch(() => undefined) as Partial<Snapshot> | undefined
  if (Array.isArray(value?.models)) {
    const models = savedModels(value.models)
    const at = Number.isSafeInteger(value.at) ? value.at! : -1
    return { models, complete: value.complete === true && models.length === value.models.length && at >= 0, at }
  }
  const legacy = await $.store.get(`model-discovery-v1:${encodeURIComponent(base)}`).catch(() => undefined)
  return { models: savedModels(legacy), complete: false, at: -1 }
}

export async function readCachedModels($: EngineInterface, connection: Connection): Promise<OllamaModel[]> {
  return (await readSnapshot($, connection.base)).models
}

function fresh(now: number, at: number, maxAge: number): boolean {
  return at >= 0 && now >= at && now - at < maxAge
}

export async function loadModels($: EngineInterface, connection: Connection, force = false,
  onCached?: (models: OllamaModel[]) => Promise<void>): Promise<Discovery> {
  const base = connection.base
  const now = await $.clock.now()
  const previous = cached.get(base)
  // A retired model or unavailable server must not restart discovery on every click.
  const maxAge = previous?.discovery.complete ? MAX_AGE : RETRY_AFTER
  if (!force && previous && fresh(now, previous.at, maxAge)) return previous.discovery
  const loading = pending.get(base)
  if (loading) return loading
  const operation = (async () => {
    const initial = previous ? undefined : await readSnapshot($, base)
    if (initial?.models.length) await onCached?.(initial.models)
    if (!force && initial?.complete && fresh(now, initial.at, MAX_AGE) && !unreachable.has(base)) {
      const tags = await readTags($, connection)
      const discovery: Discovery = 'connectionIssue' in tags
        ? { models: initial.models, complete: false, connected: false, ...tags }
        : { models: initial.models, complete: true, connected: true }
      cached.set(base, { at: discovery.connected ? initial.at : now, discovery })
      return discovery
    }
    let discovery: Discovery
    try {
      discovery = await discoverModels($, connection)
    } catch {
      discovery = { models: [], connected: false, complete: false, connectionIssue: 'Could not load the Ollama model list. Open Settings → Advanced and refresh.' }
    }
    const receivedModels = discovery.connected || discovery.models.length > 0
    const saved = initial ?? await readSnapshot($, base)
    if (!discovery.complete) {
      const before = previous ? mergeModels(saved.models, previous.discovery.models) : saved.models
      discovery.models = mergeModels(discovery.models, before)
    }
    if (discovery.connected) unreachable.delete(base)
    // Compare with shared storage, even for a repeated refresh in this process.
    // Skip whole-store writes while an identical snapshot is still fresh.
    if (receivedModels && (discovery.complete !== saved.complete || !fresh(now, saved.at, MAX_AGE) ||
        JSON.stringify(discovery.models) !== JSON.stringify(saved.models))) {
      const snapshot: Snapshot = { at: now, complete: discovery.complete, models: discovery.models }
      await $.store.set(cacheKey(base), snapshot).catch(() => undefined)
    }
    cached.set(base, { at: now, discovery })
    return discovery
  })()
  pending.set(base, operation)
  try { return await operation }
  finally { if (pending.get(base) === operation) pending.delete(base) }
}
