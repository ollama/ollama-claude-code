import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import { copyPreferences, forgetRedundantPreferences, loadPreferences, DEFAULT_PREFERENCES } from './settings'
import type { Preferences, ViewState } from '../types'
export type { ViewState } from '../types'

export const view = atom({ plugin: 'ollama', key: 'view' } as const, {
  owner: '',
  preferences: DEFAULT_PREFERENCES,
  models: [], connected: false, endpoint: '', settingsOpen: false, openMenu: null, notice: '',
} as ViewState, { shape: 'view-v2' })

let clearedSession: string | undefined

export function rememberClear(sessionId: string): void {
  clearedSession = sessionId
}

function desktopOwner(value: unknown): value is string {
  return typeof value === 'string' && /^desktop:local_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
}

// Desktop keeps a logical chat while /clear replaces its CLI process. Persist
// an alias so that Desktop and a later CLI resume resolve the same preferences.
export async function preferenceOwner($: EngineInterface, sessionId: string): Promise<string> {
  const key = `chat-owner-v1:${encodeURIComponent(sessionId)}`
  const saved = await $.store.get(key)
  if (saved !== undefined) {
    if (!desktopOwner(saved)) throw new Error('The saved chat identity needs attention.')
    return saved
  }
  if (sessionId !== await $.session.id() || await $.env.get('CLAUDE_CODE_ENTRYPOINT') !== 'claude-desktop') return sessionId
  const hostId = await $.env.get('CLAUDE_CODE_HOST_SESSION_ID')
  const owner = `desktop:${hostId}`
  if (!desktopOwner(owner)) return sessionId
  await copyPreferences($, sessionId, owner)
  await $.store.set(key, owner)
  return owner
}

// Earlier versions left a copy under each Desktop process ID. Each delete
// rewrites the whole store, so retire only a small batch after startup.
export async function forgetAliasedPreferences($: EngineInterface): Promise<void> {
  const keys = new Set(await $.store.keys())
  const copies = new Map<string, Set<string>>()
  for (const name of keys) {
    if (!name.startsWith('preferences:')) continue
    const id = name.split(':')[1]
    if (!id || !keys.has(`chat-owner-v1:${id}`)) continue
    if (!copies.has(id)) copies.set(id, new Set())
    copies.get(id)!.add(name)
  }
  let remaining = 8
  for (const [id, names] of copies) {
    try {
      const source = decodeURIComponent(id)
      if (source.startsWith('desktop:')) continue
      const owner = await $.store.get(`chat-owner-v1:${id}`)
      if (!desktopOwner(owner) || !keys.has(`preferences:${encodeURIComponent(owner)}`)) continue
      if (await forgetRedundantPreferences($, source, owner, names) && --remaining === 0) break
    } catch {
      // Malformed IDs, unreadable settings and interrupted cleanup can wait.
    }
  }
}

export async function copyChatPreferences($: EngineInterface, sourceId: string, targetId: string): Promise<Preferences> {
  const source = await preferenceOwner($, sourceId)
  await copyPreferences($, source, targetId)
  return loadPreferences($, await preferenceOwner($, targetId))
}

async function readPreferences($: EngineInterface, sessionId: string): Promise<Preferences> {
  if (clearedSession && clearedSession !== sessionId) {
    const source = clearedSession
    const preferences = await copyChatPreferences($, source, sessionId)
    if (clearedSession === source) clearedSession = undefined
    return preferences
  }
  const owner = await preferenceOwner($, sessionId)
  // Recover a missing alias destination from the original before using defaults.
  return owner === sessionId ? loadPreferences($, owner) : copyPreferences($, sessionId, owner)
}

// Redraws reuse the most recent durable read. Prompts and new runs
// always read the store, including changes made by another Claude process.
let latest: { owner: string; preferences: Preferences } | undefined
export let preferenceRevision = 0

export function invalidatePreferences(): void {
  preferenceRevision++
  latest = undefined
}

export async function getPreferences($: EngineInterface): Promise<Preferences> {
  const owner = await $.session.id()
  const revision = preferenceRevision
  const preferences = await readPreferences($, owner)
  if (owner === await $.session.id() && revision === preferenceRevision) {
    const previous = latest
    if (previous?.owner === owner && JSON.stringify(previous.preferences) === JSON.stringify(preferences)) return preferences
    latest = { owner, preferences }
    if (previous?.owner === owner) {
      await updateView($, state => state.owner === owner && latest?.preferences === preferences
        ? { ...state, preferences } : state).catch(() => undefined)
    }
  }
  return preferences
}

export async function preferencesForRender($: EngineInterface, owner: string): Promise<Preferences> {
  const before = latest
  if (before?.owner === owner) return before.preferences
  // A render may precede session.start. It cannot publish reactive state.
  const revision = preferenceRevision
  const preferences = await readPreferences($, owner)
  if (revision === preferenceRevision && latest === before) latest = { owner, preferences }
  return latest?.owner === owner ? latest.preferences : preferences
}

function forSession(current: ViewState, owner: string): ViewState {
  // Retire obsolete notices saved by older versions of the status bar.
  if (current.notice === 'The model switch did not finish. Choose a model with /model or select the use setting again to retry.' ||
      (current.preferences?.mode === 'subagent' && current.notice?.endsWith(' · history: The previous assistant response is unavailable. Start a new conversation. Change model with /model or Ollama settings.'))) {
    current = { ...current, notice: '' }
  }
  if (current.owner === owner) return current
  // Adopt an older activation's view once. A different chat always starts
  // compact, without an editor or notice left open by the previous chat.
  return { ...current, owner, ...(current.owner === undefined ? {} : {
    settingsOpen: false, openMenu: null, notice: '', modelWindow: undefined, routingWarning: undefined,
  }) }
}

export async function readView($: EngineInterface): Promise<ViewState> {
  const owner = await $.session.id()
  return forSession(await read($, view), owner)
}

export async function notice($: EngineInterface, message: string): Promise<void> {
  await updateView($, current => ({ ...current, notice: message }))
}

export async function updateView($: EngineInterface, change: (current: ViewState) => ViewState): Promise<void> {
  const owner = await $.session.id()
  await update($, view, current => change(forSession(current, owner)))
}
