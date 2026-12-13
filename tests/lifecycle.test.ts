import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { getPreferences, preferenceOwner, prepareBranch } from '../hooks/runtime'
import { DEFAULT_PREFERENCES, forgetInheritedPreferences, loadPreferences, savePreference, savePreferences } from '../hooks/settings'

const HOST_A = 'local_11111111-1111-4111-8111-111111111111'
const HOST_B = 'local_22222222-2222-4222-8222-222222222222'

function desktop() {
  forgetInheritedPreferences()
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
    },
  } as EngineInterface
  return {
    engine, values, writes,
    move: (id: string, host = HOST_A, entry = 'claude-desktop') => { sessionId = id; hostId = host; entrypoint = entry },
  }
}

const chosen = { ...DEFAULT_PREFERENCES, enabled: true, mode: 'subagent' as const, model: 'second', subagentEffort: 'high' as const }

test('opening an untouched Desktop chat or replacing its process leaves the store empty', async () => {
  const f = desktop()
  expect(await getPreferences(f.engine)).toEqual(DEFAULT_PREFERENCES)
  f.move('cli-after-clear')
  expect(await getPreferences(f.engine)).toEqual(DEFAULT_PREFERENCES)
  expect(f.writes).toEqual([])
})

test('Desktop saves to the logical chat and a CLI resume follows that mapping', async () => {
  const f = desktop()
  const $ = f.engine
  const owner = await preferenceOwner($, 'cli-before-clear', true)
  await savePreferences($, owner, chosen)
  expect(f.values.get('chat-owner-v1:cli-before-clear')).toBe(`desktop:${HOST_A}`)
  expect(f.values.has('preferences:cli-before-clear')).toBe(false)
  await savePreference($, 'unrelated', 'model', 'different-default')
  const before = f.writes.length
  f.move('cli-after-clear')
  expect(await getPreferences($)).toEqual(chosen)
  f.move('other-chat', HOST_B)
  expect((await getPreferences($)).model).toBe('different-default')
  f.move('cli-before-clear', '', 'cli')
  expect(await getPreferences($)).toEqual(chosen)
  expect(f.writes).toHaveLength(before)
  await savePreference($, await preferenceOwner($, 'cli-before-clear'), 'enabled', false)
  f.move('cli-new-process')
  expect(await getPreferences($)).toEqual({ ...chosen, enabled: false })
})

test('a missing Desktop record can read existing CLI choices without rewriting them', async () => {
  const f = desktop()
  f.values.set('chat-owner-v1:cli-before-clear', `desktop:${HOST_A}`)
  f.values.set('preferences:cli-before-clear', { version: 2, value: chosen })
  expect(await getPreferences(f.engine)).toEqual(chosen)
  expect(f.writes).toEqual([])
})

test('a stale callback owner is never attached to the currently open Desktop chat', async () => {
  const fixture = desktop()
  const $ = fixture.engine
  fixture.values.set('preferences:unmapped-old-cli', { version: 2, value: chosen })
  fixture.move('current-cli', HOST_B)
  const current = { ...DEFAULT_PREFERENCES, model: 'current-chat-model' }
  fixture.values.set('preferences:current-cli', { version: 2, value: current })
  expect(await getPreferences($)).toEqual(current)
  const staleOwner = await preferenceOwner($, 'unmapped-old-cli')
  expect(staleOwner).toBe('unmapped-old-cli')
  await savePreference($, staleOwner, 'model', 'old-chat-edit')
  expect(fixture.values.has('chat-owner-v1:unmapped-old-cli')).toBe(false)
  expect(fixture.values.has('chat-owner-v1:current-cli')).toBe(false)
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

test('branching a Desktop chat carries its pinned model into the new host session', async () => {
  const fixture = desktop()
  const $ = fixture.engine
  const owner = await preferenceOwner($, 'cli-before-clear', true)
  await savePreferences($, owner, chosen)
  await savePreference($, 'unrelated', 'model', 'different-default')
  const before = fixture.writes.length
  const finish = await prepareBranch($, 'cli-before-clear')
  fixture.move('branch-cli', HOST_B)
  expect(await getPreferences($)).toEqual(chosen)
  finish()
  expect(await getPreferences($)).toEqual(chosen)
  expect(fixture.writes).toHaveLength(before)
})

test('a Desktop branch captures the unedited parent before the host ID changes', async () => {
  const f = desktop()
  const original = await getPreferences(f.engine)
  await savePreference(f.engine, 'unrelated', 'model', 'other-choice')
  const before = f.writes.length
  const finish = await prepareBranch(f.engine, 'cli-before-clear')
  f.move('child', HOST_B)
  expect(await getPreferences(f.engine)).toEqual(original)
  finish()
  expect(f.writes).toHaveLength(before)
})
