import type { Effort, OllamaModel, Thinking } from '../types'

const EFFORT_LEVELS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']

// Reads OLLAMA_HOST as Ollama's envconfig.ConnectableHost does: scheme and
// port are optional, the default port follows the scheme, a path is dropped,
// and an unspecified bind address means this computer.
function ollamaHost(value = ''): string {
  const raw = value.trim()
  if (raw === 'ollama.com') {
    return 'https://ollama.com:443'
  }
  const hasScheme = raw.includes('://')
  const [scheme = 'http', rest = ''] = hasScheme ? raw.split('://', 2) : ['http', raw]
  const defaultPort = !hasScheme ? '11434' : scheme === 'https' ? '443' : scheme === 'http' ? '80' : '11434'
  const hostport = rest.split('/')[0] ?? ''
  const match = /^(\[[^\]]*\]|[^:]*):(\d+)$/.exec(hostport)
  const bare = match?.[1] ?? (hostport || '127.0.0.1')
  // An IPv6 address given without brackets, which a URL needs around it.
  const host = bare.includes(':') && !bare.startsWith('[') ? `[${bare}]` : bare
  const connectable = host === '0.0.0.0' ? '127.0.0.1' : host === '::' || host === '[::]' ? '[::1]' : host

  return `${scheme}://${connectable}:${match?.[2] ?? defaultPort}`
}

export function connectionAddress(value: string): string {
  const url = new URL(ollamaHost(value))
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Use an HTTP or HTTPS Ollama address without credentials.')
  }
  return url.origin
}

export type Show = {
  capabilities?: string[]
  remote_host?: string
  parameters?: string
  model_info?: Record<string, unknown>
  thinking?: { values?: unknown[]; default?: unknown }
}

function parseThinking(value: unknown): Thinking | undefined {
  if (value === false) return 'off'
  if (value === true) return 'on'
  return EFFORT_LEVELS.find(level => level === value)
}

// /api/show names the context length after the model's architecture, as in
// `kimi-k3.context_length`. Its thinking.values hold the model's effort names,
// and false and true where the model can turn thinking off and on.
export function parseShow(show: Show): Pick<OllamaModel, 'vision' | 'contextLength' | 'parameterContext' | 'efforts' | 'defaultEffort'> {
  const info = show.model_info ?? {}
  const architecture = info['general.architecture']
  const lengths = Object.entries(info).filter(([key]) => key.endsWith('.context_length'))
  const length = typeof architecture === 'string' ? info[`${architecture}.context_length`] : lengths.length === 1 ? lengths[0]?.[1] : undefined
  const efforts = (show.thinking?.values ?? []).map(parseThinking).filter((value): value is Thinking => value !== undefined)
  const defaultEffort = parseThinking(show.thinking?.default)

  const parameter = /^\s*num_ctx\s+(\d+)\s*$/m.exec(show.parameters ?? '')
  const parameterContext = parameter ? Number(parameter[1]) : undefined
  return {
    vision: show.capabilities?.includes('vision'),
    contextLength: Number.isSafeInteger(length) && Number(length) > 0 ? Number(length) : 0,
    ...(parameterContext && Number.isSafeInteger(parameterContext) ? { parameterContext } : {}),
    efforts,
    ...(defaultEffort && efforts.includes(defaultEffort) ? { defaultEffort } : {}),
  }
}

type Block = {
  type: string
  text?: string
  signature?: string
  id?: string
  tool_use_id?: string
  content?: string | Block[]
  input_schema?: unknown
  allowed_domains?: string[]
  blocked_domains?: string[]
}
type Message = { role: string; content: string | Block[] }
type Body = {
  model?: string
  system?: string | Block[]
  thread?: { type?: string }
  tools?: Block[]
  messages?: Message[]
}

export function toolResultsMatch(reply: Message, added: Message[]): boolean {
  const calls = Array.isArray(reply.content) ? reply.content.filter(block => block.type === 'tool_use').map(block => block.id) : []
  const results = added.flatMap(message => message.role === 'user' && Array.isArray(message.content)
    ? message.content.filter(block => block.type === 'tool_result') : [])
  const pending = new Set(calls)
  return calls.length === results.length && results.every(block => typeof block.tool_use_id === 'string' && pending.delete(block.tool_use_id))
}

// Claude can publish a single reply in several rows. A partial reply or a
// different set of tool calls cannot stand in for the host transcript.
export function matchingReply(rows: (Block[] | undefined)[], added: Message[]): Message | undefined {
  if (rows.includes(undefined) || added[0]?.role !== 'user') return undefined
  const reply = { role: 'assistant', content: rows.flatMap(row => row ?? []) }
  return reply.content.length && toolResultsMatch(reply, added) ? reply : undefined
}

function containsImage(block: Block): boolean {
  return block.type === 'image' || (block.type === 'tool_result' && Array.isArray(block.content) && block.content.some(containsImage))
}

function textOnlyBlock(block: Block): Block {
  if (block.type === 'image') return { type: 'text', text: '[Image omitted because this model cannot read images.]' }
  if (block.type === 'tool_result' && Array.isArray(block.content)) return { ...block, content: block.content.map(textOnlyBlock) }
  return block
}

// Only adapt the outgoing copy. A later switch to a vision model needs the originals.
export function textOnlyMessages(messages: Message[] | undefined): Message[] | undefined {
  return messages?.map(message => {
    if (message.role !== 'user' || !Array.isArray(message.content) || !message.content.some(containsImage)) return message
    return { ...message, content: message.content.map(textOnlyBlock) }
  })
}

export function toOllamaBody(body: Body, model: string, thinking?: Thinking): string {
  // Ollama 0.40.16 supports web search; other server tools need Anthropic.
  const tools = body.tools?.filter(tool => tool.input_schema !== undefined || tool.type.startsWith('web_search'))
  // This leading billing block changes each turn and would invalidate the
  // whole Ollama cache prefix. Keep the rest of the system prompt intact.
  const system = Array.isArray(body.system) ? body.system.filter(block => !block.text?.startsWith('x-anthropic-billing-header:')) : body.system
  // Ollama's explicit thinking switch takes precedence over named effort.
  const switched = thinking === 'off' ? { thinking: { type: 'disabled' } } : thinking === 'on' ? { thinking: { type: 'enabled' } } : {}

  return JSON.stringify({ ...body, model, tools, system, ...switched })
}

// Claude rejects unsigned thinking and empty assistant turns in the history.
// Return undefined when the original request can pass through unchanged.
export function withoutUnsignedThinking(body: Body): string | undefined {
  const unsigned = (block: Block) => block.type === 'thinking' && !block.signature
  if (!body.messages?.some(message => message.role === 'assistant' &&
    Array.isArray(message.content) && message.content.some(unsigned))) return
  const messages = body.messages.flatMap(message => {
    if (message.role !== 'assistant' || typeof message.content === 'string') {
      return [message]
    }
    const content = message.content.filter(block => !unsigned(block))
    if (content.length === message.content.length) return [message]
    return content.length ? [{ ...message, content }] : []
  })

  return JSON.stringify({ ...body, messages })
}

export function shortName(model: string): string {
  return model ? model.replace(/[:-]cloud$/, '') : 'Claude'
}
