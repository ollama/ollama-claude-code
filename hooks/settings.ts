import type { EngineInterface } from 'claude-code'
import type { Mode, Thinking, Preferences } from '../types'
export type { Mode, Preferences } from '../types'

const modeDefaults: Record<Mode, string> = { subagent: 'inkling-2-small:cloud', full: 'kimi-k3.1-pro:cloud' }

// A null model follows the mode. A string is the user's choice, even when it matches a preset.
export type SavedPreferences = Omit<Preferences, 'model'> & { model: string | null }
const initial: SavedPreferences = { enabled: true, mode: 'subagent', model: null }

function effectivePreferences(saved: SavedPreferences): Preferences {
  return { ...saved, model: saved.model ?? modeDefaults[saved.mode] }
}

export const DEFAULT_PREFERENCES: Preferences = Object.freeze(effectivePreferences(initial))

type StoredPreferences = SavedPreferences & { full?: string; subagent?: string }
type PreferenceRecord = { version: 1 | 2; value: StoredPreferences }
const fields = ['enabled', 'mode', 'model', 'fullEffort', 'subagentEffort'] as const
const storedFields = [...fields, 'full', 'subagent'] as const
const thinking: readonly Thinking[] = ['off', 'on', 'low', 'medium', 'high', 'xhigh', 'max']
const pending = new Map<string, Promise<void>>()
const DEFAULTS_KEY = 'preference-defaults-v1'

function key(sessionId: string): string {
  if (!sessionId) throw new Error('Chat preferences require a chat ID.')
  return `preferences:${encodeURIComponent(sessionId)}`
}

// Chat operations serialize locally; explicit saves also serialize publication
// of the whole default configuration. Every caller rereads durable values.
async function lock(id: string): Promise<() => void> {
  const previous = pending.get(id)
  let release!: () => void
  const next = new Promise<void>(resolve => { release = resolve })
  pending.set(id, next)
  await previous
  return () => {
    release()
    if (pending.get(id) === next) pending.delete(id)
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validField(field: string, value: unknown, baseVersion?: 1 | 2): boolean {
  if (field === 'enabled') return typeof value === 'boolean'
  if (field === 'mode') return value === 'full' || value === 'subagent'
  if (field === 'model') return typeof value === 'string' || (baseVersion === 2 && value === null)
  if (field === 'full' || field === 'subagent') return baseVersion !== 2 && typeof value === 'string'
  return (field === 'fullEffort' || field === 'subagentEffort') && (value === undefined || thinking.includes(value as Thinking))
}

function preferenceRecord(raw: unknown): PreferenceRecord {
  const { value, version } = envelope(raw, true)
  const record = version === 1 && object(value) ? { model: '', ...value } : value
  if (!object(record) || !['enabled', 'mode', 'model'].every(field => Object.hasOwn(record, field)) ||
      Object.entries(record).some(([field, value]) => !validField(field, value, version))) {
    throw new Error('Chat preferences are malformed; the saved values were left unchanged.')
  }
  const model = typeof record.model === 'string' ? record.model.trim() || null : null
  return { version, value: { ...record, model } as StoredPreferences }
}

function chatPreferences({ full, subagent, ...saved }: StoredPreferences): SavedPreferences {
  const choice = saved.mode === 'full' ? full : subagent
  return { ...saved, model: saved.model || choice?.trim() || full?.trim() || subagent?.trim() || null }
}

// Running sessions share this key, and earlier releases only accept version 1.
type SharedRecord = { version: 1; value: Omit<SavedPreferences, 'model'> & { full: string; subagent: string } }

function sharedRecord({ model, ...fields }: SavedPreferences): SharedRecord {
  return { version: 1, value: { ...fields, full: model ?? '', subagent: model ?? '' } }
}

function envelope(value: unknown, allowV2 = false): { version: 1 | 2; value: unknown } {
  if (!object(value) || (value.version !== 1 && !(allowV2 && value.version === 2)) ||
      Object.keys(value).some(field => field !== 'version' && field !== 'value') || !('value' in value)) {
    throw new Error('Chat preferences have an invalid or unsupported version; the saved values were left unchanged.')
  }
  return { version: value.version, value: value.value }
}

// A save creates the base before any field. Check for orphaned fields on
// first load and before writes, then just watch for a base in untouched chats.
async function readStored($: EngineInterface, sessionId: string, knownEmpty = false): Promise<SavedPreferences | undefined> {
  const base = key(sessionId)
  const saved = await $.store.get(base)
  if (saved === undefined && knownEmpty) return
  const record = saved === undefined ? undefined : preferenceRecord(saved)
  const keys = !record || (record.version === 1 && !record.value.model) ? storedFields : fields
  for (const field of keys) {
    const savedField = await $.store.get(`${base}:${field}`)
    if (savedField === undefined) continue
    const value = envelope(savedField).value
    const decoded = value === null && (field === 'fullEffort' || field === 'subagentEffort') ? undefined : value
    if (!record || !validField(field, decoded)) {
      throw new Error('Chat preferences are malformed; the saved values were left unchanged.')
    }
    const edit = typeof decoded === 'string' ? decoded.trim() : decoded
    if (edit !== '') Object.assign(record.value, { [field]: edit })
  }
  return record && chatPreferences(record.value)
}

async function readDefaults($: EngineInterface): Promise<SavedPreferences> {
  try {
    const saved = await $.store.get(DEFAULTS_KEY)
    return saved === undefined ? { ...initial } : chatPreferences(preferenceRecord(saved).value)
  } catch {
    throw new Error('Could not read saved defaults for new chats. The saved values were left unchanged.')
  }
}

// Keep the active chat's starting choices stable if a different chat changes
// the defaults. Preserve a null model so the first mode change still follows it.
let inherited: { id: string; value?: SavedPreferences; knownEmpty?: boolean } | undefined

export function forgetInheritedPreferences(): void {
  inherited = undefined
}

// A standalone fork supplies no parent ID. Keep Ollama off in that case.
// A choice already saved for the destination takes precedence on read.
export function inheritPreferences(id: string, value: SavedPreferences = { ...initial, enabled: false }): void {
  inherited = { id, value }
}

export async function loadSavedPreferences($: EngineInterface, sessionId: string, sourceId?: string): Promise<SavedPreferences> {
  const chatKey = key(sessionId)
  // An in-flight read from a previous chat must not replace the new chat's choices.
  const parent = sourceId && inherited?.id === sourceId ? inherited.value : undefined
  if (inherited?.id !== sessionId) inherited = { id: sessionId }
  const chat = inherited
  const release = await lock(`chat:${chatKey}`)
  try {
    const saved = await readStored($, sessionId, chat.knownEmpty)
    chat.knownEmpty = !saved
    if (saved) return saved
    if (!chat.value) {
      const source = sourceId && sourceId !== sessionId ? await readStored($, sourceId) : undefined
      chat.value = source ?? parent ?? await readDefaults($)
    }
    return chat.value
  } finally {
    release()
  }
}

export async function loadPreferences($: EngineInterface, sessionId: string, sourceId?: string): Promise<Preferences> {
  return effectivePreferences(await loadSavedPreferences($, sessionId, sourceId))
}

export async function savePreference<K extends keyof Preferences>($: EngineInterface, sessionId: string, field: K, value: Preferences[K]): Promise<Preferences> {
  return savePreferences($, sessionId, { [field]: value } as Partial<Preferences>)
}

export async function savePreferences($: EngineInterface, sessionId: string, patch: Partial<Preferences>): Promise<Preferences> {
  if (!object(patch) || Object.keys(patch).length === 0 || Object.keys(patch).some(field => !fields.includes(field as keyof Preferences))) {
    throw new Error('Invalid chat preference changes.')
  }
  // Capture and validate the complete edit before waiting or writing anything.
  const edits = fields.filter(field => Object.hasOwn(patch, field)).map(field => ({ field, value: patch[field] }))
  if (edits.some(({ field, value }) => !validField(field, value) || field === 'model' && typeof value === 'string' && !value.trim())) throw new Error('Invalid chat preference changes.')
  const chatKey = key(sessionId)
  const chat = inherited?.id === sessionId ? inherited : undefined
  const releaseDefaults = await lock('defaults')
  const releaseChat = await lock(`chat:${chatKey}`)
  try {
    // Validate the default record before any write: damaged values are never
    // replaced, even when this existing chat does not need them for seeding.
    const defaults = await readDefaults($)
    if (!await readStored($, sessionId)) {
      await $.store.set(chatKey, { version: 2, value: chat?.value ?? defaults })
    }
    // Preserve unrelated field records, including edits from another process.
    // A patch is not a storage transaction: never roll back successful fields.
    let written = 0
    try {
      for (const { field, value } of edits) {
        await $.store.set(`${chatKey}:${field}`, { version: 1, value: value === undefined ? null : value })
        written++
      }
    } catch (error) {
      if (written > 0) throw new Error('Some chat changes were saved, but the remaining changes failed. Defaults are unchanged. Reload this chat and try again.')
      throw error
    }
    // Re-read rather than publishing an optimistic merge; unrelated durable
    // field edits must be included and damaged records must not be hidden.
    let result: SavedPreferences | undefined
    try { result = await readStored($, sessionId) }
    catch { throw new Error('Chat changes were saved, but could not be read back. Defaults are unchanged. Reload this chat and try again.') }
    if (!result) throw new Error('Chat changes were saved, but the chat record is now missing. Defaults are unchanged. Reload this chat and try again.')
    try {
      await $.store.set(DEFAULTS_KEY, sharedRecord(result))
    } catch {
      throw new Error('Saved this chat, but could not update defaults for new chats. Previous defaults are unchanged; try saving again.')
    }
    return effectivePreferences(result)
  } finally {
    releaseChat()
    releaseDefaults()
  }
}
