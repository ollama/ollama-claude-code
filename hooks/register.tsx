import type { EngineInterface, Register } from 'claude-code'
import { loadPreferences, savePreferences } from './settings'
import type { OllamaModel, Preferences, ViewState } from '../types'
import { getConnection, saveConnection, UnsupportedModelError } from './ollama'
import { loadModels, readCachedModels } from './discovery'
import {
  copyChatPreferences, forgetAliasedPreferences, getPreferences, invalidatePreferences, notice,
  preferenceOwner, preferenceRevision, preferencesForRender, readView, rememberClear, updateView,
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

// A list refresh has no effort settings. Keep the selection's live details
// when it is still present in the refreshed list for this endpoint.
function pickerRows(current: ViewState, models: OllamaModel[]): OllamaModel[] {
  const selected = current.models.find(row => row.name === current.preferences.model)
  return selected?.efforts.length ? models.map(row => row.name === selected.name ? selected : row) : models
}

async function refresh($: EngineInterface, reason: 'session' | 'picker' | 'refresh' = 'session'): Promise<void> {
  const owner = await $.session.id()
  // The native session.start can dispatch classic.SessionStart inside next().
  // Both events must work independently, but only one should load the model.
  if (reason === 'session' && owner === refreshedSession) return
  const requested = reason === 'refresh'
  const version = ++refreshVersion
  const revision = preferenceRevision
  refreshedSession = owner
  try {
    const preferences = await getPreferences($)
    const connection = await getConnection($)
    // Restore saved choices locally. Only the picker or an explicit refresh
    // needs to enumerate every local and cloud model.
    const saved = reason === 'session' ? await readCachedModels($, connection) : undefined
    if (version !== refreshVersion || await $.session.id() !== owner) return
    await updateView($, current => ({ ...current, ...(revision === preferenceRevision ? { preferences } : {}),
      ...(current.endpoint !== connection.base ? { models: [], connected: false, connectionIssue: undefined, notice: '', routingWarning: undefined } : {}),
      ...(saved ? { models: saved, connected: false, connectionIssue: undefined } : {}), endpoint: connection.base }))
    if (reason !== 'session') {
      const { models, connected, connectionIssue } = await loadModels($, connection, requested, async models => {
        if (version !== refreshVersion || await $.session.id() !== owner) return
        await updateView($, current => ({ ...current, models: pickerRows(current, models), connected: false }))
      })
      if (version !== refreshVersion || await $.session.id() !== owner) return
      await updateView($, current => ({ ...current, models: pickerRows(current, models), connected, connectionIssue, notice: requested ? '' : current.notice }))
    }
    if (reason !== 'picker' && version === refreshVersion) {
      await refreshConfiguredWindow($, { owner, connection, inspect: requested,
        preferences: revision === preferenceRevision ? preferences : undefined }).catch(() => undefined)
    }
  } catch (error) {
    if (version !== refreshVersion || await $.session.id() !== owner) return
    await updateView($, current => ({ ...current, connected: false, connectionIssue: message(error), notice: requested ? '' : current.notice }))
  }
}

async function openSettings($: EngineInterface, picker = false) {
  await updateView($, current => ({ ...current, settingsOpen: true, openMenu: picker ? { key: 'model' } : null }))
  if (picker) void refresh($, 'picker').catch(() => undefined)
  // Subagents has no idle model lookup. Load the selected model's effort
  // options when the user opens settings, without fetching the whole list.
  const { owner, preferences, modelWindow, endpoint } = await readView($)
  if (preferences.enabled && preferences.mode === 'subagent' &&
      (modelWindow?.model !== preferences.model || modelWindow.endpoint !== endpoint)) {
    void refreshConfiguredWindow($, { owner, preferences, inspect: true }).catch(() => undefined)
  }
}

async function persist($: EngineInterface, patch: Partial<Preferences>, owner?: string): Promise<Preferences> {
  const selection = patch.model ? ++selectionVersion : undefined
  const sessionId = owner ?? await $.session.id()
  // A picker choice is explicit. A typed name while Off can be saved offline.
  const check = patch.model && sessionId === await $.session.id() &&
    (owner !== undefined || (await preferencesForRender($, sessionId)).enabled)
  const connection = check ? await getConnection($) : undefined
  const prepared = connection && patch.model ? await lookupWindow($, connection, patch.model) : undefined
  // Another selection or a change of chat can overtake a slow metadata request.
  if (selection && ((connection && sessionId !== await $.session.id()) || selection !== selectionVersion)) return getPreferences($)
  if (prepared?.info instanceof UnsupportedModelError) throw prepared.info
  invalidatePreferences()
  const savedOwner = await preferenceOwner($, sessionId)
  try {
    const preferences = await savePreferences($, savedOwner, patch)
    if (await $.session.id() === sessionId) {
      const routingChanged = 'enabled' in patch || 'model' in patch || 'mode' in patch
      await updateView($, current => ({ ...current, preferences, notice: '', routingWarning: routingChanged ? undefined : current.routingWarning }))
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
  catch (error) { if (await $.session.id() === owner) await notice($, message(error)) }
}

async function endpoint($: EngineInterface, value: string): Promise<void> {
  try {
    await saveConnection($, value)
    selectionVersion++
    await refresh($, 'refresh')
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
    await resetWindows($, true).catch(() => undefined)
    // Discard old request caches without reading or migrating their contents.
    for (const key of await $.store.keys().catch(() => [])) {
      if (key.startsWith('request-template-v1:') || key === 'request-template-index-v1') {
        await $.store.delete(key).catch(() => undefined)
      }
    }
    const started = await next(e)
    await $.command.register({ name: 'ollama', description: 'Configure Ollama for this chat', argumentHint: '[model [MODEL] | full | subagent | off]', immediate: true })
    await refresh($).catch(() => undefined)
    void forgetAliasedPreferences($).catch(() => undefined)
    return started
  })

  // Native /new is a clear alias. The classic lifecycle also covers a
  // replacement session that has no native session.start or command callback.
  on('classic.SessionStart', async ($, e, next) => {
    if (await isLaunched($)) return next(e)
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
    if (e.reason === 'clear') rememberClear(e.sessionId)
    forgetChat(e.sessionId)
    await resetWindows($).catch(() => undefined)
    return next(e)
  })

  on('command.run', async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    if (!['clear', 'new', 'reset', 'branch', 'resume'].includes(e.command)) return next(e)
    invalidatePreferences()
    refreshVersion++
    const before = await $.session.id()
    const result = await next(e)
    try {
      const after = await $.session.id()
      if (after !== before && e.command !== 'resume') await copyChatPreferences($, before, after)
      const preferences = await getPreferences($)
      await updateView($, current => ({ ...current, preferences, notice: '' }))
      if (after !== refreshedSession) await refresh($)
    } catch (error) { await notice($, message(error)).catch(() => undefined) }
    invalidatePreferences()
    return result
  })

  on('command.run', { command: 'ollama' }, async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    try {
      const [command, ...rest] = e.args.trim().split(/\s+/)
      if (!command || (command === 'model' && !rest.length)) {
        await openSettings($, command === 'model')
        return {}
      }
      let preferences: Preferences
      if (command === 'model') preferences = await persist($, { model: rest.join(' ') })
      else if (command === 'off' || command === 'never') preferences = await persist($, { enabled: false })
      else if (command === 'full' || command === 'subagent') {
        if (rest.length) throw new Error('Choose a model with /ollama model MODEL. Use /ollama full or /ollama subagent to switch modes.')
        preferences = await persist($, { mode: command, enabled: true })
      } else return { text: 'Use /ollama model [MODEL], /ollama full, /ollama subagent, or /ollama off.', isTextDisplayOnly: true }
      if (await $.env.get('CLAUDE_CODE_ENTRYPOINT') === 'claude-desktop') return {}
      if (command === 'model') return { text: `Ollama model · ${preferences.model}`, isTextDisplayOnly: true }
      if (!preferences.enabled) return { text: 'Ollama off · Claude runs this chat and its subagents.', isTextDisplayOnly: true }
      return { text: `Ollama · ${modeLabels[preferences.mode]} · ${preferences.model}`, isTextDisplayOnly: true }
    } catch (error) { return { text: message(error), isTextDisplayOnly: true, exitCode: 1 } }
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if (!e.tools.includes('Agent') || await isLaunched($)) return composed
    const owner = await $.session.id()
    const preferences = await preferencesForRender($, owner).catch(() => undefined)
    if (!preferences?.enabled || composed.sections.some(section => section.id === 'ollama:routing')) return composed
    return { ...composed, sections: [...composed.sections, {
      id: 'ollama:routing', scope: 'session' as const,
      text: 'Use the native Agent tool for subagents. Omit its model argument to inherit Ollama routing.',
    }] }
  })
  on('prompt.submit', async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    const owner = await $.session.id()
    const userMessage = !e.isMeta && !e.command && (['composer', 'bridge', 'sdk'].includes(e.origin.kind) || e.origin.kind === 'plugin' && e.origin.asUser)
    if (owner !== refreshedSession) await refresh($).catch(() => undefined)
    else if (userMessage) await getPreferences($).catch(() => undefined)
    const view = userMessage ? await readView($).catch(() => undefined) : undefined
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
        if (!state.settingsOpen) return openSettings($)
        await updateView($, current => ({ ...current, settingsOpen: false, openMenu: null }))
      },
      setOpenMenu: async openMenu => {
        if (await $.session.id() !== owner) return
        const openingModel = openMenu?.key === 'model' && (await readView($)).openMenu?.key !== 'model'
        await updateView($, current => ({ ...current, openMenu }))
        if (openingModel) void refresh($, 'picker').catch(() => undefined)
        if (openMenu?.key === 'advanced' && (state.connected || !state.preferences.enabled)) await refreshConfiguredWindow($, { owner, inspect: true }).catch(() => undefined)
      },
      setEndpoint: value => endpoint($, value),
      setContext: value => contextLimit($, value, owner, state.endpoint, state.preferences.model),
      refresh: () => refresh($, 'refresh'),
    })
  })
}
