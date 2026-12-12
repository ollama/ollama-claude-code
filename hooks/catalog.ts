import type { OllamaModel } from '../types'

export const CLOUD_CATALOG = 'https://ollama.com/api/tags'

const families: Record<string, string> = { clef: 'clef', deepseek: 'DeepSeek', glm: 'GLM', 'gpt-oss': 'GPT-OSS', mimo: 'MiMo', minimax: 'MiniMax' }

export function displayName(model: string, showLatest = false): string {
  if (!model) return 'Claude'
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d+))?/.exec(model)
  if (claude) return `${claude[1]![0]!.toUpperCase()}${claude[1]!.slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ''}`
  const [base = '', tag = 'latest'] = model.replace(/[:-]cloud$/, '').split(':')
  const family = Object.keys(families).find(name => base === name || base.startsWith(`${name}-`))
  const words = (family ? base.slice(family.length) : base).split('-').filter(Boolean)
    .map(word => /^v\d/.test(word) ? word : word[0]!.toUpperCase() + word.slice(1))
  const name = [...(family ? [families[family]] : []), ...words].join(' ')
  return tag === 'latest' && !showLatest ? name : `${name} (${tag})`
}


export function isChatModel(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes('tools') && !capabilities.includes('decision')
}

export function isCloudModel(name: string, remoteHost?: string): boolean {
  return Boolean(remoteHost) || /[:-]cloud$/.test(name)
}

// Bare names and :latest identify the same Ollama tag. No other suffix is
// removed: versions, sizes, quantizations and local/cloud are distinct models.
export function canonicalModel(name: string): string {
  return name.replace(/:latest$/, '')
}

export function modelLabel(model: Pick<OllamaModel, 'name' | 'isCloud'>): string {
  const label = displayName(model.name, model.name.endsWith(':latest-cloud'))
  return `${label}${model.isCloud ? ' · Cloud' : ''}${recommendation(model.name) < 2 ? ' · Recommended' : ''}`
}

function recommendation(name: string): number {
  const canonical = canonicalModel(name)
  if (canonical === 'kimi-k3.1-pro:cloud') return 0
  if (canonical === 'deepseek-v4.1-flash:cloud') return 1
  return 2
}

export function compareModels(a: { name: string }, b: { name: string }): number {
  return recommendation(a.name) - recommendation(b.name) || a.name.localeCompare(b.name)
}

export function modelChoices<T extends Pick<OllamaModel, 'name' | 'isCloud' | 'isDecision'>>(models: T[], selected?: string | readonly string[]): T[] {
  const selectedNames = new Set(typeof selected === 'string' ? [selected] : selected)
  const groups = new Map<string, T[]>()
  for (const model of models) {
    if (model.isDecision) continue
    const key = `${model.isCloud}:${canonicalModel(model.name)}`
    groups.set(key, [...(groups.get(key) ?? []), model])
  }
  return [...groups.values()].flatMap(group => {
    const retained = group.filter(model => selectedNames.has(model.name))
    return retained.length ? retained : [group.reduce((a, b) => a.name.length <= b.name.length ? a : b)]
  }).sort(compareModels)
}

// A local daemon may list only names. The hosted catalog also supplies
// capabilities, so it can exclude non-chat models before selection.
export function tagModels(text: string, cloud: boolean): OllamaModel[] {
  type Tag = { name: string; capabilities?: string[]; remote_host?: string; details?: { context_length?: number } }
  const { models } = JSON.parse(text) as { models?: Tag[] }
  if (!Array.isArray(models) || models.some(row => !row || typeof row.name !== 'string' || !row.name.trim() ||
      ((cloud || row.capabilities !== undefined) && !Array.isArray(row.capabilities)))) throw new Error('Ollama returned an invalid model list.')
  return models.flatMap(row => {
    if (row.capabilities && !isChatModel(row.capabilities)) return []
    const name = cloud && !isCloudModel(row.name) ? row.name + (row.name.includes(':') ? '-cloud' : ':cloud') : row.name
    const isCloud = cloud || isCloudModel(name, row.remote_host)
    const length = row.details?.context_length
    return [{ name, isCloud, isDecision: false, contextLength: isCloud && Number.isSafeInteger(length) && length! > 0 ? length! : 0, efforts: [] }]
  })
}

export function cloudModels(text: string): OllamaModel[] {
  return tagModels(text, true)
}

export function mergeModels(preferred: OllamaModel[], fallback: OllamaModel[]): OllamaModel[] {
  return [...new Map([...fallback, ...preferred].map(model => [model.name, model])).values()].sort((a, b) => a.name.localeCompare(b.name))
}
