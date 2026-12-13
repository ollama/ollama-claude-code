import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import type { ModelWindow, OllamaModel, Preferences } from '../types'
import { getConnection, OllamaConnectionError, OllamaRequestError, runningContext, showModel } from './ollama'
import type { Connection } from './ollama'
import { cachedModels, invalidateStaleConnection } from './discovery'
import { getPreferences, updateView } from './runtime'
import { isCloudModel, mergeModels } from './catalog'

type Owner = { previous?: string; written?: string }
const ownerState = atom({ plugin: 'ollama', key: 'windowOwner' } as const, {} as Owner, { shape: 'context-owner-v1' })
const active = new Map<object, number>()
const released = new WeakSet<object>()
const saves = new Map<string, Promise<unknown>>()
// Only Full needs an Ollama limit while idle. Workers contribute through active.
let configured: ModelWindow | undefined
let previous: string | undefined
let written: string | undefined
let owns = false
let initialized = false
let queue = Promise.resolve()
let revision = 0
let generation = 0

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}
function overrideKey(connection: Connection, model: string): string {
  return `context-override-v1:${encodeURIComponent(JSON.stringify([connection.base, model]))}`
}

type WindowLookup = { window: ModelWindow; info?: OllamaModel | Error }

export async function lookupWindow($: EngineInterface, connection: Connection, model: string, requested?: number | null): Promise<WindowLookup> {
  if (!model) return { window: { model, endpoint: connection.base, source: 'unknown' } }
  const [info, allocation, saved] = await Promise.all([
    showModel($, connection, model).catch(error => error instanceof Error ? error : new Error('Model lookup failed.')),
    connection.base === 'https://ollama.com' || isCloudModel(model) ? undefined : runningContext($, connection, model).catch(() => undefined),
    requested === undefined ? $.store.get(overrideKey(connection, model)).catch(() => undefined) : requested,
  ])
  // Cached metadata is useful for display but cannot authorize a request.
  const metadata = info instanceof Error ? cachedModels(connection.base).find(item => item.name === model) : info
  const maximum = positive(metadata?.maximumContext) ? metadata.maximumContext : metadata?.isCloud && positive(metadata.contextLength) ? metadata.contextLength : undefined
  const declared = metadata?.isCloud ? maximum : metadata?.parameterContext
  const detected = !metadata?.isCloud && positive(allocation) ? allocation : declared
  const capacity = detected && maximum ? Math.min(detected, maximum) : detected
  const defaultContext = declared && maximum ? Math.min(declared, maximum) : declared
  const override = positive(saved) && (!maximum || saved <= maximum) ? saved : undefined
  const result: ModelWindow = {
    model, endpoint: connection.base, source: 'unknown',
    ...(maximum ? { maximum } : {}), ...(capacity ? { detected: capacity } : {}), ...(defaultContext ? { defaultContext } : {}),
  }
  const window: ModelWindow = override
    ? { ...result, override, effective: capacity ? Math.min(override, capacity) : override, source: 'manual' }
    : capacity ? { ...result, effective: capacity, source: metadata?.isCloud ? 'cloud' : positive(allocation) ? 'running' : 'parameters' }
    : result
  return { window, info }
}

export async function readModelWindow($: EngineInterface, connection: Connection, model: string): Promise<ModelWindow> {
  return (await lookupWindow($, connection, model)).window
}

async function writeModelWindow($: EngineInterface, connection: Connection, model: string, value: string): Promise<ModelWindow> {
  if (!model) throw new Error('Choose an Ollama model first.')
  const text = value.trim()
  const limit = !text || text.toLowerCase() === 'auto' ? null : /^\d+$/.test(text) ? Number(text) : 0
  if (limit !== null && !positive(limit)) throw new Error('Context must be a positive whole number of tokens, or auto.')
  // Resolve the proposed override against a single current allocation. The
  // same result is used for validation, display and the runtime limit.
  const { window } = await lookupWindow($, connection, model, limit)
  if (limit === null) await $.store.delete(overrideKey(connection, model))
  else {
    if (window.maximum && limit > window.maximum) throw new Error(`Context cannot exceed the model maximum of ${window.maximum} tokens.`)
    if (window.detected && limit > window.detected) throw new Error(`Context cannot exceed the reported capacity of ${window.detected} tokens. Change the Ollama allocation first.`)
    await $.store.set(overrideKey(connection, model), limit)
  }
  return window
}

export async function saveModelWindow($: EngineInterface, connection: Connection, model: string, value: string): Promise<ModelWindow> {
  const key = overrideKey(connection, model)
  const operation = (saves.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => writeModelWindow($, connection, model, value))
  saves.set(key, operation)
  try { return await operation }
  finally { if (saves.get(key) === operation) saves.delete(key) }
}

// The host has one runtime cap. A captured worker retains its limit until it
// completes, even when the configured model changes during its execution.
async function apply($: EngineInterface): Promise<void> {
  const current = await $.env.get('CLAUDE_CODE_MAX_CONTEXT_TOKENS')
  if (!initialized) {
    const record = await read($, ownerState).catch(() => undefined)
    if (record?.written && record.written === current) {
      previous = record.previous
      written = record.written
      owns = true
    }
    initialized = true
  }
  if (owns && current !== written) {
    // Another writer took over. Its value becomes the baseline, never ours to
    // restore, and its explicit cap remains part of the minimum below.
    owns = false
    written = undefined
  }
  if (!owns) previous = current
  const disabled = /^(1|true|yes|on)$/i.test(await $.env.get('DISABLE_COMPACT') ?? '')
  const limits = disabled ? [] : [...active.values()]
  if (!disabled && configured?.effective) limits.push(configured.effective)
  const baseline = previous === undefined ? undefined : Number(previous)
  if (limits.length && positive(baseline)) limits.push(baseline)
  const target = limits.length ? String(Math.min(...limits)) : previous
  if (target !== current) {
    const result = await $.env.set('CLAUDE_CODE_MAX_CONTEXT_TOKENS', target)
    if ('deny' in result) return
  } else if (!owns || limits.length) return
  if (!limits.length) {
    owns = false
    written = undefined
    await update($, ownerState, () => ({}))
  } else {
    owns = true
    written = target
    await update($, ownerState, () => ({ ...(previous !== undefined ? { previous } : {}), written }))
  }
}
function sync($: EngineInterface): Promise<void> {
  const operation = queue.catch(() => undefined).then(() => apply($))
  queue = operation.catch(() => undefined)
  return operation
}

export async function captureWindow($: EngineInterface, run: object, connection: Connection, model: string): Promise<OllamaModel | Error | undefined> {
  const captured = generation
  const version = revision
  const { window, info } = await lookupWindow($, connection, model)
  if (captured !== generation || released.has(run)) return
  // A new allocation supersedes the startup value for this selection. Runs
  // already in progress keep their own captured limits until they finish.
  if (version === revision && configured?.endpoint === connection.base && configured.model === model) configured = window
  if (window.effective) active.set(run, window.effective)
  await sync($)
  return info
}
export async function releaseWindow($: EngineInterface, run: object): Promise<void> {
  released.add(run)
  active.delete(run)
  await sync($)
}

type WindowOptions = {
  owner?: string
  preferences?: Preferences
  connection?: Connection
  inspect?: boolean
  prepared?: WindowLookup
}

export async function refreshConfiguredWindow($: EngineInterface, options: WindowOptions = {}): Promise<ModelWindow | undefined> {
  const version = ++revision
  const owner = options.owner ?? await $.session.id()
  const preferences = options.preferences ?? await getPreferences($)
  if (version !== revision || owner !== await $.session.id()) return
  const full = preferences.enabled && preferences.mode === 'full'
  if (!full && configured) {
    configured = undefined
    await sync($)
  }
  const { prepared } = options
  if (!full && !options.inspect && !prepared) return
  const connection = options.connection ?? await getConnection($)
  if (prepared && (prepared.window.endpoint !== connection.base || prepared.window.model !== preferences.model)) return
  const { window, info } = prepared ?? await lookupWindow($, connection, preferences.model)
  if (version !== revision || owner !== await $.session.id()) return window
  const live = info instanceof Error ? undefined : info
  const failure = info instanceof OllamaConnectionError ? info : undefined
  if (failure || live) invalidateStaleConnection(connection.base, Boolean(live))
  if (full) configured = window
  try {
    await updateView($, current => {
      if (current.owner !== owner || current.endpoint !== connection.base || version !== revision) return current
      const state = { ...current, modelWindow: window, notice: prepared ? '' : current.notice }
      if (failure) return { ...state, connected: false, connectionIssue: failure.message }
      if (info instanceof OllamaRequestError && info.response.status === 404) {
        return { ...state, models: current.models.filter(row => row.name !== window.model) }
      }
      if (!live) return state
      const models = mergeModels([live], current.models)
      // A working model does not necessarily grant access to the model list.
      if (current.connectionIssue && current.connectionIssue !== new OllamaConnectionError(connection.base).message) return { ...state, models }
      return { ...state, models, connected: true, connectionIssue: undefined }
    })
  } finally {
    if (full) await sync($)
  }
  return window
}

export async function resetWindows($: EngineInterface, recover = false): Promise<void> {
  ++revision
  ++generation
  configured = undefined
  active.clear()
  await queue
  if (recover && !owns) {
    const record = await read($, ownerState)
    if (record?.written && record.written === await $.env.get('CLAUDE_CODE_MAX_CONTEXT_TOKENS')) {
      previous = record.previous
      written = record.written
      owns = true
    }
  }
  await sync($)
}
