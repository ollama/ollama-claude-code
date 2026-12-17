import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import { DEFAULT_PREFERENCES, inheritedPreferences, inheritPreferences, loadPreferences, loadSavedPreferences } from './settings'
import type { Preferences, SavedPreferences, ViewState } from '../types'

const view = atom({ plugin: 'ollama', key: 'view' } as const, {
  owner: '',
  preferences: DEFAULT_PREFERENCES,
  models: [], endpoint: '', settingsOpen: false, openMenu: null, notice: '',
} as ViewState, { shape: 'view-v2' })

function desktopOwner(value: unknown): value is string {
  return typeof value === 'string' && /^desktop:local_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
}

// Desktop keeps a logical chat while /clear replaces its CLI process. Only
// record the mapping for a later CLI resume when the user saves a setting.
export async function preferenceOwner($: EngineInterface, sessionId: string, saving = false): Promise<string> {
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
  if (saving) await $.store.set(key, owner)
  return owner
}

// Capture the parent while Desktop still exposes its host ID. A child can
// render or start a turn inside the command, before next() returns.
let parent: { id: string; value: SavedPreferences; once: boolean } | undefined

export async function prepareBranch($: EngineInterface, sessionId: string, once = false): Promise<() => void> {
  // /clear also fires session.end. A command already captured its source.
  if (once && parent?.id === sessionId) return () => {}
  const owner = await preferenceOwner($, sessionId)
  const value = await loadSavedPreferences($, owner, sessionId)
  const source = { id: sessionId, value, once }
  parent = source
  return () => { if (parent === source) parent = undefined }
}

export const CHOOSE_MODE = 'Choose a mode to resume this chat with /ollama off, /ollama subagent or /ollama full.'

export async function startExistingChat($: EngineInterface, sessionId: string, resume: boolean): Promise<void> {
  if (!parent) inheritPreferences(await preferenceOwner($, sessionId))
  invalidatePreferences()
  if (resume) {
    // The host supplies no previous provider. Never apply another chat's defaults to this transcript.
    await getPreferences($)
    await updateView($, state => ({ ...state, needsMode: !!inheritedPreferences() }))
  }
}

async function readPreferences($: EngineInterface, sessionId: string): Promise<Preferences> {
  const owner = await preferenceOwner($, sessionId)
  if (parent && parent.id !== sessionId) {
    inheritPreferences(owner, parent.value)
    if (parent.once) parent = undefined
  }
  const previous = !latest ? await read($, view).catch(() => undefined) : undefined
  return loadPreferences($, owner, sessionId, previous?.owner === sessionId ? previous.seed : undefined)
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
  if (current.owner === owner) return current
  // Adopt an older activation's view once. A different chat always starts
  // compact, without an editor or notice left open by the previous chat.
  return { ...current, owner, ...(current.owner === undefined ? {} : {
    settingsOpen: false, openMenu: null, notice: '', modelWindow: undefined, routingWarning: undefined, ollamaThread: undefined, workers: undefined, seed: undefined, needsMode: undefined,
  }) }
}

export async function readView($: EngineInterface): Promise<ViewState> {
  const owner = await $.session.id()
  return forSession(await read($, view), owner)
}

// Another chat can change the shared address while this chat is open.
export function atEndpoint(state: ViewState, endpoint: string): ViewState {
  return state.endpoint === endpoint ? state : { ...state, endpoint, models: [], modelWindow: undefined,
    connectionIssue: undefined, notice: '', routingWarning: undefined }
}

export async function notice($: EngineInterface, message: string): Promise<void> {
  await updateView($, current => ({ ...current, notice: message }))
}

export async function updateView($: EngineInterface, change: (current: ViewState) => ViewState): Promise<void> {
  const owner = await $.session.id()
  await update($, view, current => change(forSession(current, owner)))
}
