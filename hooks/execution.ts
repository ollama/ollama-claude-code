import type { EngineInterface, Hook, HttpResponse } from 'claude-code'
import type { Thinking } from '../types'
import { getPreferences, readView, updateView } from './runtime'
import { getConnection, prepareRequest, OllamaConnectionError, OllamaRequestError } from './ollama'
import { invalidateStaleConnection } from './discovery'
import type { Connection } from './ollama'
import { toOllamaBody, toolResultsMatch, wholeRequest, withoutUnsignedThinking, workerContinuation } from './route'
import { captureWindow, releaseWindow } from './window'
import { isOllamaModel } from './models'
import { activityTime, recordOllamaUsage, startAgentActivity, startMainActivity, updateAgentActivity, updateMainActivity } from './activity'
import { redactResponseBody } from './diagnostics'

type Body = Parameters<typeof toOllamaBody>[0]
type HistoryEntry = { request: Body; replyUuid?: string }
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
  lastRequest?: Body
  workflow?: boolean
  workerReply?: Parameters<typeof workerContinuation>[1]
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
      if (owner === await $.session.id() && (noticeRevisions.get(owner) ?? 0) === run.noticeRevision &&
          preferences.enabled && (run.worker || preferences.mode === 'full') && preferences.model === run.model && preferences[effort] === run.effort) {
        await updateView($, current => {
          if (current.owner !== owner || (noticeRevisions.get(owner) ?? 0) !== run.noticeRevision ||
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

function historyKey(run: Run, loop: string): string {
  return JSON.stringify([run.sessionId, loop])
}

const TEMPLATE_PREFIX = 'request-template-v1:'
const MAX_TEMPLATE_BYTES = 256_000
const MAX_TEMPLATES = 8

function templateKey(run: Run, loop: string): string {
  return `${TEMPLATE_PREFIX}${historyKey(run, loop)}`
}

function template(value: unknown): Body | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const saved = value as Record<string, unknown>
  if (saved.version !== 1 || Object.keys(saved).some(key => !['version', 'system', 'tools'].includes(key))) return undefined
  if (typeof saved.system !== 'string' && !Array.isArray(saved.system)) return undefined
  if (saved.tools !== undefined && !Array.isArray(saved.tools)) return undefined
  if (new TextEncoder().encode(JSON.stringify(saved)).byteLength > MAX_TEMPLATE_BYTES) return undefined
  const blocks = [...(Array.isArray(saved.system) ? saved.system : []), ...(Array.isArray(saved.tools) ? saved.tools : [])]
  if (blocks.some(block => !block || typeof block !== 'object' || Array.isArray(block))) return undefined
  return { system: saved.system as Body['system'], ...(saved.tools !== undefined ? { tools: saved.tools as Body['tools'] } : {}) }
}

async function saveTemplate($: EngineInterface, run: Run, loop: string, body: Body): Promise<void> {
  try {
    const value = { version: 1, system: body.system, tools: body.tools }
    if (!template(value)) return
    const key = templateKey(run, loop)
    const keys = (await $.store.keys()).filter(one => one.startsWith(TEMPLATE_PREFIX) && one !== key)
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_TEMPLATES + 1))) await $.store.delete(old)
    await $.store.set(key, value)
  } catch { /* A cache failure never changes delivery or recovery. */ }
}

function remember($: EngineInterface, run: Run, loop: string, body: Body): void {
  run.lastRequest = body
  history.set(historyKey(run, loop), { request: body })
  // Cache only the exact system/tool template, never messages or HTTP headers.
  // Do not hold an accepted native stream open for optional disk persistence.
  void saveTemplate($, run, loop, body)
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
  if (typeof e.init?.body === 'string' && JSON.parse(e.init.body).model === 'default') return { deny: CHOOSE_NATIVE }
  const result = await next(e)
  if (result.value?.ok) {
    if ((body.thread === undefined || body.thread.type === 'create') && body.system !== undefined) remember($, run, loop, { ...body, thread: undefined })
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
  const run: Run = { sessionId, stepModel, model, effort, failed: false, accepted: false, worker, previousNotice: view?.notice,
    previousConnectionIssue: view?.connectionIssue, noticeRevision: noticeRevisions.get(sessionId) ?? 0 }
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

export const recordWorkerResponse: Hook<'session.append'> = async (_, e, next) => {
  const run = e.agentId ? agents.get(e.agentId) : undefined
  if (!run?.accepted || !run.workerReply || e.message.role !== 'assistant') return next(e)

  // Reserve the row's position before awaiting the host's final content.
  const rows = run.workerReply
  const index = rows.length
  rows.push(undefined)
  const result = await next(e)
  if (result.message?.role === 'assistant') rows[index] = result.message.content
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
    noticeRevisions.set(owner, (noticeRevisions.get(owner) ?? 0) + 1)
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
  try {
    const result = await next(e)
    if (run.accepted && 'usage' in result && result.usage) await recordOllamaUsage($, run.sessionId, { ...result.usage, model: run.model }).catch(() => undefined)
    return result
  } finally {
    if (compactions.get(loop) === run) compactions.delete(loop)
    if (!worker) await releaseWindow($, run).catch(() => undefined)
  }
}

export async function executionComplete($: Parameters<Hook<'turn.complete'>>[0], e: Parameters<Hook<'turn.complete'>>[1], next: Parameters<Hook<'turn.complete'>>[2]) {
  let completed = false
  const run = e.agentId ? agents.get(e.agentId) : turns.get(e.turnId)
  try {
    if (run?.model && !run.failed && !e.isAborted) {
      if (e.reason === 'error') await fail($, run, 'response', 'Claude Code reported an API error before the answer finished.')
      if (e.reason === 'refusal') await fail($, run, 'refusal', 'The model declined the request.')
    }
    const result = await next(e)
    completed = true
    return result
  }
  finally {
    if (e.agentId) {
      if (run) {
        await updateAgentActivity($, run.sessionId, e.agentId, row => ({ ...row, running: false, failed: run.failed || run.activityFailed || !completed || e.isAborted || e.reason !== 'answer' }))
        await releaseWindow($, run).catch(() => undefined)
        history.delete(historyKey(run, e.agentId))
        void $.store.delete(templateKey(run, e.agentId)).catch(() => undefined)
      }
      agents.delete(e.agentId)
      inFlight.delete(e.agentId)
    } else {
      if (run) {
        const entry = history.get(historyKey(run, MAIN))
        if (completed && e.reason === 'answer' && !e.isAborted && run.accepted && !run.failed && entry && entry.request === run.lastRequest) {
          const rows = await $.session.messages({ last: 1 }).catch(() => undefined)
          const reply = Array.isArray(rows) ? rows.at(-1) : undefined
          if (reply?.role === 'assistant') entry.replyUuid = reply.uuid
        }
        await updateMainActivity($, run.sessionId, { model: run.actualModel ?? (run.model || run.stepModel), target: run.model, effort: run.activityEffort, tokens: run.output ?? 0, ...(run.duration ? { tokensPerSecond: (run.measuredOutput ?? 0) * 1000 / run.duration } : {}), running: false })
        await releaseWindow($, run).catch(() => undefined)
      }
      turns.delete(e.turnId)
      // A background worker owns its own snapshot and survives this cleanup.
      inFlight.delete(MAIN)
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
  const restored = continued && run.workerReply?.length ? workerContinuation(run.lastRequest, run.workerReply, body) : undefined
  if (restored) {
    whole = restored
  } else if (continued) {
    // The transcript API cannot read workers filed under a workflow.
    if (run.workflow) return fail($, run, 'history', 'The workflow agent’s previous reply could not be matched to this request.')
    const added = body.messages ?? []
    const entry = history.get(historyKey(run, loop))
    let before = entry?.request
    if (!before) {
      try { before = template(await $.store.get(templateKey(run, loop))) }
      catch { /* Missing or unreadable templates cannot reconstruct a request. */ }
      if (next.signal.aborted) return { deny: 'Request cancelled.' }
    }
    // With no cached system/tools we cannot safely invent a full payload.
    // Stop before sending any inference request.
    if (!before) return fail($, run, 'history', 'The conversation template is unavailable.')
    try {
      const transcript = await $.session.messages({ as: 'api', ...(loop !== MAIN ? { agentId: loop } : {}) })
      const messages = Array.isArray(transcript) ? transcript : []
      const lastAssistant = messages.findLastIndex(message => message.role === 'assistant')
      const reply = messages[lastAssistant]
      if (next.signal.aborted) return { deny: 'Request cancelled.' }
      if (!reply) return fail($, run, 'history', run.workerReply?.length
        ? 'The subagent’s previous reply could not be matched to this request.' : 'The previous assistant response is unavailable.')
      const userUpdate = added.some(message => message.role === 'user') &&
        added.every(message => message.role === 'user' || message.role === 'system')
      if (userUpdate) {
        if (!toolResultsMatch(reply, added)) {
          return fail($, run, 'history', 'The tool results do not match the previous assistant response.')
        }
        // Keep the exact wire prefix when its reply still ends this conversation.
        // Otherwise read the current branch up to that reply. In both cases the
        // incoming messages supply the pending user input and inline system updates.
        const previous = run.lastRequest ?? (await continuesRememberedReply($, entry) ? before : undefined)
        const prefix = previous ?? { ...before, messages: messages.slice(0, lastAssistant) }
        whole = wholeRequest(prefix, body, reply)
      }
      else if (added.length && JSON.stringify(messages.slice(-added.length)) === JSON.stringify(added)) {
        whole = { ...before, ...body, system: before.system, tools: body.tools ?? before.tools, thread: undefined, messages }
      }
      else return fail($, run, 'history', 'This continuation cannot be reconstructed safely.')
      if (run.sessionId !== await $.session.id()) return { deny: 'The chat changed before its continuation could be sent.' }
    } catch (error) {
      if (next.signal.aborted) return { deny: 'Request cancelled.' }
      return fail($, run, 'history', 'The conversation history could not be read.')
    }
  }
  return sendToOllama($, run, run.connection, whole, next, () => {
    if (run.worker) run.workerReply = []
    remember($, run, loop, whole)
  })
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
  if (next.signal.aborted) return { deny: 'Request cancelled.' }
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
