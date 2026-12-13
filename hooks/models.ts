import type { EngineInterface } from 'claude-code'
import { canonicalModel } from './catalog'
import { cachedModels } from './discovery'
import { getPreferences, readView } from './runtime'

// A stale picker entry from an earlier release must not send a known Ollama
// request to the native provider outside the turn that owns it.
export async function isOllamaModel($: EngineInterface, candidate: string): Promise<boolean> {
  const name = canonicalModel(candidate)
  const matches = (model: string) => canonicalModel(model) === name
  if (matches((await getPreferences($)).model)) return true
  const view = await readView($)
  if (view.models.some(model => !model.isDecision && matches(model.name))) return true
  if (cachedModels(view.endpoint).some(model => matches(model.name))) return true
  const legacy = await $.store.get('model-catalog-v1')
  return Array.isArray(legacy) && legacy.some(row => typeof row?.model === 'string' && matches(row.model))
}
