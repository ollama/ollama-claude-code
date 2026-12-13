import type { EngineInterface } from 'claude-code'
import type { OllamaModel } from '../types'
import { mergeModels } from './catalog'
import { discoverModels, type Connection, type Discovery } from './ollama'

// Keep one endpoint's last list visible while the picker loads fresh results.
type Catalog = { base: string; models: OllamaModel[]; pending?: Promise<Discovery> }
let catalog: Catalog | undefined

export function cachedModels(base: string): OllamaModel[] {
  return catalog?.base === base ? catalog.models : []
}

export async function loadModels($: EngineInterface, connection: Connection): Promise<Discovery> {
  const { base } = connection
  if (catalog?.base !== base) catalog = { base, models: [] }
  const current = catalog
  if (current.pending) return current.pending

  current.pending = discoverModels($, connection).then(result => {
    if (!result.complete) result.models = mergeModels(result.models, current.models)
    current.models = result.models
    return result
  })
  try { return await current.pending }
  finally { current.pending = undefined }
}
