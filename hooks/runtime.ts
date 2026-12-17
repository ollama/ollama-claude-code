import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import { initial, readDefaults, readPreferences, route, savePreferences } from './settings'
import type { ChatPreferences, Preferences, ViewState } from '../types'

const empty: ViewState = {
  owner: '',
  preferences: initial,
  models: [], endpoint: '', settingsOpen: false, openMenu: null, notice: '',
}
const view = atom({ plugin: 'ollama', key: 'view' } as const, empty, { shape: 'view-v2' })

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

export const CHOOSE_MODE = 'Choose a mode to resume this chat with /ollama off, /ollama subagent or /ollama full.'

// One selection for the active chat. The host mirrors it for redraws and
// plugin reloads. Only explicit edits go to the durable store.
function selection(preferences: ChatPreferences) {
  return { preferences, route: route(preferences) }
}

type Chat = { id: string; source?: 'resume' | 'fork'; selected?: ReturnType<typeof selection>; stored?: boolean }
let active: Chat | undefined
let parent: { id: string; preferences: ChatPreferences; once: boolean } | undefined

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

export async function getChat($: EngineInterface, source?: 'fork' | 'resume' | 'cached') {
  const id = await $.session.id()
  if (source === 'fork' || source === 'resume') active = { id, source }
  else if (active?.id !== id) active = { id }
  const chat = active
  // A hot reload can leave the previous build's unsaved choice in the host.
  const previous: ViewState & { seed?: ChatPreferences; needsMode?: boolean } = await read($, view).catch(() => empty)
  const state = forSession(previous, id)
  if (source === 'cached' && chat.selected) return { ...state, owner: id, ...chat.selected }

  const owner = await preferenceOwner($, id)
  const knownEmpty = chat.stored === false
  const saved = await readPreferences($, owner, knownEmpty) ??
    (owner !== id ? await readPreferences($, id, knownEmpty) : undefined)
  chat.stored = !!saved
  let preferences = saved ?? chat.selected?.preferences
  if (parent && parent.id !== id) {
    if (chat.source !== 'resume') preferences ??= parent.preferences
    if (parent.once) parent = undefined
  }
  if (!preferences) {
    // Desktop starts a side chat by resuming a copy. Treat it as a fork,
    // even when only the native startup hook runs.
    if (chat.source === 'fork' || await $.env.get('CLAUDE_CODE_SIDE_CHAT') === '1') preferences = { ...initial, enabled: false }
    else if (chat.source === 'resume' || previous.owner === id && previous.needsMode) preferences = { ...initial, enabled: null }
    else preferences = previous.owner === id ? previous.seed ?? previous.preferences : await readDefaults($)
  }
  if (active !== chat || id !== await $.session.id()) throw new Error('Chat changed while reading settings.')
  if (preferences !== chat.selected?.preferences) chat.selected = selection(preferences)
  // The host forbids reactive writes during a render.
  if (source !== 'cached' && (previous.owner !== id || JSON.stringify(previous.preferences) !== JSON.stringify(preferences))) {
    await updateView($, current => active === chat && current.owner === id ? { ...current, preferences } : current).catch(() => undefined)
  }
  return { ...state, owner: id, ...chat.selected }
}

export async function saveChat($: EngineInterface, id: string, patch: Partial<Preferences>, seed: ChatPreferences) {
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
