import type { EngineInterface, Register } from 'claude-code'
import { route } from './settings'
import type { OllamaModel, Preferences, ViewState } from '../types'
import { getConnection, OllamaConnectionError, saveConnection, showModel } from './ollama'
import { cachedModels, loadModels } from './discovery'
import { atEndpoint, CHOOSE_MODE, endChat, getChat, notice, prepareBranch, readView, saveChat, updateView } from './runtime'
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
  const { model } = route(preferences)
  if (modelWindow?.model !== model || modelWindow.endpoint !== endpoint) return models
  const selected = current.models.find(row => row.name === model)
  return selected ? [selected, ...models.filter(row => row.name !== selected.name)] : models
}

async function refresh($: EngineInterface, reason: 'session' | 'fork' | 'resume' | 'picker' | 'endpoint' = 'session') {
  const owner = await $.session.id()
  // session.start can dispatch classic.SessionStart inside next().
  if (reason === 'session' && owner === refreshedSession) return
  const starting = reason !== 'picker' && reason !== 'endpoint'
  const version = ++refreshVersion
  if (starting) refreshedSession = owner
  try {
    if (starting) await getChat($, reason === 'session' ? undefined : reason)
    const connection = await getConnection($)
    if (version !== refreshVersion || await $.session.id() !== owner) return
    await updateView($, current => {
      const state = atEndpoint(current, connection.base)
      if (starting) return { ...state, models: [], notice: '', connectionIssue: undefined, modelWindow: undefined }
      const cached = cachedModels(connection.base)
      return cached.length ? { ...state, models: pickerRows(state, cached) } : state
    })
    if (!starting) {
      const { models, connectionIssue } = await loadModels($, connection)
      if (version !== refreshVersion || await $.session.id() !== owner) return
      await updateView($, state => state.endpoint !== connection.base ? state :
        { ...state, models: pickerRows(state, models), connectionIssue, notice: reason === 'endpoint' ? '' : state.notice })
    }
    if (reason !== 'picker' && version === refreshVersion) {
      await refreshConfiguredWindow($, { owner, connection, inspect: reason === 'endpoint',
        preferences: (await getChat($, 'cached')).preferences })
    }
  } catch (error) {
    if (version !== refreshVersion || await $.session.id() !== owner) return
    await updateView($, current => ({ ...current, connectionIssue: message(error) }))
  }
}

async function openSettings($: EngineInterface, view: 'desktop' | 'settings' | 'model') {
  await updateView($, current => ({ ...current, settingsOpen: true, openMenu: view === 'model' ? { key: 'model' } : null }))
  if (view !== 'settings') void refresh($, 'picker').catch(() => undefined)
  // Subagents waits until settings open to look up the selected model's effort options.
  const { owner, preferences, modelWindow, endpoint, route: { mode, model } } = await getChat($, 'cached')
  if (mode === 'subagent' &&
      (modelWindow?.model !== model || modelWindow.endpoint !== endpoint)) {
    void refreshConfiguredWindow($, { owner, preferences, inspect: true }).catch(() => undefined)
  }
}

async function persist($: EngineInterface, patch: Partial<Preferences>, owner?: string) {
  const chat = await getChat($, 'cached')
  const id = chat.owner
  if (owner !== undefined && owner !== id) return chat
  if (!('enabled' in patch) && chat.route.mode === 'choose') throw new Error(CHOOSE_MODE)
  const selection = patch.model ? ++selectionVersion : undefined
  const connection = patch.model ? await getConnection($) : undefined
  const prepared = connection && patch.model ? await lookupWindow($, connection, patch.model) : undefined
  if (id !== await $.session.id() || selection && selection !== selectionVersion) return getChat($, 'cached')
  if (prepared?.info instanceof Error) throw prepared.info
  const saved = await saveChat($, id, patch, chat.preferences)
  if (('enabled' in patch || patch.model) && id === await $.session.id()) {
    const inspect = saved.route.mode === 'subagent' && !prepared && chat.settingsOpen
    void refreshConfiguredWindow($, { owner: id, preferences: saved.preferences, connection, prepared, inspect }).catch(() => undefined)
  }
  return saved
}

async function change($: EngineInterface, patch: Partial<Preferences>, owner: string) {
  try { await persist($, patch, owner) }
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
    const result = await next(e)
    await refresh($, e.source === 'fork' || e.source === 'resume' ? e.source : 'session')
    return result
  })

  on('session.end', async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    selectionVersion++
    if (refreshedSession === e.sessionId) {
      refreshedSession = ''
      refreshVersion++
    }
    if (e.reason === 'clear') await prepareBranch($, e.sessionId, true).catch(() => undefined)
    endChat(e.sessionId)
    forgetChat(e.sessionId)
    await resetWindows($).catch(() => undefined)
    return next(e)
  })

  on('command.run', async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    if (!['clear', 'new', 'reset', 'branch', 'resume'].includes(e.command)) return next(e)
    const finish = e.command === 'resume' ? undefined : await prepareBranch($, await $.session.id())
    try {
      const result = await next(e)
      await refresh($)
      return result
    } finally { finish?.() }
  })

  on('command.run', { command: 'ollama' }, async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    try {
      const [command, ...rest] = e.args.trim().split(/\s+/)
      if (!command || (command === 'model' && !rest.length)) {
        await openSettings($, await desktopSession($) ? 'desktop' : command === 'model' ? 'model' : 'settings')
        return {}
      }
      let saved
      if (command === 'model') saved = await persist($, { model: rest.join(' ') })
      else if (!rest.length && command === 'off') saved = await persist($, { enabled: false })
      else if (!rest.length && (command === 'full' || command === 'subagent')) {
        saved = await persist($, { mode: command, enabled: true })
      } else throw new Error('Use /ollama model [MODEL], /ollama full, /ollama subagent, or /ollama off.')
      if (await $.env.get('CLAUDE_CODE_ENTRYPOINT') === 'claude-desktop') return {}
      const { mode, model } = saved.route
      if (command === 'model') return { text: `Ollama model · ${model}`, isTextDisplayOnly: true }
      if (mode === 'choose') throw new Error(CHOOSE_MODE)
      if (mode === 'off') return { text: 'Ollama off · Claude runs this chat and its subagents.', isTextDisplayOnly: true }
      return { text: `Ollama · ${modeLabels[mode]} · ${model}`, isTextDisplayOnly: true }
    } catch (error) { return { text: message(error), isTextDisplayOnly: true, exitCode: 1 } }
  })

  on('prompt.submit', async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    if (e.isMeta || e.command || !(['composer', 'bridge', 'sdk'].includes(e.origin.kind) || e.origin.kind === 'plugin' && e.origin.asUser)) return next(e)
    const chat = await getChat($)
    const { mode, main } = chat.route
    if (mode === 'choose') return { drop: CHOOSE_MODE }
    // Validate new uploads before the host merges them with earlier images.
    if (main && e.attachments?.some(item => item.type === 'image')) {
      const model = await getConnection($).then(connection => showModel($, connection, main)).catch(() => undefined)
      if (model?.vision === false) return { drop: 'Choose a model with vision support to send an image.' }
    }
    const result = await next(e)
    if (result.drop === undefined && chat.openMenu?.key === 'compact-mode') {
      await updateView($, current => current.owner === chat.owner && current.openMenu?.key === 'compact-mode'
        ? { ...current, openMenu: null } : current).catch(() => undefined)
    }
    return result
  })
  on('session.append', { door: 'response' }, recordResponse)

  on('agent.spawn', async ($, e, next) => await isLaunched($) ? next(e) : executionSpawn($, e, next))
  on('turn.step', async function* ($, e, next) {
    if (await isLaunched($)) return yield* next(e)
    return yield* executionStep($, e, next)
  })
  on('turn.complete', async ($, e, next) => await isLaunched($) ? next(e) : executionComplete($, e, next))
  on('session.compact', async ($, e, next) => await isLaunched($) ? next(e) : executionCompact($, e, next))
  on('http.fetch', async ($, e, next) => await isLaunched($) ? next(e) : executionFetch($, e, next))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (await isLaunched($)) return next(e)
    if (e.props.hasSurvey) return next(e)
    const state = await getChat($, 'cached')
    const owner = state.owner
    return renderUI($, e, state, {
      setMode: value => change($, value === 'never' ? { enabled: false } : { enabled: true, mode: value }, owner),
      setModel: model => change($, { model }, owner),
      setEffort: value => change($, { [state.preferences.mode === 'full' ? 'fullEffort' : 'subagentEffort']: value }, owner),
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
      setContext: value => contextLimit($, value, owner, state.endpoint, state.route.model),
    })
  })
}
