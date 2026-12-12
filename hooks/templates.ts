import type { EngineInterface } from 'claude-code'
import type { toOllamaBody } from './route'

type Template = Pick<Parameters<typeof toOllamaBody>[0], 'system' | 'tools'>
type EncodedTemplate = { body: Template; bytes: Uint8Array }

// The host rereads and rewrites the plugin's whole $.store file on every call,
// and each session keeps that peak. Request templates are 150-250 KB each, so
// they live in their own slot files under the plugin's data folder. The store
// keeps only a small index of which chat loop owns which slot.
const LEGACY_TEMPLATE_PREFIX = 'request-template-v1:'
const TEMPLATE_INDEX = 'request-template-index-v1'
const MAX_TEMPLATE_BYTES = 256_000
const MAX_TEMPLATES = 8
type Slot = { key: string; slot: number; digest?: string }
// If even removing an obsolete entry fails, distrust it until a successful save.
const invalid = new Set<string>()
let templateFolder: Promise<string> | undefined
let templateQueue = Promise.resolve()

// One template operation at a time in this process, so concurrent loops never
// pick the same free slot or read a file while it is being written.
function queued<T>(operation: () => Promise<T>): Promise<T> {
  const result = templateQueue.then(operation)
  templateQueue = result.then(() => undefined, () => undefined)
  return result
}

export function flushTemplates(): Promise<void> {
  return templateQueue
}

function slots(value: unknown): Slot[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is Slot => !!entry && typeof entry === 'object' && typeof entry.key === 'string' &&
    Number.isSafeInteger(entry.slot) && entry.slot >= 0 && entry.slot < MAX_TEMPLATES)
}

async function templateFile($: EngineInterface, slot: number): Promise<string> {
  templateFolder ??= $.process.hookEnv().then(env => {
    if (!env.CLAUDE_PLUGIN_DATA) throw new Error('The plugin data folder is unavailable.')
    return `${env.CLAUDE_PLUGIN_DATA.replace(/[\\/]+$/, '')}/request-templates`
  })
  try { return `${await templateFolder}/${slot}.json` }
  catch (error) { templateFolder = undefined; throw error }
}

function template(value: unknown): EncodedTemplate | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const saved = value as Record<string, unknown>
  if (saved.version !== 1 || Object.keys(saved).some(key => !['version', 'system', 'tools'].includes(key))) return undefined
  if (typeof saved.system !== 'string' && !Array.isArray(saved.system)) return undefined
  if (saved.tools !== undefined && !Array.isArray(saved.tools)) return undefined
  const body = { system: saved.system as Template['system'], tools: saved.tools as Template['tools'] }
  const bytes = new TextEncoder().encode(JSON.stringify({ version: 1, ...body }))
  if (bytes.byteLength > MAX_TEMPLATE_BYTES) return undefined
  const blocks = [...(Array.isArray(saved.system) ? saved.system : []), ...(Array.isArray(saved.tools) ? saved.tools : [])]
  if (blocks.some(block => !block || typeof block !== 'object' || Array.isArray(block))) return undefined
  return { body, bytes }
}

async function digest(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
}

function isMainChat(key: string): boolean {
  try {
    const parts: unknown = JSON.parse(key)
    return Array.isArray(parts) && parts[1] === 'main'
  } catch { return false }
}

// Workers keep their live requests in memory and release their slots on
// completion. Prefer replacing a worker, and only let a chat replace a chat.
function availableSlot(index: Slot[], key: string): number | undefined {
  for (let slot = 0; slot < MAX_TEMPLATES; slot++) {
    if (!index.some(entry => entry.slot === slot)) return slot
  }
  return index.find(entry => !isMainChat(entry.key))?.slot ?? (isMainChat(key) ? index[0]?.slot : undefined)
}

// The shared index is authoritative. An unchanged local request must still
// reclaim a slot if another process has evicted it since our last write.
async function writeTemplate($: EngineInterface, key: string, value: EncodedTemplate, migrating = false): Promise<void> {
  const hash = await digest(value.bytes)
  const index = slots(await $.store.get(TEMPLATE_INDEX))
  const existing = index.find(entry => entry.key === key)
  if (existing && (migrating || existing.digest === hash && !invalid.has(key))) return
  // A live request can precede migration. Once its slot is evicted, an older
  // store entry must not become eligible for recovery again.
  if (!existing && !migrating) await removeLegacyTemplate($, key)
  const slot = existing?.slot ?? availableSlot(index, key)
  if (slot === undefined) return
  await $.fs.write(await templateFile($, slot), JSON.stringify({ version: 1, ...value.body, key }))
  await $.store.set(TEMPLATE_INDEX, [...index.filter(entry => entry.key !== key && entry.slot !== slot), { key, slot, digest: hash }])
  invalid.delete(key)
}

// Migration leaves the original available if file storage is unavailable.
export function moveLegacyTemplates($: EngineInterface): Promise<void> {
  return queued(async () => {
    for (const name of (await $.store.keys()).filter(one => one.startsWith(LEGACY_TEMPLATE_PREFIX))) {
      const key = name.slice(LEGACY_TEMPLATE_PREFIX.length)
      const value = template(await $.store.get(name))
      if (value && !invalid.has(key)) await writeTemplate($, key, value, true)
      await $.store.delete(name)
    }
  })
}

async function removeLegacyTemplate($: EngineInterface, key: string): Promise<void> {
  const legacy = `${LEGACY_TEMPLATE_PREFIX}${key}`
  if (await $.store.get(legacy) !== undefined) await $.store.delete(legacy)
}

async function removeTemplate($: EngineInterface, key: string): Promise<void> {
  invalid.add(key)
  await removeLegacyTemplate($, key)
  const index = slots(await $.store.get(TEMPLATE_INDEX))
  if (index.some(entry => entry.key === key)) await $.store.set(TEMPLATE_INDEX, index.filter(entry => entry.key !== key))
  invalid.delete(key)
}

export function forgetTemplate($: EngineInterface, key: string): Promise<void> {
  return queued(() => removeTemplate($, key))
}

export function saveTemplate($: EngineInterface, key: string, { system, tools }: Template): Promise<void> {
  return queued(async () => {
    const value = template({ version: 1, system, tools })
    if (!value) return removeTemplate($, key)
    try { await writeTemplate($, key, value) }
    catch { await removeTemplate($, key) }
  })
}

export function loadTemplate($: EngineInterface, key: string): Promise<Template | undefined> {
  return queued(async () => {
    if (invalid.has(key)) return undefined
    const entry = slots(await $.store.get(TEMPLATE_INDEX)).find(one => one.key === key)
    if (!entry) return template(await $.store.get(`${LEGACY_TEMPLATE_PREFIX}${key}`))?.body
    const saved: unknown = JSON.parse(await $.fs.read(await templateFile($, entry.slot)))
    if (!saved || typeof saved !== 'object' || Array.isArray(saved) || (saved as Slot).key !== key) return undefined
    const { key: _, ...value } = saved as Record<string, unknown>
    const parsed = template(value)
    if (!parsed || (entry.digest !== undefined && entry.digest !== await digest(parsed.bytes))) return undefined
    return parsed.body
  })
}
