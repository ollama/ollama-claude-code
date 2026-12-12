import type { EngineInterface, Hook, HttpResponse } from 'claude-code'
import type { Thinking } from '../types'
import { getPreferences, readView, updateView } from './runtime'
import { getConnection, prepareRequest, OllamaConnectionError, OllamaRequestError } from './ollama'
import { invalidateStaleConnection } from './discovery'
import type { Connection } from './ollama'
import { matchingReply, toOllamaBody, toolResultsMatch, wholeRequest, withoutUnsignedThinking } from './route'
import { captureWindow, releaseWindow } from './window'
import { isOllamaModel } from './models'
import { forgetTemplate, loadTemplate, saveTemplate } from './templates'
import { activityTime, recordOllamaUsage, startAgentActivity, startMainActivity, updateAgentActivity, updateMainActivity } from './activity'
import { redactResponseBody } from './diagnostics'

export { moveLegacyTemplates } from './templates'

type Body = Parameters<typeof toOllamaBody>[0]
type HistoryEntry = {
  request: Body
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
  failed: boolean
  failure?: string
  noticeRevision?: number
  previousNotice?: string
  previousConnectionIssue?: string
  worker?: boolean
  accepted: boolean
  requestId?: string
  retired?: boolean
  workflow?: boolean
  output?: number
  measuredOutput?: number
  duration?: number
  actualModel?: string
  activityFailed?: boolean
  activityEffort?: Thinking
  forked?: boolean
  turnId?: string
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

function label(model: string): string {
  return model.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200)
}

async function fail($: EngineInterface, run: Run, phase: string, reason: string, response?: HttpResponse) {
  const status = response?.status
  const firstFailure = !run.failed
  run.failed = true
  const detail = status === 429 ? 'Rate limit reached. Try again later or choose another model.'
    : status === 401 || status === 403 ? 'Ollama authorization failed. Check sign-in.'
    : status === 404 && phase === 'preparation' ? 'Ollama could not find this model. Check the model in Settings.'
    : status === 413 ? 'The request is too large. Shorten the conversation and try again.'
    : status !== undefined && status >= 500 ? 'Ollama is unavailable. Try again later.'
    : phase === 'history' ? `${reason} ${run.workflow ? 'Rerun the workflow.' : run.worker ? 'Rerun this subagent.' : 'Start a new conversation.'}`
    : reason
  run.failure = phase === 'connection' ? detail
    : phase === 'history' ? `Ollama history failed: ${detail}`
    : `Ollama ${phase} failed${status ? ` (HTTP ${status})` : ''}: ${detail} Change model with /model or Ollama settings, then start a new turn.`
  const model = label(run.model)
  if (phase === 'connection' && run.connection) invalidateStaleConnection(run.connection.base, false)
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
            return { ...current, connected: false, connectionIssue: detail, notice: '' }
          }
          const hint = phase === 'history' ? '' : ' Change model with /model or Ollama settings.'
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

// A chat's last request stays in memory for its continuations, the whole
// conversation for a routed chat. Once its session ends (a terminal /clear
// or /resume keeps the process), a later resume rebuilds from the saved
// template instead. Subagents still running keep theirs until they complete.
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

function remember($: EngineInterface, run: Run, loop: string, body: Body): void {
  if (run.retired) return
  const key = historyKey(run.sessionId, loop)
  history.set(key, run.model ? { request: body, turnId: run.turnId, rows: [] } : templateOnly(body))
  // Cache only the exact system/tool template, never messages or HTTP headers.
  // Do not hold an accepted native stream open for optional disk persistence.
  void saveTemplate($, key, body).catch(() => undefined)
}

async function continuesRememberedReply($: EngineInterface, entry?: HistoryEntry): Promise<boolean> {
  if (!entry?.replyUuid) return false
  const following = await $.session.messages({ after: entry.replyUuid }).catch(() => undefined)
  // A rewind or compaction can remove the row. A later native reply can pass it.
  // The host caps a ranged read at 4096 rows, so a full page cannot prove it is current.
  return Array.isArray(following) && following.length < 4096 && following.every(row => row.role === 'user')
}

async function forwardNative($: EngineInterface, run: Run, loop: string, e: Parameters<Hook<'http.fetch'>>[1], next: Parameters<Hook<'http.fetch'>>[2], body: Body) {
  // The native engine resolves aliases when starting a step; raw HTTP cannot.
  // body is this request parsed once already; a cleaned copy keeps its model.
  if (body.model === 'default') return { deny: CHOOSE_NATIVE }
  const result = await next(e)
  // Only a later Ollama continuation reads this, and it takes the messages from
  // the transcript. Keep the system prompt and tools, not the conversation.
  if (result.value?.ok && (body.thread === undefined || body.thread.type === 'create') && body.system !== undefined) {
    remember($, run, loop, body)
  }
  return result
}

async function snapshot($: EngineInterface, stepModel: string, worker: boolean): Promise<Run> {
  const sessionId = await $.session.id()
  const preferences = await getPreferences($)
  // A /clear during the store read must not pair one chat's settings with
  // another chat's history. Stop this step if the owner changed.
  if (sessionId !== await $.session.id()) throw new Error('Chat changed while capturing the run.')
  const enabled = preferences.enabled && (worker || preferences.mode === 'full')
  const model = enabled ? preferences.model : ''
  const effort = worker ? preferences.subagentEffort : preferences.fullEffort
  const view = await readView($).catch(() => undefined)
  if (!noticeRevisions.has(sessionId)) noticeRevisions.set(sessionId, ++noticeSequence)
  const run: Run = { sessionId, stepModel, model, effort, failed: false, accepted: false, worker, previousNotice: view?.notice,
    previousConnectionIssue: view?.connectionIssue, noticeRevision: noticeRevisions.get(sessionId) }
  if (model) {
    try {
      run.connection = { ...await getConnection($) }
      if (sessionId !== await $.session.id()) throw new Error('Chat changed while capturing the connection.')
      await captureWindow($, run, run.connection, model).catch(() => undefined)
    }
    catch { await fail($, run, 'connection', INVALID_CONNECTION) }
  }
  return run
}

export async function executionSpawn($: Parameters<Hook<'agent.spawn'>>[0], e: Parameters<Hook<'agent.spawn'>>[1], next: Parameters<Hook<'agent.spawn'>>[2]) {
  // An active worker keeps its snapshot. A completed worker's next invocation
  // captures settings again, even when the host reuses its agent id.
  if (e.resume && agents.has(e.resume.agentId)) return next(e)
  const run = await snapshot($, e.model ?? e.parentModel, true)
  let started: Awaited<ReturnType<typeof next>>
  try { started = await next(e) }
  catch (error) {
    if (run) await releaseWindow($, run).catch(() => undefined)
    throw error
  }
  if (started.agentId && run && !agents.has(started.agentId)) {
    run.workflow = Boolean(e.workflow)
    run.resolvedModel = started.model
    agents.set(started.agentId, run)
    await startAgentActivity($, run.sessionId, { id: started.agentId, model: run.model || '', confirmed: false, task: (e.description || e.prompt).replace(/\s+/g, ' ').trim().slice(0, 160), tokens: 0, running: true })
  }
  else if (run) await releaseWindow($, run).catch(() => undefined)
  return started
}

async function adoptWorker($: EngineInterface, agentId: string, stepModel: string): Promise<Run> {
  const run = await snapshot($, stepModel, true)
  run.forked = true
  const existing = agents.get(agentId)
  if (existing) {
    await releaseWindow($, run).catch(() => undefined)
    return existing
  }
  agents.set(agentId, run)
  const listed = await Promise.resolve().then(() => $.agent.list()).catch(() => [])
  const task = listed.find(agent => agent.id === agentId)?.description ?? ''
  await startAgentActivity($, run.sessionId, { id: agentId, model: run.model || '', confirmed: false, task: task.replace(/\s+/g, ' ').trim().slice(0, 160), tokens: 0, running: true })
  return run
}

export const recordResponse: Hook<'session.append'> = async ($, e, next) => {
  if (e.message.role !== 'assistant' || (!e.agentId && !turns.size)) return next(e)
  const worker = e.agentId ? agents.get(e.agentId) : undefined
  const owner = e.agentId ? worker?.sessionId : await $.session.id().catch(() => undefined)
  const entry = owner && history.get(historyKey(owner, e.agentId ?? MAIN))
  if (!entry || !entry.rows || !entry.turnId) return next(e)
  const run = worker ?? turns.get(entry.turnId)
  if (!run?.accepted || run.turnId !== entry.turnId) return next(e)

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

async function* observeFirstOutput(stream: ReturnType<Parameters<Hook<'turn.step'>>[2]>, start: () => void) {
  for await (const chunk of stream) {
    const output = (chunk.kind === 'text' || chunk.kind === 'thinking') ? chunk.text
      : chunk.kind === 'tool' ? chunk.name : chunk.kind === 'input' ? chunk.json : undefined
    if (output) {
      start()
      yield chunk
      return yield* stream
    }
    yield chunk
  }
  return await stream.result
}

export async function* executionStep($: Parameters<Hook<'turn.step'>>[0], e: Parameters<Hook<'turn.step'>>[1], next: Parameters<Hook<'turn.step'>>[2]) {
  const loop = e.agentId ?? MAIN
  let run = e.agentId ? agents.get(e.agentId) : turns.get(e.turnId)
  if (!run && !e.agentId) {
    const owner = await $.session.id()
    noticeRevisions.set(owner, ++noticeSequence)
    run = await snapshot($, e.model, false)
    if (run) turns.set(e.turnId, run)
  }
  // A failure ends its own turn. A live worker's next turn, such as one a
  // message resumes, captures current settings instead of repeating it.
  if (e.agentId && run?.failed && run.turnId && run.turnId !== e.turnId) {
    const stale = run
    run = Object.assign(await snapshot($, e.model, true), { workflow: stale.workflow, forked: stale.forked, resolvedModel: stale.resolvedModel })
    agents.set(e.agentId, run)
    await releaseWindow($, stale).catch(() => undefined)
  }
  if (!run && e.agentId) run = await adoptWorker($, e.agentId, e.model)
  if (!run) return yield* next(e)
  run.turnId = e.turnId
  // A fallback can change the host's model between steps of the same turn.
  run.stepModel = e.model
  if (e.model === 'default' && !run.worker) run.resolvedModel = await $.session.model().catch(() => undefined)
  const routed = Boolean(run.model)
  const model = run.model || e.model
  run.accepted = false
  run.requestId = undefined
  inFlight.set(loop, run)
  const activityRun = run
  run.activityEffort = !routed && typeof e.effort === 'string' ? e.effort : undefined
  const main = (running: boolean) => ({ model: activityRun.actualModel ?? model, target: activityRun.model, effort: activityRun.activityEffort, tokens: activityRun.output ?? 0, ...(activityRun.duration ? { tokensPerSecond: (activityRun.measuredOutput ?? 0) * 1000 / activityRun.duration } : {}), running })
  if (!e.agentId) await startMainActivity($, run.sessionId, main(true))
  else await updateAgentActivity($, run.sessionId, e.agentId, row => ({ ...row, model, running: true, failed: undefined }))
  let firstOutput: Promise<number | undefined> | undefined
  let delivered = false
  try {
    // No catch/retry around this stream: an error after delivery may follow a
    // tool call. Retrying here could execute it twice.
    const stream = next(e)
    const result = e.agentId ? yield* stream : yield* observeFirstOutput(stream, () => { firstOutput = activityTime($) })
    delivered = true
    const ended = firstOutput && await activityTime($)
    const began = await firstOutput
    if (run.accepted && !run.failed) await recordOllamaUsage($, run.sessionId, result.usage)
    run.actualModel = result.usage?.model ?? model
    if (run.failed && routed) run.activityEffort = undefined
    const output = result.usage?.output_tokens
    if (typeof output === 'number' && Number.isFinite(output) && output >= 0) {
      run.output = (run.output ?? 0) + output
      if (began !== undefined && ended !== undefined && ended > began) {
        run.measuredOutput = (run.measuredOutput ?? 0) + output
        run.duration = (run.duration ?? 0) + ended - began
      }
    }
    if (e.agentId) await updateAgentActivity($, run.sessionId, e.agentId, row => ({ ...row, model: run.actualModel!, confirmed: true, tokens: run.output ?? 0 }))
    else await updateMainActivity($, run.sessionId, main(true))
    return result
  } catch (error) {
    if (run.accepted && !run.failed && !next.signal?.aborted) await fail($, run, 'stream', 'The response was interrupted before it finished.')
    throw error
  } finally {
    if (!delivered) {
      run.activityFailed = true
      if (e.agentId) await updateAgentActivity($, run.sessionId, e.agentId, row => ({ ...row, running: false, failed: true }))
      else await updateMainActivity($, run.sessionId, main(false))
    }
    if (inFlight.get(loop) === run) inFlight.delete(loop)
  }
}

export async function executionCompact($: Parameters<Hook<'session.compact'>>[0], e: Parameters<Hook<'session.compact'>>[1], next: Parameters<Hook<'session.compact'>>[2]) {
  const loop = e.agentId ?? MAIN
  if (compactions.has(loop)) return next(e)
  const worker = e.agentId ? agents.get(e.agentId) : undefined
  if (e.agentId && !worker) return next(e)
  const run: Run = worker
    ? { sessionId: worker.sessionId, connection: worker.connection, model: worker.model, effort: worker.effort, stepModel: worker.stepModel,
        failed: false, accepted: false, worker: true, workflow: worker.workflow }
    : await snapshot($, await $.session.model(), false)
  compactions.set(loop, run)
  const key = historyKey(run.sessionId, loop)
  const previous = history.get(key)
  try {
    const result = await next(e)
    // Compaction can keep the last reply's UUID while replacing its entire prefix.
    if (result.messages && previous && history.get(key) === previous) {
      history.set(key, templateOnly(previous.request))
    }
    if (run.accepted && 'usage' in result && result.usage) await recordOllamaUsage($, run.sessionId, { ...result.usage, model: run.model }).catch(() => undefined)
    return result
  } finally {
    if (compactions.get(loop) === run) compactions.delete(loop)
    if (!worker) await releaseWindow($, run).catch(() => undefined)
  }
}

export async function executionComplete($: Parameters<Hook<'turn.complete'>>[0], e: Parameters<Hook<'turn.complete'>>[1], next: Parameters<Hook<'turn.complete'>>[2]) {
  const agent = e.agentId
  const run = agent ? agents.get(agent) : turns.get(e.turnId)
  // The host can reuse an agent ID before delivering a previous completion.
  // Check again after callbacks that may have started the replacement turn.
  if (!run) return next(e)
  // An agent can be cancelled before its first step supplies a turn ID.
  run.turnId ??= e.turnId
  if (run.turnId !== e.turnId) return next(e)
  const current = () => run.turnId === e.turnId && (agent ? agents.get(agent) : turns.get(e.turnId)) === run
  let completed = false
  try {
    if (run.model && !run.failed && !e.isAborted) {
      if (e.reason === 'error') await fail($, run, 'response', 'Claude Code reported an API error before the answer finished.')
      if (e.reason === 'refusal') await fail($, run, 'refusal', 'The model declined the request.')
    }
    const result = await next(e)
    completed = true
    return result
  } finally {
    if (agent && current()) {
      await updateAgentActivity($, run.sessionId, agent, row => current()
        ? { ...row, running: false, failed: run.failed || run.activityFailed || !completed || e.isAborted || e.reason !== 'answer' } : row)
      if (current()) {
        agents.delete(agent)
        if (inFlight.get(agent) === run) inFlight.delete(agent)
        history.delete(historyKey(run.sessionId, agent))
        void forgetTemplate($, historyKey(run.sessionId, agent)).catch(() => undefined)
        await releaseWindow($, run).catch(() => undefined)
      }
    } else if (!agent && current()) {
      const entry = history.get(historyKey(run.sessionId, MAIN))
      if (entry?.turnId === e.turnId) {
        entry.rows = undefined
        entry.turnId = undefined
        if (!completed || e.reason !== 'answer' || e.isAborted || !run.accepted || run.failed) {
          history.set(historyKey(run.sessionId, MAIN), templateOnly(entry.request))
        } else if (!entry.replyUuid) {
          const rows = await $.session.messages({ last: 1 }).catch(() => undefined)
          const reply = Array.isArray(rows) ? rows.at(-1) : undefined
          if (reply?.role === 'assistant') entry.replyUuid = reply.uuid
        }
      }
      if (current() && noticeRevisions.get(run.sessionId) === run.noticeRevision) {
        await updateMainActivity($, run.sessionId, { model: run.actualModel ?? (run.model || run.stepModel), target: run.model, effort: run.activityEffort, tokens: run.output ?? 0, ...(run.duration ? { tokensPerSecond: (run.measuredOutput ?? 0) * 1000 / run.duration } : {}), running: false })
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

function hasHeader(headers: Record<string, string> | undefined, name: string): boolean {
  return Object.keys(headers ?? {}).some(key => key.toLowerCase() === name)
}

function compactionLoop(agentId: string): string {
  if (agentId) return agentId
  return compactions.size === 1 ? [...compactions.keys()][0]! : MAIN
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

export async function executionFetch($: Parameters<Hook<'http.fetch'>>[0], e: Parameters<Hook<'http.fetch'>>[1], next: Parameters<Hook<'http.fetch'>>[2]) {
  // Only inspect the engine's messages requests. Conversation and auxiliary
  // markers below decide which of those belong to this run.
  if (next.origin.plugin !== 'engine' || !/\/v1\/messages(?:\?|$)/.test(e.url) || typeof e.init?.body !== 'string') return next(e)
  const compacting = hasHeader(e.init.headers, 'x-claude-code-compaction')
  const loop = compacting ? compactionLoop(header(e.init.headers, 'x-claude-code-agent-id'))
    : header(e.init.headers, 'x-claude-code-agent-id') || (header(e.init.headers, 'x-claude-code-agent-type') ? forkedLoop() : MAIN)
  let run = compacting ? compactions.get(loop) : loop ? inFlight.get(loop) : undefined
  if (run?.retired) return { deny: 'The chat ended before this request could be sent.' }
  let body: Body
  try { body = JSON.parse(e.init.body) }
  catch { return run?.model ? fail($, run, 'preparation', 'The request body is invalid.') : next(e) }
  // WebSearch forwards optional empty arrays, but the API requires these
  // fields to be absent or nonempty. Keep every supplied domain restriction.
  let changed = false
  for (const tool of body.tools ?? []) {
    if (!tool.type?.startsWith('web_search')) continue
    for (const field of ['allowed_domains', 'blocked_domains'] as const) {
      if (Array.isArray(tool[field]) && tool[field].length === 0) {
        delete tool[field]
        changed = true
      }
    }
  }
  if (changed) e = { ...e, init: { ...e.init, body: JSON.stringify(body) } }
  if (compacting) return compactionFetch($, run, e, next, body)
  const beta = header(e.init?.headers, 'anthropic-beta')
  const requestClass = header(e.init?.headers, 'x-claude-code-request-class')
  const firstPartyClass = header(e.init?.headers, 'x-claude-1p-request-class')
  const markedAuxiliary = beta.includes('auto-mode-classifier') || beta.includes('claude-code-side-query') ||
    requestClass === 'auxiliary' || firstPartyClass === 'followup-generation' || firstPartyClass === 'summary-extraction'
  // Native side requests keep the model the host chose, even after the step ends.
  if (markedAuxiliary) {
    if (body.model === 'default') return { deny: CHOOSE_NATIVE }
    const cleaned = withoutUnsignedThinking(body)
    return next(cleaned ? { ...e, init: { ...e.init, body: cleaned } } : e)
  }
  const tools = body.tools ?? []
  const continued = body.thread?.type !== undefined && body.thread.type !== 'create'
  const knownConversation = (Array.isArray(body.system) && body.system.some(block => block.text?.startsWith('x-anthropic-billing-header:'))) || body.thread !== undefined
  // Matching the active step's chosen model AND a conversation marker prevents
  // unrelated permission classifiers, suggestions and tool-side calls routing.
  const auxiliary = tools.length > 0 && tools.every(tool => tool.input_schema === undefined)
  // A tool's side request in this loop, such as WebFetch reading a page with
  // the small model, names its own model and sends neither tools nor a thread.
  // Handle it as it is between steps, rather than as this step's request.
  if (run && !tools.length && !body.thread) {
    // For a bare request, "default" alone cannot distinguish the main
    // conversation from a tool's own model. Use the host's captured model.
    const expected = run.stepModel === 'default' && body.model !== 'default'
      ? run.resolvedModel || run.stepModel : run.stepModel
    if (!matchesStepModel(body.model, expected)) run = undefined
  }
  if (!run) {
    if (knownConversation && !auxiliary && body.model && await isOllamaModel($, body.model)) {
      // With no step to own this request, do not report a failure against the chat.
      const reason = OUTSIDE_STEP
      try { $.ui.log(reason, { to: 'debug' }) } catch { /* The request still has to be denied. */ }
      return { deny: reason }
    }
    return next(e)
  }
  // The native SDK can retry inside this same step after a stream breaks.
  // Once accepted, replay could repeat output or tool calls. A new tool-loop
  // step gets a fresh marker in executionStep; auxiliary requests are separate.
  if (run.model && knownConversation && !auxiliary && (run.accepted || run.failed)) return run.failed
    ? { deny: run.failure! }
    : { deny: 'The Ollama response was interrupted; this request cannot be replayed. Change model with /model or start a new turn.' }
  if (!run.model) {
    if (!matchesStepModel(body.model, run.stepModel) || auxiliary || !knownConversation) return next(e)
    const cleaned = withoutUnsignedThinking(body)
    const request = cleaned ? { ...e, init: { ...e.init, body: cleaned } } : e
    return forwardNative($, run, loop, request, next, body)
  }
  if (auxiliary || !knownConversation) {
    const cleaned = withoutUnsignedThinking(body)
    const request = cleaned ? { ...e, init: { ...e.init, body: cleaned } } : e
    return next(request)
  }
  if (!matchesStepModel(body.model, run.stepModel)) {
    return fail($, run, 'routing', 'The conversation request did not match the active Claude Code step.')
  }
  if (next.signal.aborted) return { deny: 'Request cancelled.' }
  if (!run.connection) return fail($, run, 'connection', INVALID_CONNECTION)
  if (body.thread !== undefined && body.thread.type !== 'create' && body.thread.type !== 'continue') {
    return fail($, run, 'history', 'This conversation continuation is not supported.')
  }
  let whole: Body = { ...body, thread: undefined }
  if (continued) {
    const restored = await continuation($, run, loop, body, next.signal).catch(() => 'The conversation history could not be read.')
    if (next.signal.aborted || run.retired) return { deny: 'Request cancelled.' }
    if (typeof restored === 'string') return fail($, run, 'history', restored)
    whole = restored
  }
  return sendToOllama($, run, run.connection, whole, next, () => remember($, run, loop, whole))
}

async function continuation($: EngineInterface, run: Run, loop: string, body: Body, signal: AbortSignal): Promise<Body | string> {
  const key = historyKey(run.sessionId, loop)
  const entry = history.get(key)
  const added = body.messages ?? []
  const userUpdate = added.some(message => message.role === 'user') &&
    added.every(message => message.role === 'user' || message.role === 'system')
  const sameTurn = entry?.turnId !== undefined && entry.turnId === run.turnId
  const current = loop === MAIN && userUpdate && await continuesRememberedReply($, entry)
  // Main replies must still belong to this branch. Workers can keep running
  // after the chat changes, and workflows have no readable transcript.
  if (sameTurn && userUpdate && entry.request.messages?.length && entry.rows?.length && (run.worker || current)) {
    const reply = matchingReply(entry.rows, added)
    if (reply && run.worker) return wholeRequest(entry.request, body, reply)
    if (reply && Array.isArray(reply.content) && reply.content.some(block => block.type === 'tool_use')) {
      if (run.sessionId !== await $.session.id()) return 'The chat changed before its continuation could be sent.'
      return wholeRequest(entry.request, body, reply)
    }
  }
  if (run.workflow) return 'The workflow agent’s previous reply could not be matched to this request.'

  const before: Body | undefined = entry?.request ?? await loadTemplate($, key).catch(() => undefined)
  if (!before) return 'The conversation template is unavailable.'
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
  const lastAssistant = messages.findLastIndex(message => message.role === 'assistant')
  const reply = messages[lastAssistant]
  if (!reply) return run.worker && entry?.rows?.length
    ? 'The subagent’s previous reply could not be matched to this request.' : 'The previous assistant response is unavailable.'
  if (userUpdate) {
    if (!toolResultsMatch(reply, added)) return 'The tool results do not match the previous assistant response.'
    const prefix = keepPrefix ? before : { ...before, messages: messages.slice(0, lastAssistant) }
    return wholeRequest(prefix, body, reply)
  }
  if (added.length && JSON.stringify(messages.slice(-added.length)) === JSON.stringify(added)) {
    return { ...before, ...body, system: before.system, tools: body.tools ?? before.tools, thread: undefined, messages }
  }
  return 'This continuation cannot be reconstructed safely.'
}

async function compactionFetch($: Parameters<Hook<'http.fetch'>>[0], run: Run | undefined, e: Parameters<Hook<'http.fetch'>>[1], next: Parameters<Hook<'http.fetch'>>[2], body: Body) {
  if (!run?.model) {
    if (body.model && await isOllamaModel($, body.model)) {
      const reason = run
        ? 'Ollama routing is off for this conversation, so Claude Code cannot compact it with an Ollama model. Turn on Ollama with /ollama full, or choose a Claude model with /model.'
        : OUTSIDE_STEP
      try { $.ui.log(reason, { to: 'debug' }) } catch { /* The request still has to be denied. */ }
      return { deny: reason }
    }
    const cleaned = withoutUnsignedThinking(body)
    return next(cleaned ? { ...e, init: { ...e.init, body: cleaned } } : e)
  }
  if (next.signal.aborted) return { deny: 'Request cancelled.' }
  if (!run.connection) return fail($, run, 'connection', INVALID_CONNECTION)
  if (body.thread !== undefined && body.thread.type !== 'create') {
    return fail($, run, 'history', 'This compaction request continues a conversation thread, which is not supported.')
  }
  return sendToOllama($, run, run.connection, { ...body, thread: undefined }, next, () => {})
}

async function sendToOllama($: Parameters<Hook<'http.fetch'>>[0], run: Run, connection: Connection, whole: Body, next: Parameters<Hook<'http.fetch'>>[2], accepted: () => void) {
  run.requestId = undefined
  if (whole.tools?.some(tool => tool.allowed_domains?.length || tool.blocked_domains?.length)) {
    return fail($, run, 'request', 'Web search domain restrictions are not supported by this route.')
  }
  let request: Awaited<ReturnType<typeof prepareRequest>>
  try { request = await prepareRequest($, whole, run.model, run.effort, connection) }
  catch (error) {
    if (next.signal.aborted) return { deny: 'Request cancelled.' }
    if (error instanceof OllamaConnectionError) return fail($, run, 'connection', error.message)
    return fail($, run, 'preparation', 'The model capabilities or request could not be prepared. Check the selected model.',
      error instanceof OllamaRequestError ? error.response : undefined)
  }
  if (next.signal.aborted || run.retired) return { deny: 'Request cancelled.' }
  let response: Awaited<ReturnType<typeof next>>
  try {
    run.activityEffort = request.effectiveEffort
    response = await next({ url: request.url, init: request.init })
  }
  catch (error) {
    if (next.signal.aborted) throw error
    return fail($, run, 'connection', new OllamaConnectionError(connection.base).message)
  }
  // Once headers were accepted, the native engine owns the stream. Do not catch
  // subsequent read failures or replay any output/tool effects.
  if (response.value?.ok) {
    run.accepted = true
    run.requestId = header(response.value.headers, 'x-request-id') || undefined
    accepted()
    if (run.previousConnectionIssue && run.previousConnectionIssue === new OllamaConnectionError(connection.base).message) {
      const base = connection.base
      invalidateStaleConnection(base, true)
      await updateView($, state => state.owner === run.sessionId && state.endpoint === base && state.connectionIssue === run.previousConnectionIssue
        ? { ...state, connected: true, connectionIssue: undefined } : state).catch(() => undefined)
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
