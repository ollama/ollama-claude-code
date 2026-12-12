import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { copyChatPreferences, forgetAliasedPreferences, getPreferences, preferenceOwner } from '../hooks/runtime'
import { DEFAULT_PREFERENCES, loadPreferences, savePreference, savePreferences } from '../hooks/settings'

import { getConnection } from '../hooks/ollama'

const HOST_A = 'local_11111111-1111-4111-8111-111111111111'
const HOST_B = 'local_22222222-2222-4222-8222-222222222222'

function desktop() {
  let sessionId = 'cli-before-clear'
  let hostId = HOST_A
  let entrypoint = 'claude-desktop'
  const values = new Map<string, unknown>()
  const writes: string[] = []
  const engine = {
    session: { id: async () => sessionId },
    env: { get: async (key: string) => key === 'CLAUDE_CODE_ENTRYPOINT' ? entrypoint : key === 'CLAUDE_CODE_HOST_SESSION_ID' ? hostId : undefined },
    store: {
      get: async (key: string) => values.has(key) ? structuredClone(values.get(key)) : undefined,
      set: async (key: string, value: unknown) => { writes.push(key); values.set(key, structuredClone(value)) },
      keys: async () => [...values.keys()],
      delete: async (key: string) => { values.delete(key) },
    },
  } as EngineInterface
  return {
    engine, values, writes,
    move: (id: string, host = HOST_A, entry = 'claude-desktop') => { sessionId = id; hostId = host; entrypoint = entry },
  }
}

const chosen = { ...DEFAULT_PREFERENCES, enabled: true, mode: 'subagent' as const, model: 'second', subagentEffort: 'high' as const }

test('Desktop process replacement keeps choices through the exact host identity', async () => {
  const fixture = desktop()
  const $ = fixture.engine
  await loadPreferences($, 'cli-before-clear', chosen)
  expect(await getPreferences($)).toEqual(chosen)
  fixture.move('cli-after-clear')
  expect(await getPreferences($)).toEqual(chosen)
  expect(fixture.values.get('chat-owner-v1:cli-before-clear')).toBe(`desktop:${HOST_A}`)
  expect(fixture.values.get('chat-owner-v1:cli-after-clear')).toBe(`desktop:${HOST_A}`)

  fixture.move('other-chat', HOST_B)
  expect(await getPreferences($)).toEqual(DEFAULT_PREFERENCES)
  const other = await preferenceOwner($, 'other-chat')
  expect(other).toBe(`desktop:${HOST_B}`)
  await savePreference($, other, 'mode', 'full')
  fixture.move('other-chat-after-clear', HOST_B)
  expect((await getPreferences($)).model).toBe('kimi-k3.1-pro:cloud')
})

test('a new Desktop alias leaves no record under the process session ID', async () => {
  const fixture = desktop()
  const $ = fixture.engine
  fixture.move('cli-fresh', HOST_B)
  expect(await getPreferences($)).toEqual(DEFAULT_PREFERENCES)
  expect(fixture.values.get('chat-owner-v1:cli-fresh')).toBe(`desktop:${HOST_B}`)
  expect(fixture.values.has(`preferences:${encodeURIComponent(`desktop:${HOST_B}`)}`)).toBe(true)
  expect(fixture.values.has('preferences:cli-fresh')).toBe(false)
})

test('records left under aliased session IDs are dropped without changing any chat', async () => {
  const fixture = desktop()
  const $ = fixture.engine
  // An earlier version kept this chat's choices under its session ID.
  await loadPreferences($, 'cli-before-clear', chosen)
  await getPreferences($)
  fixture.values.set('preferences:cli-before-clear:model', { version: 1, value: 'first' })
  await loadPreferences($, 'terminal-chat', { ...chosen, model: 'first' })
  await forgetAliasedPreferences($)
  expect([...fixture.values.keys()].filter(key => key.startsWith('preferences:')))
    .toEqual([`preferences:${encodeURIComponent(`desktop:${HOST_A}`)}`, 'preferences:terminal-chat'])
  expect(await getPreferences($)).toEqual(chosen)
  fixture.move('terminal-chat', '', 'cli')
  expect((await getPreferences($)).model).toBe('first')
})

test('cleanup leaves recoverable records alone when an alias or its destination is damaged', async () => {
  const owner = `desktop:${HOST_A}`
  const target = `preferences:${encodeURIComponent(owner)}`
  for (const broken of ['alias', 'missing', 'base', 'field', 'unknown']) {
    const f = desktop()
    await loadPreferences(f.engine, 'cli-before-clear', chosen)
    f.values.set('preferences:cli-before-clear:model', { version: 1, value: 'custom' })
    f.values.set('chat-owner-v1:cli-before-clear', broken === 'alias' ? { owner } : owner)
    if (broken !== 'missing') await loadPreferences(f.engine, owner)
    if (broken === 'base') f.values.set(target, { version: 3, value: chosen })
    if (broken === 'field') f.values.set(`${target}:enabled`, { version: 1, value: 'yes' })
    if (broken === 'unknown') f.values.set('preferences:cli-before-clear:future', true)
    const before = [...f.values]
    await forgetAliasedPreferences(f.engine)
    expect([...f.values]).toEqual(before)
    if (broken === 'missing') expect(await getPreferences(f.engine)).toEqual({ ...chosen, model: 'custom' })
  }
})

test('cleanup retires old Desktop records in batches and resumes on subsequent starts', async () => {
  const f = desktop()
  const owner = `desktop:${HOST_A}`
  await loadPreferences(f.engine, owner, chosen)
  for (let i = 0; i < 12; i++) {
    await loadPreferences(f.engine, `old-${i}`, chosen)
    f.values.set(`chat-owner-v1:old-${i}`, owner)
  }
  const remaining = () => [...f.values.keys()].filter(key => key.startsWith('preferences:old-')).length
  await forgetAliasedPreferences(f.engine)
  expect(remaining()).toBe(4)
  await forgetAliasedPreferences(f.engine)
  expect(remaining()).toBe(0)
})

test('CLI resume follows the saved Desktop alias and updates the same choices', async () => {
  const fixture = desktop()
  const $ = fixture.engine
  await loadPreferences($, 'cli-before-clear', chosen)
  await getPreferences($)
  fixture.move('cli-before-clear', '', 'cli')
  const owner = await preferenceOwner($, 'cli-before-clear')
  expect(owner).toBe(`desktop:${HOST_A}`)
  await savePreference($, owner, 'enabled', false)
  fixture.move('cli-new-process')
  expect(await getPreferences($)).toEqual({ ...chosen, enabled: false })
})

test('a stale callback owner is never attached to the currently open Desktop chat', async () => {
  const fixture = desktop()
  const $ = fixture.engine
  await loadPreferences($, 'unmapped-old-cli', chosen)
  fixture.move('current-cli', HOST_B)
  const current = { ...DEFAULT_PREFERENCES, model: 'current-chat-model' }
  await loadPreferences($, 'current-cli', current)
  expect(await getPreferences($)).toEqual(current)
  const staleOwner = await preferenceOwner($, 'unmapped-old-cli')
  expect(staleOwner).toBe('unmapped-old-cli')
  await savePreference($, staleOwner, 'model', 'old-chat-edit')
  expect(fixture.values.has('chat-owner-v1:unmapped-old-cli')).toBe(false)
  expect(fixture.values.get('chat-owner-v1:current-cli')).toBe(`desktop:${HOST_B}`)
  expect(await getPreferences($)).toEqual(current)
  expect((await loadPreferences($, 'unmapped-old-cli')).model).toBe('old-chat-edit')
})

test('a damaged saved Desktop alias is rejected without replacing it', async () => {
  const fixture = desktop()
  const $ = fixture.engine
  const key = 'chat-owner-v1:cli-before-clear'
  fixture.values.set(key, { owner: `desktop:${HOST_A}` })
  let rejected = false
  try { await getPreferences($) } catch { rejected = true }
  expect(rejected).toBe(true)
  expect(fixture.values.get(key)).toEqual({ owner: `desktop:${HOST_A}` })
  expect(fixture.writes).toEqual([])
})


test('a new Desktop chat inherits the last saved model, mode, effort, and connection', async () => {
  const fixture = desktop()
  const $ = fixture.engine
  fixture.values.set('connection-v1', 'http://local-ollama:11434')
  const originalOwner = await preferenceOwner($, 'cli-before-clear')
  const setup = { ...DEFAULT_PREFERENCES, enabled: true, mode: 'subagent' as const, model: 'worker-model', subagentEffort: 'medium' as const }
  await savePreferences($, originalOwner, setup)
  fixture.move('new-chat-cli', HOST_B)
  expect(await getPreferences($)).toEqual(setup)
  expect(await getConnection($)).toEqual({ base: 'http://local-ollama:11434', key: '' })
  expect(fixture.values.get('chat-owner-v1:new-chat-cli')).toBe(`desktop:${HOST_B}`)
  await savePreference($, `desktop:${HOST_B}`, 'model', 'different-worker')
  fixture.move('cli-before-clear', HOST_A)
  expect(await getPreferences($)).toEqual(setup)
  expect(await getConnection($)).toEqual({ base: 'http://local-ollama:11434', key: '' })
})

test('branching a Desktop chat carries its pinned model into the new host session', async () => {
  const fixture = desktop()
  const $ = fixture.engine
  const owner = await preferenceOwner($, 'cli-before-clear')
  await savePreferences($, owner, chosen)
  fixture.move('branch-cli', HOST_B)
  expect(await copyChatPreferences($, 'cli-before-clear', 'branch-cli')).toEqual(chosen)
  expect(await getPreferences($)).toEqual(chosen)
})
