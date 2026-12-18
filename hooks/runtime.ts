import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import { initial, readDefaults, readPreferences, route, savePreferences } from './settings'
import type { Preferences, SavedPreferences, ViewState } from '../types'

const empty: ViewState = {
  owner: '',
  preferences: initial,
  models: [], endpoint: '', settingsOpen: false, openMenu: null, notice: '',
}
const view = atom({ plugin: 'ollama', key: 'view' } as const, empty, { shape: 'view-v2' })

const sessionIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const desktopPrefix = 'desktop:local_'
function desktopOwner(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(desktopPrefix) && sessionIdPattern.test(value.slice(desktopPrefix.length))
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

async function savedPreferences($: EngineInterface, id: string, knownEmpty = false) {
  const owner = await preferenceOwner($, id)
  return await readPreferences($, owner, knownEmpty) ??
    (owner !== id ? readPreferences($, id, knownEmpty) : undefined)
}

// Desktop resumes a copy for a fork. After /clear, an earlier CLI ID can
// be the one that maps to the parent's saved Desktop settings.
async function startingPreferences($: EngineInterface, id: string) {
  if (await $.env.get('CLAUDE_CODE_ENTRYPOINT') === 'claude-desktop') {
    const parents = await $.env.get('CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS')
    for (const candidate of parents?.split(',') ?? []) {
      if (candidate === id || !sessionIdPattern.test(candidate)) continue
      const saved = await savedPreferences($, candidate)
      if (saved) return saved
    }
    if (await $.env.get('CLAUDE_CODE_SIDE_CHAT') === '1') return { ...initial, enabled: false }
  }
  return readDefaults($)
}

// One selection for the active chat. The host mirrors it for redraws and
// plugin reloads. Only explicit edits go to the durable store.
function selection(preferences: SavedPreferences) {
  return { preferences, route: route(preferences) }
}

type Chat = { id: string; selected?: ReturnType<typeof selection>; stored?: boolean }
let active: Chat | undefined
let parent: { id: string; preferences: SavedPreferences; once: boolean } | undefined

export async function prepareBranch($: EngineInterface, id: string, once = false) {
  if (once && parent?.id === id) return () => {}
  const { preferences } = await getChat($)
  const source = { id, preferences, once }
  parent = source
  return () => { if (parent === source) parent = undefined }
}

export function endChat(id: string) {
  if (active?.id === id) active = undefined
}

export async function getChat($: EngineInterface, source?: 'cached') {
  const id = await $.session.id()
  if (active?.id !== id) active = { id }
  const chat = active
  const previous = await read($, view).catch(() => empty)
  const state = forSession(previous, id)
  if (source === 'cached' && chat.selected) return { ...state, owner: id, ...chat.selected }

  const saved = await savedPreferences($, id, chat.stored === false)
  chat.stored = !!saved
  let preferences = saved ?? chat.selected?.preferences
  if (parent && parent.id !== id) {
    preferences ??= parent.preferences
    if (parent.once) parent = undefined
  }
  if (previous.owner === id && previous.preferences.enabled != null) preferences ??= previous.preferences
  preferences ??= await startingPreferences($, id)
  if (active !== chat || id !== await $.session.id()) throw new Error('Chat changed while reading settings.')
  if (preferences !== chat.selected?.preferences) chat.selected = selection(preferences)
  // The host forbids reactive writes during a render.
  if (source !== 'cached' && (previous.owner !== id || JSON.stringify(previous.preferences) !== JSON.stringify(preferences))) {
    await updateView($, current => active === chat && current.owner === id ? { ...current, preferences } : current).catch(() => undefined)
  }
  return { ...state, owner: id, ...chat.selected }
}

export async function saveChat($: EngineInterface, id: string, patch: Partial<Preferences>, seed: SavedPreferences) {
  const owner = await preferenceOwner($, id, true)
  try {
    const preferences = await savePreferences($, owner, patch, seed)
    const selected = selection(preferences)
    if (id === await $.session.id()) {
      active = { id, selected, stored: true }
      await updateView($, state => state.owner !== id ? state : { ...state, preferences, notice: '',
        routingWarning: 'enabled' in patch || patch.model ? undefined : state.routingWarning })
    }
    return selected
  } catch (error) {
    // A chat edit may have succeeded before publishing the default failed.
    if (id === await $.session.id()) await getChat($).catch(() => undefined)
    throw error
  }
}

function forSession(current: ViewState, owner: string): ViewState {
  if (current.owner === owner) return current
  return current.owner === undefined ? { ...current, owner } : { ...empty, owner }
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
