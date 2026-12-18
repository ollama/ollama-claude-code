import type { EngineInterface } from 'claude-code'
import { canonicalModel } from './catalog'
import { cachedModels } from './discovery'
import { getChat } from './runtime'

export function isClaudeModel(model?: string): boolean {
  return !!model && /^claude-[\w.-]+(?:\[1m\])?$/i.test(model)
}

// A missing catalog entry cannot prove that a model belongs to Claude.
// Only an explicitly configured gateway can use other model names.
export async function allowNativeModel($: EngineInterface, url: string, model: string): Promise<boolean> {
  if (isClaudeModel(model)) return true
  const base = await $.env.get('ANTHROPIC_BASE_URL')
  if (!base) return false
  const target = new URL(url)
  if (target.origin !== new URL(base).origin || /(^|\.)anthropic\.com\.?$/i.test(target.hostname)) return false
  return !await isOllamaModel($, model)
}

async function isOllamaModel($: EngineInterface, candidate: string): Promise<boolean> {
  const name = canonicalModel(candidate)
  const matches = (model: string) => canonicalModel(model) === name
  const view = await getChat($, 'cached')
  if (matches(view.route.model)) return true
  if (view.models.some(model => matches(model.name))) return true
  if (cachedModels(view.endpoint).some(model => matches(model.name))) return true
  const legacy = await $.store.get('model-catalog-v1')
  return Array.isArray(legacy) && legacy.some(row => typeof row?.model === 'string' && matches(row.model))
}
