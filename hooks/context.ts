import type { EngineInterface, Hook } from 'claude-code'
import { getPreferences } from './runtime'

const PREFIX = 'ollama routing: '
const LEGACY_PREFIX = 'ollama-chat routing: '
const OFF = `${PREFIX}Off for new work; use native Claude Code models.`
// Only chats that received a routing note need a one-time Off correction.
const needsCorrection = new Set<string>()

export function forgetRoutingContext(sessionId: string): void {
  needsCorrection.delete(sessionId)
}

function received(owner: string, note: string): void {
  if (note === OFF) needsCorrection.delete(owner)
  else needsCorrection.add(owner)
}

const NOTE = /(^|\n)ollama(?:-chat)? routing: [^\n]*/g
const SECTION = {
  id: 'ollama:routing',
  scope: 'session',
  text: [
    '# Ollama routing',
    'The ollama plugin can route this conversation and native Agent subagents to Ollama. The Agent tool still lists Claude model aliases: these choose the native startup model, not necessarily the model used after plugin routing.',
    'Use the native Agent tool normally. Omit its model argument unless a specific native model is wanted.',
  ].join('\n\n'),
} as const

async function routingNote($: EngineInterface, owner: string): Promise<string> {
  try {
    const preferences = await getPreferences($)
    if (owner !== await $.session.id()) return `${PREFIX}Settings changed with the chat; the current target is not confirmed.`
    if (!preferences.enabled) return OFF
    const model = JSON.stringify(preferences.model)
    const intent = preferences.mode === 'full'
      ? `Full; configured target ${model} for this conversation and native subagents`
      : `Subagents; this conversation stays native, configured target ${model} for native subagents`
    return `${PREFIX}${intent}. Use the native Agent tool; its model aliases select the native startup model, and omitting model inherits routing.`
  } catch {
    return `${PREFIX}Current settings could not be read; do not assume an Ollama target or successful routing.`
  }
}

export async function composeRoutingContext($: EngineInterface, e: Parameters<Hook<'prompt.compose'>>[1], next: Parameters<Hook<'prompt.compose'>>[2]) {
  const composed = await next(e)
  if (!e.tools.includes('Agent')) return composed
  return { ...composed, sections: [...composed.sections.filter(section => section.id !== SECTION.id && section.id !== 'ollama-chat:routing'), SECTION] }
}

export async function submitRoutingContext($: EngineInterface, e: Parameters<Hook<'prompt.submit'>>[1], next: Parameters<Hook<'prompt.submit'>>[2]) {
  const context = (e.context ?? []).filter(text => !text.startsWith(PREFIX) && !text.startsWith(LEGACY_PREFIX))
  const owner = await $.session.id().catch(() => '')
  const note = await routingNote($, owner)
  if (note === OFF && !needsCorrection.has(owner)) return next({ ...e, context })
  const result = await next({ ...e, context: [...context, note] })
  if (result.context?.includes(note) && owner && owner === await $.session.id().catch(() => '')) received(owner, note)
  return result
}

// A prompt typed during a turn is stored later. Refresh only our own note at
// that point so a setting changed while it waited is not described as current.
export async function refreshQueuedRoutingContext($: EngineInterface, e: Parameters<Hook<'session.append'>>[1], next: Parameters<Hook<'session.append'>>[2]) {
  if (e.door !== 'hook-context' || !e.message.content.some(block => typeof block.text === 'string' && /(^|\n)ollama(?:-chat)? routing: /.test(block.text))) return next(e)
  const owner = await $.session.id().catch(() => '')
  const note = await routingNote($, owner)
  const content = e.message.content.map(block => typeof block.text === 'string' ? { ...block, text: block.text.replace(NOTE, (_, lineBreak) => `${lineBreak}${note}`) } : block)
  const result = await next({ ...e, message: { ...e.message, content } })
  if (result.message?.content.some(block => typeof block.text === 'string' && block.text.split('\n').includes(note)) &&
      owner && owner === await $.session.id().catch(() => '')) received(owner, note)
  return result
}
