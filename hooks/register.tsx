import type { EngineInterface, Register } from 'claude-code'
import { forgetInheritedPreferences, inheritedPreferences, loadPreferences, savePreferences } from './settings'
import type { OllamaModel, Preferences, ViewState } from '../types'
import { getConnection, OllamaConnectionError, saveConnection, showModel } from './ollama'
import { cachedModels, loadModels } from './discovery'
import {
  atEndpoint, CHOOSE_MODE, getPreferences, invalidatePreferences, notice, prepareBranch,
  preferenceOwner, preferenceRevision, preferencesForRender, readView, startExistingChat, updateView,
} from './runtime'
import { modeLabels, renderUI } from './ui'
import { executionCompact, executionComplete, executionFetch, executionSpawn, executionStep, forgetChat, recordResponse } from './execution'
import { lookupWindow, refreshConfiguredWindow, resetWindows, saveModelWindow } from './window'
import { connectionAddress } from './route'

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'Could not save this change. Try again.'
}

let refreshVersion = 0
let selectionVersion = 0
let refreshedSession = ''

async function desktopSession($: EngineInterface): Promise<boolean> {
  return await $.env.get('CLAUDE_CODE_ENTRYPOINT') === 'claude-desktop' || (await $.session.surfaces()).includes('desktop')
}

// A model confirmed by /api/show can be missing from /api/tags.
function pickerRows(current: ViewState, models: OllamaModel[]): OllamaModel[] {
  const { modelWindow, preferences, endpoint } = current
  if (modelWindow?.model !== preferences.model || modelWindow.endpoint !== endpoint) return models
  const selected = current.models.find(row => row.name === preferences.model)
  return selected ? [selected, ...models.filter(row => row.name !== selected.name)] : models
}

async function refresh($: EngineInterface, reason: 'session' | 'picker' | 'endpoint' = 'session'): Promise<void> {
  const owner = await $.session.id()
  // The native session.start can dispatch classic.SessionStart inside next().
  // Both events must work independently, but only one should load the model.
  if (reason === 'session' && owner === refreshedSession) return
  const savedAddress = reason === 'endpoint'
  const version = ++refreshVersion
  const revision = preferenceRevision
  refreshedSession = owner
  try {
    const preferences = await getPreferences($)
    const seed = inheritedPreferences()
    const connection = await getConnection($)
    if (version !== refreshVersion || await $.session.id() !== owner) return
    await updateView($, current => {
      const state = { ...atEndpoint(current, connection.base),
        ...(revision === preferenceRevision ? { preferences, seed } : {}),
        ...(reason === 'session' ? { models: [], notice: '', connectionIssue: undefined, modelWindow: undefined } : {}) }
      if (reason === 'picker') {
        const cached = cachedModels(connection.base)
        if (cached.length) state.models = pickerRows(state, cached)
      }
      return state
    })
    if (reason !== 'session') {
      const { models, connectionIssue } = await loadModels($, connection)
      if (version !== refreshVersion || await $.session.id() !== owner) return
      await updateView($, current => current.endpoint !== connection.base ? current :
        { ...current, models: pickerRows(current, models), connectionIssue, notice: savedAddress ? '' : current.notice })
    }
    if (reason !== 'picker' && version === refreshVersion) {
      await refreshConfiguredWindow($, { owner, connection, inspect: savedAddress,
        preferences: revision === preferenceRevision ? preferences : undefined }).catch(() => undefined)
    }
  } catch (error) {
    if (version !== refreshVersion || await $.session.id() !== owner) return
    await updateView($, current => ({ ...current, connectionIssue: message(error), notice: savedAddress ? '' : current.notice }))
  }
}

async function openSettings($: EngineInterface, view: 'desktop' | 'settings' | 'model') {
  await updateView($, current => ({ ...current, settingsOpen: true, openMenu: view === 'model' ? { key: 'model' } : null }))
  if (view !== 'settings') void refresh($, 'picker').catch(() => undefined)
  // Subagents waits until settings open to look up the selected model's effort options.
  const { owner, preferences, modelWindow, endpoint } = await readView($)
  if (preferences.enabled && preferences.mode === 'subagent' &&
      (modelWindow?.model !== preferences.model || modelWindow.endpoint !== endpoint)) {
    void refreshConfiguredWindow($, { owner, preferences, inspect: true }).catch(() => undefined)
  }
}

async function persist($: EngineInterface, patch: Partial<Preferences>, owner?: string): Promise<Preferences> {
  const sessionId = owner ?? await $.session.id()
  if (owner !== undefined && sessionId !== await $.session.id()) return getPreferences($)
  if (!('enabled' in patch) && (await readView($)).needsMode) throw new Error(CHOOSE_MODE)
  const selection = patch.model ? ++selectionVersion : undefined
  const connection = patch.model ? await getConnection($) : undefined
  const prepared = connection && patch.model ? await lookupWindow($, connection, patch.model) : undefined
  // Another selection or a change of chat can overtake a slow metadata request.
  if (selection && (sessionId !== await $.session.id() || selection !== selectionVersion)) return getPreferences($)
  if (prepared?.info instanceof Error) throw prepared.info
  invalidatePreferences()
  const savedOwner = await preferenceOwner($, sessionId, true)
  try {
    const preferences = await savePreferences($, savedOwner, patch)
    if (await $.session.id() === sessionId) {
      const routingChanged = 'enabled' in patch || 'model' in patch || 'mode' in patch
      await updateView($, current => ({ ...current, preferences, seed: undefined, needsMode: undefined, notice: '',
        routingWarning: routingChanged ? undefined : current.routingWarning }))
      if (routingChanged) {
        const inspect = preferences.enabled && preferences.mode === 'subagent' && !prepared && (await readView($)).settingsOpen
        void refreshConfiguredWindow($, { owner: sessionId, preferences, connection, prepared, inspect }).catch(() => undefined)
      }
    }
    return preferences
  } catch (error) {
    // A chat save can succeed before publishing its new-chat default fails.
    // Show what execution will actually read, alongside the save warning.
    const preferences = await loadPreferences($, savedOwner).catch(() => undefined)
    if (preferences && await $.session.id() === sessionId) await updateView($, current => ({ ...current, preferences }))
    throw error
  } finally {
    invalidatePreferences()
  }
}

async function change<K extends keyof Preferences>($: EngineInterface, field: K, value: Preferences[K], owner: string): Promise<void> {
  try { await persist($, { [field]: value }, owner) }
  catch (error) {
    if (await $.session.id() !== owner) return
    if (error instanceof OllamaConnectionError) {
      await updateView($, current => ({ ...current, connectionIssue: error.message, notice: '' }))
    } else await notice($, message(error))
  }
}

async function endpoint($: EngineInterface, value: string): Promise<void> {
  try {
    await saveConnection($, value)
    selectionVersion++
    await refresh($, 'endpoint')
  } catch (error) { await notice($, message(error)) }
}

async function contextLimit($: EngineInterface, value: string, owner: string, base: string, model: string): Promise<void> {
  if (await $.session.id() !== owner) return
  try {
    const connection = await getConnection($)
    if (connection.base !== base || await $.session.id() !== owner) return
    const saved = await saveModelWindow($, connection, model, value)
    if (await $.session.id() === owner) await refreshConfiguredWindow($, { owner, prepared: { window: saved } })
  } catch (error) { if (await $.session.id() === owner) await notice($, message(error)) }
}

// The launcher already configures Claude's provider and model. Match its host
// marker and endpoint so other managed providers can still use the mod.
async function usesOllamaLauncher($: EngineInterface): Promise<boolean> {
  if (await $.env.get('CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST') !== '1') return false
  const provider = await $.env.get('ANTHROPIC_BASE_URL')
  if (!provider) return false
  const host = await $.env.get('OLLAMA_HOST')
  try { return connectionAddress(provider) === connectionAddress(host ?? '') }
  catch { return false }
}

let launched: boolean | undefined
const isLaunched = async ($: EngineInterface) => launched ??= await usesOllamaLauncher($)

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    await $.command.register({ name: 'ollama', description: 'Configure Ollama for this chat', argumentHint: '[model [MODEL] | full | subagent | off]', immediate: true })
    await resetWindows($, true).catch(() => undefined)
    // Discard obsolete caches without reading or migrating their contents.
    for (const key of await $.store.keys().catch(() => [])) {
      if (key.startsWith('request-template-v1:') || key === 'request-template-index-v1' ||
          /^model-discovery-(?:v1|v2|at-v1):/.test(key)) {
        await $.store.delete(key).catch(() => undefined)
      }
    }
    const started = await next(e)
    await refresh($).catch(() => undefined)
    return started
  })

  // Native /new is a clear alias. The classic lifecycle also covers a
  // replacement session that has no native session.start or command callback.
  on('classic.SessionStart', async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    if (e.source === 'fork' || e.source === 'resume') {
      await startExistingChat($, e.session_id, e.source === 'resume')
      refreshedSession = ''
    }
    const result = await next(e)
    await refresh($).catch(() => undefined)
    return result
  })

  on('session.end', async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    invalidatePreferences()
    selectionVersion++
    if (refreshedSession === e.sessionId) {
      refreshedSession = ''
      refreshVersion++
    }
    if (e.reason === 'clear') await prepareBranch($, e.sessionId, true).catch(() => undefined)
    else forgetInheritedPreferences()
    forgetChat(e.sessionId)
    await resetWindows($).catch(() => undefined)
    return next(e)
  })

  on('command.run', async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    if (!['clear', 'new', 'reset', 'branch', 'resume'].includes(e.command)) return next(e)
    invalidatePreferences()
    refreshVersion++
    const finish = e.command === 'resume' ? undefined : await prepareBranch($, await $.session.id())
    try {
      const result = await next(e)
      try {
        const preferences = await getPreferences($)
        await updateView($, current => ({ ...current, preferences, notice: '' }))
        if (await $.session.id() !== refreshedSession) await refresh($)
      } catch (error) { await notice($, message(error)).catch(() => undefined) }
      return result
    } finally {
      finish?.()
      invalidatePreferences()
    }
  })

  on('command.run', { command: 'ollama' }, async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    try {
      const [command, ...rest] = e.args.trim().split(/\s+/)
      if (!command || (command === 'model' && !rest.length)) {
        await openSettings($, await desktopSession($) ? 'desktop' : command === 'model' ? 'model' : 'settings')
        return {}
      }
      let preferences: Preferences
      if (command === 'model') preferences = await persist($, { model: rest.join(' ') })
      else if (!rest.length && command === 'off') preferences = await persist($, { enabled: false })
      else if (!rest.length && (command === 'full' || command === 'subagent')) {
        preferences = await persist($, { mode: command, enabled: true })
      } else throw new Error('Use /ollama model [MODEL], /ollama full, /ollama subagent, or /ollama off.')
      if (await $.env.get('CLAUDE_CODE_ENTRYPOINT') === 'claude-desktop') return {}
      if (command === 'model') return { text: `Ollama model · ${preferences.model}`, isTextDisplayOnly: true }
      if (!preferences.enabled) return { text: 'Ollama off · Claude runs this chat and its subagents.', isTextDisplayOnly: true }
      return { text: `Ollama · ${modeLabels[preferences.mode]} · ${preferences.model}`, isTextDisplayOnly: true }
    } catch (error) { return { text: message(error), isTextDisplayOnly: true, exitCode: 1 } }
  })

  on('prompt.submit', async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    const owner = await $.session.id()
    const userMessage = !e.isMeta && !e.command && (['composer', 'bridge', 'sdk'].includes(e.origin.kind) || e.origin.kind === 'plugin' && e.origin.asUser)
    if (owner !== refreshedSession) await refresh($).catch(() => undefined)
    else if (userMessage) await getPreferences($).catch(() => undefined)
    const view = userMessage ? await readView($).catch(() => undefined) : undefined
    if (view?.needsMode) return { drop: CHOOSE_MODE }
    // Check a new upload before Claude merges it with other messages in the transcript.
    if (view?.preferences.enabled && view.preferences.mode === 'full' && e.attachments?.some(item => item.type === 'image')) {
      const model = await getConnection($).then(connection => showModel($, connection, view.preferences.model)).catch(() => undefined)
      if (model?.vision === false) return { drop: 'Choose a model with vision support to send an image.' }
    }
    const result = await next(e)
    if (result.drop === undefined && userMessage) {
      if (view?.owner === owner && view.openMenu?.key === 'compact-mode') {
        await updateView($, current => current.owner === owner && current.openMenu?.key === 'compact-mode'
          ? { ...current, openMenu: null } : current).catch(() => undefined)
      }
    }
    return result
  })
  on('session.append', { door: 'response' }, recordResponse)

  on('agent.spawn', async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    return executionSpawn($, e, next)
  })
  on('turn.step', async function* ($, e, next) {
    if (await isLaunched($)) return yield* next(e)
    return yield* executionStep($, e, next)
  })
  on('turn.complete', async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    return executionComplete($, e, next)
  })
  on('session.compact', async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    return executionCompact($, e, next)
  })
  on('http.fetch', async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    return executionFetch($, e, next)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    if (e.props.hasSurvey) return next(e)
    const owner = await $.session.id()
    const preferences = await preferencesForRender($, owner).catch(() => undefined)
    const current = await readView($)
    const state = preferences ? { ...current, preferences } : current
    return renderUI($, e, state, {
      setMode: async value => {
        try { await persist($, value === 'never' ? { enabled: false } : { enabled: true, mode: value }, owner) }
        catch (error) { if (await $.session.id() === owner) await notice($, message(error)) }
      },
      setModel: value => change($, 'model', value, owner),
      setEffort: value => change($, state.preferences.mode === 'full' ? 'fullEffort' : 'subagentEffort', value, owner),
      toggleSettings: async () => {
        if (await $.session.id() !== owner) return
        if (!state.settingsOpen) return openSettings($, e.surface === 'desktop' ? 'desktop' : 'settings')
        await updateView($, current => ({ ...current, settingsOpen: false, openMenu: null }))
      },
      setOpenMenu: async openMenu => {
        if (await $.session.id() !== owner) return
        const openingModel = openMenu?.key === 'model' && (await readView($)).openMenu?.key !== 'model'
        await updateView($, current => ({ ...current, openMenu }))
        if (openingModel) void refresh($, 'picker').catch(() => undefined)
        if (openMenu?.key === 'advanced') await refreshConfiguredWindow($, { owner, inspect: true }).catch(() => undefined)
      },
      setEndpoint: value => endpoint($, value),
      setContext: value => contextLimit($, value, owner, state.endpoint, state.preferences.model),
    })
  })
}
