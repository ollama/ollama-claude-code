import type { EngineInterface, Hook, HttpResponse } from 'claude-code'
import type { OllamaModel, Thinking, WorkerRoute } from '../types'
import { atEndpoint, CHOOSE_MODE, getPreferences, readView, updateView } from './runtime'
import { getConnection, prepareRequest, OllamaConnectionError, OllamaRequestError } from './ollama'
import type { Connection } from './ollama'
import { matchingReply, toOllamaBody, toolResultsMatch, withoutUnsignedThinking } from './route'
import { captureWindow, releaseWindow } from './window'
import { isOllamaModel } from './models'
import { redactResponseBody } from './diagnostics'

type Fetch = Parameters<Hook<'http.fetch'>>
type Body = Parameters<typeof toOllamaBody>[0]
type HistoryEntry = {
  request: Body
  native?: boolean
  turnId?: string
  rows?: Parameters<typeof matchingReply>[0]
  replyUuid?: string
}
type Run = {
  sessionId: string
  connection?: Connection
  model: string
  effort?: Thinking
  stepModel: string
  resolvedModel?: string
  failure?: string
  noticeRevision?: number
  previousNotice?: string
  previousConnectionIssue?: string
  worker?: boolean
  previousWorker?: WorkerRoute
  request?: 'pending' | 'accepted'
  requestId?: string
  routing?: 'confirmed' | 'missed'
  previousWarningTurn?: string
  retired?: boolean
  workflow?: boolean
  forked?: boolean
  turnId?: string
  // Keep the result of this run's live lookup, including a failed lookup.
  modelInfo?: OllamaModel | Error
}
const turns = new Map<string, Run>()
const agents = new Map<string, Run>()
const inFlight = new Map<string, Run>()
const compactions = new Map<string, Run>()
const history = new Map<string, HistoryEntry>()
const noticeRevisions = new Map<string, number>()
let noticeSequence = 0
const MAIN = 'main'
const OUTSIDE_STEP = 'Claude Code requested an Ollama model outside an active inference step.'
const CHOOSE_NATIVE = 'Choose a Claude model with /model for native requests.'
const INVALID_CONNECTION = 'Could not read the Ollama connection settings. Check the address in Settings → Advanced.'
const PARTIAL_REQUEST = 'Claude Code sent only part of this conversation.'

// The host keeps the bar's state in memory across /reload-plugins. Keep only
// the confirmed route here, never the prompt, tool output or credentials.
async function updateWorker($: EngineInterface, agentId: string, turnId: string, run?: Run) {
  await updateView($, state => {
    const workers = state.workers ?? []
    if (run) {
      if (!run.connection || run.retired || run.failure || run.turnId !== turnId || state.owner !== run.sessionId) return state
      const worker = { agentId, turnId, model: run.model, endpoint: run.connection.base }
      return { ...state, workers: [...workers.filter(w => w.agentId !== agentId), worker] }
    }
    const remaining = workers.filter(w => w.agentId !== agentId || w.turnId !== turnId)
    return remaining.length === workers.length ? state : { ...state, workers: remaining }
  }).catch(() => undefined)
}

function label(model: string): string {
  return model.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200)
}

async function fail($: EngineInterface, run: Run, phase: string, reason: string, response?: HttpResponse) {
  const status = response?.status
  const firstFailure = !run.failure
  const detail = status === 429 ? 'Rate limit reached. Try again later or choose another model.'
    : status === 401 || status === 403 ? 'Ollama authorization failed. Check sign-in.'
    : status === 404 && phase === 'preparation' ? 'Ollama could not find this model. Check the model in Settings.'
    : status === 413 ? 'The request is too large. Shorten the conversation and try again.'
    : status !== undefined && status >= 500 ? 'Ollama is unavailable. Try again later.'
    : phase === 'history' && !run.worker && reason === PARTIAL_REQUEST ? `${reason} Retry this message. If it happens again, start a new conversation.`
    : phase === 'history' ? `${reason} ${run.workflow ? 'Rerun the workflow.' : run.worker ? 'Rerun this subagent.' : 'Start a new conversation.'}`
    : reason
  run.failure = phase === 'connection' ? detail
    : phase === 'history' ? `Ollama history failed: ${detail}`
    : `Ollama ${phase} failed${status ? ` (HTTP ${status})` : ''}: ${detail} Choose a model with /ollama model, then start a new turn.`
  const model = label(run.model)
  try {
    const requestId = response ? header(response.headers, 'x-request-id') || null : run.requestId ?? null
    const responseBody = redactResponseBody(response, run.connection?.key)
    $.ui.log(`Ollama failure: ${JSON.stringify({ requestId, responseBody })}`, { to: 'debug' })
  } catch { /* Diagnostics cannot change delivery. */ }
  // The transcript belongs to the chat that launched the run, even if the
  // user has since changed models or a newer turn owns the status bar.
  if (firstFailure) {
    try {
      if (run.sessionId === await $.session.id()) {
        const role = run.worker ? 'subagent' : 'request'
        $.ui.log(`Ollama ${role} failed (${model}${status ? `, HTTP ${status}` : ''}). ${detail}`, { to: 'transcript' })
      }
    } catch { /* Keep the original failure when the host cannot display a notice. */ }
  }
  // A worker's history error belongs with that worker in the transcript.
  if (firstFailure && run.noticeRevision !== undefined && !(run.worker && phase === 'history')) {
    const owner = run.sessionId
    const effort = run.worker ? 'subagentEffort' : 'fullEffort'
    try {
      const preferences = await getPreferences($)
      if (owner === await $.session.id() && noticeRevisions.get(owner) === run.noticeRevision &&
          preferences.enabled && (run.worker || preferences.mode === 'full') && preferences.model === run.model && preferences[effort] === run.effort) {
        await updateView($, current => {
          if (current.owner !== owner || noticeRevisions.get(owner) !== run.noticeRevision ||
              current.notice !== run.previousNotice || !current.preferences.enabled || (!run.worker && current.preferences.mode !== 'full') ||
              current.preferences.model !== run.model || current.preferences[effort] !== run.effort) return current
          if (phase === 'connection') {
            if (!run.connection) return { ...current, notice: detail }
            if (current.endpoint && current.endpoint !== run.connection.base) return current
            return { ...current, connectionIssue: detail, notice: '' }
          }
          const hint = phase === 'history' ? '' : ' Choose a model with /ollama model.'
          return { ...current, notice: `Ollama ${model} · ${phase}${status ? ` · HTTP ${status}` : ''}: ${detail}${hint}` }
        })
      }
    } catch { /* A notice must not replace or hide the original request failure. */ }
  }
  return { deny: run.failure }
}

function historyKey(sessionId: string, loop: string): string {
  return JSON.stringify([sessionId, loop])
}

// Request data lives only in memory. /clear and /resume can keep this process
// running, so release the old chat here. Active workers finish independently.
export function forgetChat(sessionId: string): void {
  history.delete(historyKey(sessionId, MAIN))
  noticeRevisions.delete(sessionId)
  // A session can end before turn.complete. Keep an in-flight step's guard
  // until its finally block, but release its transcript immediately.
  for (const [turnId, run] of turns) {
    if (run.sessionId !== sessionId) continue
    run.retired = true
    turns.delete(turnId)
  }
}

function templateOnly({ system, tools }: Body): HistoryEntry {
  return { request: { system, tools } }
}

function remember(run: Run, loop: string, body: Body): void {
  if (run.retired) return
  const key = historyKey(run.sessionId, loop)
  history.set(key, run.model ? { request: body, turnId: run.turnId, rows: [] } : { ...templateOnly(body), native: true })
}

async function continuesRememberedReply($: EngineInterface, entry: HistoryEntry): Promise<boolean> {
  if (!entry.replyUuid) return false
  const following = await $.session.messages({ after: entry.replyUuid }).catch(() => undefined)
  // A rewind or compaction can remove the row. A later native reply can pass it.
  // The host caps a ranged read at 4096 rows, so a full page cannot prove it is current.
  return Array.isArray(following) && following.length < 4096 && following.every(row => row.role === 'user')
}

async function snapshot($: EngineInterface, stepModel: string, worker: boolean, agentId?: string): Promise<Run> {
  const sessionId = await $.session.id()
  const preferences = await getPreferences($).catch(() => undefined)
  const view = await readView($).catch(() => undefined)
  if (view?.needsMode) return { sessionId, stepModel, worker, model: '', failure: CHOOSE_MODE }
  // A /clear during the store read must not pair one chat's settings with
  // another chat's history. Keep a failed run so http.fetch can deny the
  // request explicitly even when the host continues after a hook error.
  if (!preferences || sessionId !== await $.session.id()) {
    return { sessionId, stepModel, worker, model: '',
      failure: 'Could not confirm the Ollama settings for this chat. Check the settings and retry.' }
  }
  const enabled = preferences.enabled && (worker || preferences.mode === 'full')
  const model = enabled ? preferences.model : ''
  const effort = worker ? preferences.subagentEffort : preferences.fullEffort
  if (!noticeRevisions.has(sessionId)) noticeRevisions.set(sessionId, ++noticeSequence)
  const run: Run = {
    sessionId, stepModel, model, effort, worker,
    previousWorker: agentId && view?.owner === sessionId ? view.workers?.find(w => w.agentId === agentId) : undefined,
    previousNotice: view?.notice, previousConnectionIssue: view?.connectionIssue,
    previousWarningTurn: view?.routingWarning?.turnId, noticeRevision: noticeRevisions.get(sessionId),
  }
  if (model) {
    try {
      const connection = await getConnection($)
      if (sessionId !== await $.session.id()) throw new Error('Chat changed while capturing the connection.')
      run.connection = connection
      if (view?.endpoint && view.endpoint !== connection.base) {
        await updateView($, state => state.owner === sessionId && state.endpoint === view.endpoint
          ? atEndpoint(state, connection.base) : state)
      }
      run.modelInfo = await captureWindow($, run, connection, model).catch(() => undefined)
    }
    catch { await fail($, run, 'connection', INVALID_CONNECTION) }
  }
  return run
}

export async function executionSpawn($: Parameters<Hook<'agent.spawn'>>[0], e: Parameters<Hook<'agent.spawn'>>[1], next: Parameters<Hook<'agent.spawn'>>[2]) {
  // An active worker keeps its snapshot. A completed worker's next invocation
  // captures settings again, even when the host reuses its agent id.
  if (e.resume && agents.has(e.resume.agentId)) return next(e)
  const run = await snapshot($, e.model ?? e.parentModel, true, e.resume?.agentId)
  let started: Awaited<ReturnType<typeof next>>
  try { started = await next(e) }
  catch (error) {
    await releaseWindow($, run).catch(() => undefined)
    throw error
  }
  if (started.agentId && !agents.has(started.agentId)) {
    run.workflow = Boolean(e.workflow)
    run.resolvedModel = started.model
    agents.set(started.agentId, run)
  }
  else await releaseWindow($, run).catch(() => undefined)
  return started
}

async function adoptWorker($: EngineInterface, agentId: string, stepModel: string): Promise<Run> {
  const run = await snapshot($, stepModel, true, agentId)
  run.forked = true
  const existing = agents.get(agentId)
  if (existing) {
    await releaseWindow($, run).catch(() => undefined)
    return existing
  }
  agents.set(agentId, run)
  return run
}

export const recordResponse: Hook<'session.append'> = async ($, e, next) => {
  if (e.message.role !== 'assistant' || (!e.agentId && !turns.size)) return next(e)
  const worker = e.agentId ? agents.get(e.agentId) : undefined
  const owner = e.agentId ? worker?.sessionId : await $.session.id().catch(() => undefined)
  const entry = owner && history.get(historyKey(owner, e.agentId ?? MAIN))
  if (!entry || !entry.rows || !entry.turnId) return next(e)
  const run = worker ?? turns.get(entry.turnId)
  if (run?.request !== 'accepted' || run.turnId !== entry.turnId) return next(e)

  // Reserve the row before awaiting the host so parallel appends stay ordered.
  const rows = entry.rows
  const index = rows.length
  rows.push(undefined)
  const result = await next(e)
  if (entry.rows === rows && result.message?.role === 'assistant') {
    rows[index] = result.message.content
    if (index === rows.length - 1) entry.replyUuid = result.uuid
  }
  return result
}

export async function* executionStep($: Parameters<Hook<'turn.step'>>[0], e: Parameters<Hook<'turn.step'>>[1], next: Parameters<Hook<'turn.step'>>[2]) {
  const loop = e.agentId ?? MAIN
  let run = e.agentId ? agents.get(e.agentId) : turns.get(e.turnId)
  if (!run) {
    if (e.agentId) run = await adoptWorker($, e.agentId, e.model)
    else {
      const owner = await $.session.id()
      noticeRevisions.set(owner, ++noticeSequence)
      run = await snapshot($, e.model, false)
      turns.set(e.turnId, run)
    }
  } else if (e.agentId && run.failure && run.turnId && run.turnId !== e.turnId) {
    // A resumed worker gets fresh settings after a failed turn.
    const stale = run
    run = Object.assign(await snapshot($, e.model, true), { workflow: stale.workflow, forked: stale.forked, resolvedModel: stale.resolvedModel })
    agents.set(e.agentId, run)
    await releaseWindow($, stale).catch(() => undefined)
  }
  if (run.turnId !== e.turnId) run.routing = undefined
  if (run.previousWorker?.turnId !== e.turnId) run.previousWorker = undefined
  run.turnId = e.turnId
  // A fallback can change the host's model between steps of the same turn.
  run.stepModel = e.model
  if (e.model === 'default' && !run.worker) run.resolvedModel = await $.session.model().catch(() => undefined)
  run.request = undefined
  run.requestId = undefined
  inFlight.set(loop, run)
  try {
    // The host owns the stream. Replaying it could repeat a tool call.
    const result = yield* next(e)
    // The host can answer without exposing its model request to this mod.
    // Only a request accepted for this turn counts, even across tool steps.
    if (result.stopReason && !next.signal?.aborted) run.routing ??= 'missed'
    return result
  } catch (error) {
    if (run.request === 'accepted' && !run.failure && !next.signal?.aborted) await fail($, run, 'stream', 'The response was interrupted before it finished.')
    throw error
  } finally {
    if (inFlight.get(loop) === run) inFlight.delete(loop)
    if (e.agentId && (run.failure || next.signal?.aborted)) await updateWorker($, e.agentId, e.turnId)
  }
}

export async function executionCompact($: Parameters<Hook<'session.compact'>>[0], e: Parameters<Hook<'session.compact'>>[1], next: Parameters<Hook<'session.compact'>>[2]) {
  const loop = e.agentId ?? MAIN
  if (compactions.has(loop)) return next(e)
  const owner = e.agentId ? agents.get(e.agentId) : inFlight.get(loop)
  if (e.agentId && !owner) return next(e)
  const run: Run = owner ? { ...owner, request: undefined } : await snapshot($, await $.session.model(), false)
  compactions.set(loop, run)
  const key = historyKey(run.sessionId, loop)
  const previous = history.get(key)
  try {
    const result = await next(e)
    // Compaction can keep the last reply's UUID while replacing its entire prefix.
    if (e.trigger !== 'precompute' && result.messages && previous && history.get(key) === previous) {
      history.set(key, templateOnly(previous.request))
    }
    return result
  } finally {
    if (compactions.get(loop) === run) compactions.delete(loop)
    if (!owner) await releaseWindow($, run).catch(() => undefined)
  }
}

async function updateRoutingWarning($: EngineInterface, run: Run, current: () => boolean) {
  const { turnId, model, routing, previousWarningTurn } = run
  if (!model || !turnId || run.failure || !routing || (routing === 'confirmed' && !previousWarningTurn)) return
  await updateView($, state => {
    const { preferences } = state
    if (!current() || state.owner !== run.sessionId || noticeRevisions.get(run.sessionId) !== run.noticeRevision ||
        (state.endpoint && state.endpoint !== run.connection?.base) ||
        !preferences.enabled || preferences.model !== model || (!run.worker && preferences.mode !== 'full')) return state
    // A successful turn can clear only the warning it saw when it started.
    if (routing === 'confirmed' && state.routingWarning?.turnId !== previousWarningTurn) return state
    const routingWarning = routing === 'missed' ? { turnId, model, worker: Boolean(run.worker) } : undefined
    return { ...state, routingWarning }
  }).catch(() => undefined)
}

export async function executionComplete($: Parameters<Hook<'turn.complete'>>[0], e: Parameters<Hook<'turn.complete'>>[1], next: Parameters<Hook<'turn.complete'>>[2]) {
  const agent = e.agentId
  const run = agent ? agents.get(agent) : turns.get(e.turnId)
  // The host can reuse an agent ID before delivering a previous completion.
  // Check again after callbacks that may have started the replacement turn.
  if (!run) {
    // A worker can finish after a reload without taking another step.
    if (agent) await updateWorker($, agent, e.turnId)
    return next(e)
  }
  // An agent can be cancelled before its first step supplies a turn ID.
  run.turnId ??= e.turnId
  if (run.turnId !== e.turnId) return next(e)
  const current = () => run.turnId === e.turnId && (agent ? agents.get(agent) : turns.get(e.turnId)) === run
  let completed = false
  try {
    if (run.model && !run.failure && !e.isAborted) {
      if (e.reason === 'error') await fail($, run, 'response', 'Claude Code reported an API error before the answer finished.')
      if (e.reason === 'refusal') await fail($, run, 'refusal', 'The model declined the request.')
    }
    const result = await next(e)
    completed = true
    if (e.reason === 'answer' && !e.isAborted && current()) await updateRoutingWarning($, run, current)
    return result
  } finally {
    if (agent && current()) {
      // A late HTTP response must not restore this worker's discarded history.
      run.retired = true
      agents.delete(agent)
      if (inFlight.get(agent) === run) inFlight.delete(agent)
      history.delete(historyKey(run.sessionId, agent))
      await updateWorker($, agent, e.turnId)
      await releaseWindow($, run).catch(() => undefined)
    } else if (!agent && current()) {
      run.retired = true
      const entry = history.get(historyKey(run.sessionId, MAIN))
      if (entry?.turnId === e.turnId) {
        entry.rows = undefined
        entry.turnId = undefined
        if (!completed || e.reason !== 'answer' || e.isAborted || run.request !== 'accepted' || run.failure) {
          history.set(historyKey(run.sessionId, MAIN), templateOnly(entry.request))
        } else if (!entry.replyUuid) {
          const rows = await $.session.messages({ last: 1 }).catch(() => undefined)
          const reply = Array.isArray(rows) ? rows.at(-1) : undefined
          if (reply?.role === 'assistant') entry.replyUuid = reply.uuid
        }
      }
      if (current()) turns.delete(e.turnId)
      if (inFlight.get(MAIN) === run) inFlight.delete(MAIN)
      await releaseWindow($, run).catch(() => undefined)
    }
  }
}

function header(headers: Record<string, string> | undefined, name: string): string {
  return Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1] ?? ''
}

function forkedLoop(): string {
  const loops = [...inFlight].filter(([loop, run]) => loop !== MAIN && run.forked).map(([loop]) => loop)
  return loops.length === 1 ? loops[0]! : ''
}

function matchesStepModel(model: string | undefined, step: string): boolean {
  if (!model) return false
  // The engine can resolve its default and strip the context suffix on the wire.
  return step === 'default' || model.replace(/\[1m\]$/i, '') === step.replace(/\[1m\]$/i, '')
}

function workerRouteChanged(run: Run): boolean {
  const previous = run.previousWorker
  return !!previous && (previous.model !== run.model || previous.endpoint !== run.connection?.base)
}

// A thrown hook can let the host continue with the original request.
// Check the fields used to classify requests before touching either route.
function messageBody(raw: string): Body | undefined {
  let body: Body
  try { body = JSON.parse(raw) } catch { return }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return
  const { model, thread, tools, system, messages } = body
  if (model !== undefined && typeof model !== 'string') return
  if (thread !== undefined && (!thread || typeof thread !== 'object' || Array.isArray(thread))) return
  if (messages !== undefined && (!Array.isArray(messages) || messages.some(row => !row ||
    (typeof row.content !== 'string' && (!Array.isArray(row.content) || row.content.some(block => !block)))))) return
  if (tools !== undefined && (!Array.isArray(tools) || tools.some(tool =>
    !tool || typeof tool !== 'object' || (tool.type !== undefined && typeof tool.type !== 'string')))) return
  if (system !== undefined && typeof system !== 'string' && (!Array.isArray(system) || system.some(block =>
    !block || typeof block !== 'object' || (block.text !== undefined && typeof block.text !== 'string')))) return
  return body
}

async function nativeRequest(e: Fetch[1], next: Fetch[2], body: Body, rewrite = false): ReturnType<Fetch[2]> {
  if (body.model === 'default') return { deny: CHOOSE_NATIVE }
  const cleaned = withoutUnsignedThinking(body)
  return next(cleaned || rewrite ? { ...e, init: { ...e.init, body: cleaned ?? JSON.stringify(body) } } : e)
}

export async function executionFetch($: EngineInterface, e: Fetch[1], next: Fetch[2]) {
  if (next.origin.plugin !== 'engine' || !/\/v1\/messages(?:\?|$)/.test(e.url) || typeof e.init?.body !== 'string') return next(e)
  const headers = Object.fromEntries(Object.entries(e.init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
  const agent = headers['x-claude-code-agent-id']
  const loop = agent || (headers['x-claude-code-agent-type'] ? forkedLoop() : MAIN)
  // A custom provider can omit the compaction header. Match the active
  // lifecycle hook by loop, or the sole tagged summary when it has no id.
  const tagged = 'x-claude-code-compaction' in headers
  const summary = tagged && !agent && compactions.size === 1 ? compactions.values().next().value : compactions.get(loop)
  const compacting = tagged || !!summary
  const run = compacting ? summary : inFlight.get(loop)
  if (run?.retired || next.signal.aborted) return { deny: 'Request cancelled.' }
  const body = messageBody(e.init.body)
  if (!body) {
    if (run?.failure) return { deny: run.failure }
    return run?.model ? fail($, run, 'preparation', 'The request body is invalid.') : next(e)
  }

  // WebSearch includes empty lists that the native API rejects.
  const tools = body.tools ?? []
  let changed = false
  for (const tool of tools) {
    if (!tool.type?.startsWith('web_search')) continue
    for (const field of ['allowed_domains', 'blocked_domains'] as const) {
      if (tool[field]?.length === 0) {
        delete tool[field]
        changed = true
      }
    }
  }
  const beta = headers['anthropic-beta'] ?? ''
  const kind = headers['x-claude-1p-request-class']
  const side = beta.includes('auto-mode-classifier') || beta.includes('claude-code-side-query') ||
    headers['x-claude-code-request-class'] === 'auxiliary' || kind === 'followup-generation' || kind === 'summary-extraction' ||
    (!body.thread && tools.length > 0 && tools.every(tool => tool.input_schema === undefined))
  if (!tagged && side) return nativeRequest(e, next, body, changed)

  const ambiguous = !agent && (compacting ? compactions.size > 1 : !run && compactions.size > 0)
  if (ambiguous && [...compactions.values()].some(r => r.model || r.failure)) {
    return { deny: 'Cannot match this compaction to one conversation. Retry when the other compaction finishes.' }
  }
  if (!run) {
    if (agent) {
      const state = await readView($).catch(() => undefined)
      if (!state || state.workers?.some(w => w.agentId === agent)) {
        return { deny: 'Cannot verify the subagent’s Ollama settings after a reload. Rerun this subagent.' }
      }
    }
    if (!loop && [...inFlight.values()].some(r => r.forked && (r.model || r.failure))) {
      return { deny: 'Cannot match this request to one subagent. Rerun the affected subagents separately.' }
    }
    if (body.model && await isOllamaModel($, body.model).catch(() => true)) return { deny: OUTSIDE_STEP }
    return nativeRequest(e, next, body, changed)
  }

  // WebFetch can ask a different model a bare question inside a step.
  // The billing header is optional and says nothing about request ownership.
  if (!compacting && !tools.length && !body.thread) {
    const expected = run.stepModel === 'default' && body.model !== 'default' ? run.resolvedModel || run.stepModel : run.stepModel
    if (!matchesStepModel(body.model, expected)) return nativeRequest(e, next, body, changed)
  }
  if (run.failure) return { deny: run.failure }
  if (workerRouteChanged(run)) return { deny: 'Ollama settings changed during this run. Rerun this subagent.' }
  if (run.request) return { deny: 'This Ollama request has already started and cannot be replayed. Start a new turn.' }
  if (!compacting && !matchesStepModel(body.model, run.stepModel)) {
    return run.model ? fail($, run, 'routing', 'The conversation request did not match the active Claude Code step.') : next(e)
  }

  if (!run.model && body.model && !body.model.startsWith('claude-') && await isOllamaModel($, body.model).catch(() => true)) {
    return { deny: compacting ? 'Ollama routing is off. ' + CHOOSE_NATIVE : CHOOSE_NATIVE }
  }
  if (run.model && !compacting) run.request = 'pending'
  // After an Ollama reply or a reload, Claude may not know the previous ID.
  // Rebuild once and let Claude own the new thread from then on.
  const restart = !run.model && !run.worker && !compacting && body.thread?.type === 'continue' &&
    !history.get(historyKey(run.sessionId, loop))?.native
  let whole = body
  if (body.thread && body.thread.type !== 'create' && (run.model || restart)) {
    if (compacting || body.thread.type !== 'continue') return fail($, run, 'history', 'This conversation continuation is not supported.')
    const restored = await continuation($, run, loop, body, next.signal).catch(() => 'The conversation history could not be read.')
    if (next.signal.aborted || run.retired) return { deny: 'Request cancelled.' }
    if (typeof restored === 'string') return restart ? { deny: restored + ' Start a new conversation.' } : fail($, run, 'history', restored)
    whole = restored
    if (restart) whole.thread = { type: 'create' }
  }

  if (!run.model) {
    const response = await nativeRequest(e, next, whole, changed || whole !== body)
    if (!compacting && response.value?.ok && whole.thread?.type !== 'continue') remember(run, loop, whole)
    return response
  }
  if (!run.connection) return fail($, run, 'connection', INVALID_CONNECTION)
  whole.thread = undefined
  return sendToOllama($, run, run.connection, whole, next, compacting ? undefined : loop)
}

async function continuation($: EngineInterface, run: Run, loop: string, body: Body, signal: AbortSignal): Promise<Body | string> {
  const cached = history.get(historyKey(run.sessionId, loop))
  const added = body.messages ?? []
  const userUpdate = added.some(message => message.role === 'user') &&
    added.every(message => message.role === 'user' || message.role === 'system')
  // A reload drops the in-memory prefix. Claude can still send the full system
  // prompt and tools with a message delta. The transcript alone lacks both.
  const hasPrompt = typeof body.system === 'string' ? body.system.trim()
    : body.system?.some(block => block.text?.trim() && !block.text.startsWith('x-anthropic-billing-header:'))
  if (!cached) {
    if (!userUpdate || !hasPrompt || !Array.isArray(body.tools)) return PARTIAL_REQUEST
    if (run.worker) {
      // Only resume this worker's own tool exchange on its original route.
      const results = added.some(row => row.role === 'user' && Array.isArray(row.content) && row.content.some(b => b.type === 'tool_result'))
      if (!run.previousWorker || loop === MAIN || !results) return PARTIAL_REQUEST
    }
  }
  const entry = cached ?? templateOnly(body)
  const before = entry.request
  // Continuations may replace the system prompt or tools independently.
  const complete = (messages: Body['messages']): Body => ({
    ...body, system: hasPrompt ? body.system : before.system, tools: body.tools ?? before.tools, thread: undefined, messages,
  })
  const sameTurn = entry.turnId !== undefined && entry.turnId === run.turnId
  const current = loop === MAIN && userUpdate && await continuesRememberedReply($, entry)
  // Main replies must still belong to this branch. Workers can keep running
  // after the chat changes, and workflows have no readable transcript.
  if (sameTurn && userUpdate && before.messages?.length && entry.rows?.length && (run.worker || current)) {
    const reply = matchingReply(entry.rows, added)
    if (reply && (run.worker || Array.isArray(reply.content) && reply.content.some(block => block.type === 'tool_use'))) {
      if (!run.worker && run.sessionId !== await $.session.id()) return 'The chat changed before its continuation could be sent.'
      return complete([...before.messages, reply, ...added])
    }
  }
  if (run.workflow) return 'The workflow agent’s previous reply could not be matched to this request.'

  if (signal.aborted || run.sessionId !== await $.session.id()) return 'The chat changed before its continuation could be sent.'

  // Read just the reply when the prefix is still valid. The API may expand
  // this range to a full tool exchange, or omit the reply if more rows arrived.
  const keepPrefix = userUpdate && before.messages?.length && (current || sameTurn && (run.worker || !entry.replyUuid))
  const source = { as: 'api' as const, ...(loop !== MAIN ? { agentId: loop } : {}) }
  const tail = keepPrefix
    ? await $.session.messages({ ...source, last: Math.min(4096, added.length + 1) }).catch(() => undefined)
    : undefined
  const transcript = Array.isArray(tail) && tail.some(row => row.role === 'assistant' && row.content !== undefined)
    ? tail : await $.session.messages(source)
  if (run.sessionId !== await $.session.id()) return 'The chat changed before its continuation could be sent.'
  const messages = Array.isArray(transcript) ? transcript : []
  // A capped read cannot establish that we have the start of the chat.
  if ((!keepPrefix && messages.length >= 4096) || (!cached && messages[0]?.role !== 'user')) return PARTIAL_REQUEST
  const lastAssistant = messages.findLastIndex(message => message.role === 'assistant')
  const reply = messages[lastAssistant]
  if (!reply) return run.worker && entry.rows?.length
    ? 'The subagent’s previous reply could not be matched to this request.' : 'The previous assistant response is unavailable.'
  if (userUpdate) {
    if (!toolResultsMatch(reply, added)) return 'The tool results do not match the previous assistant response.'
    const prefix = keepPrefix ? before.messages : messages.slice(0, lastAssistant)
    return complete([...(prefix ?? []), reply, ...added])
  }
  if (added.length && JSON.stringify(messages.slice(-added.length)) === JSON.stringify(added)) {
    return complete(messages)
  }
  return 'This continuation cannot be reconstructed safely.'
}

async function sendToOllama($: EngineInterface, run: Run, connection: Connection, whole: Body, next: Fetch[2], loop?: string) {
  run.requestId = undefined
  if (whole.tools?.some(tool => tool.allowed_domains?.length || tool.blocked_domains?.length)) {
    return fail($, run, 'request', 'Web search domain restrictions are not supported by this route.')
  }
  let request: Awaited<ReturnType<typeof prepareRequest>>
  // Each step of a tool loop is a new request: ask Ollama for the model's
  // capabilities once per run, not again before every step.
  try {
    if (run.modelInfo instanceof Error) throw run.modelInfo
    request = await prepareRequest($, whole, run.model, run.effort, connection, run.modelInfo)
  } catch (error) {
    if (next.signal.aborted) return { deny: 'Request cancelled.' }
    if (error instanceof OllamaConnectionError) return fail($, run, 'connection', error.message)
    return fail($, run, 'preparation', 'The model capabilities or request could not be prepared. Check the selected model.',
      error instanceof OllamaRequestError ? error.response : undefined)
  }
  run.modelInfo = request.capabilities
  if (next.signal.aborted || run.retired) return { deny: 'Request cancelled.' }
  let response: Awaited<ReturnType<typeof next>>
  try {
    response = await next({ url: request.url, init: request.init })
  }
  catch (error) {
    if (next.signal.aborted) throw error
    return fail($, run, 'connection', new OllamaConnectionError(connection.base).message)
  }
  // Once headers were accepted, the native engine owns the stream. Do not catch
  // subsequent read failures or replay any output/tool effects.
  if (response.value?.ok) {
    run.requestId = header(response.value.headers, 'x-request-id') || undefined
    if (loop && !run.retired && !run.failure && !next.signal.aborted) {
      run.request = 'accepted'
      remember(run, loop, whole)
      if (run.worker && run.turnId && run.routing !== 'confirmed') await updateWorker($, loop, run.turnId, run)
      run.routing = 'confirmed'
    }
    if (run.previousConnectionIssue && run.previousConnectionIssue === new OllamaConnectionError(connection.base).message) {
      const base = connection.base
      await updateView($, state => state.owner === run.sessionId && state.endpoint === base && state.connectionIssue === run.previousConnectionIssue
        ? { ...state, connectionIssue: undefined } : state).catch(() => undefined)
      run.previousConnectionIssue = undefined
    }
    // A success on this model retires the failure notice it found showing,
    // which otherwise stayed until a settings change.
    const shown = run.previousNotice
    if (shown?.startsWith(`Ollama ${label(run.model)} · `)) {
      run.previousNotice = ''
      await updateView($, state => state.owner === run.sessionId && state.notice === shown ? { ...state, notice: '' } : state).catch(() => undefined)
    }
    return response
  }
  if (next.signal.aborted) return response
  if (!response.value) {
    // Preserve a host denial and prevent a retry from bypassing it.
    await fail($, run, 'host', 'The host blocked this request.')
    run.failure = response.deny ?? 'The host stopped this request. Start a new turn.'
    return response
  }
  return fail($, run, 'response', 'Ollama rejected the request.', response.value)
}
