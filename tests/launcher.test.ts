import { expect, test } from 'claude-code/testing'

for (const [name, host, provider] of [
  ['default server', undefined, 'http://127.0.0.1:11434'],
  ['custom server', 'https://ollama.example:9443/ollama', 'https://ollama.example:9443/ollama'],
] as const) {
  test(`the Ollama launcher owns the session when using its ${name}`, async ($, on) => {
    const env: Record<string, string | undefined> = {
      CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1', OLLAMA_HOST: host, ANTHROPIC_BASE_URL: provider,
    }
    const effects: string[] = []
    on('env.get', (_, e) => ({ value: env[e.name] }))
    on('store.get', (_, e) => { effects.push(e.key); return { value: undefined } })
    on('store.set', (_, e) => { effects.push(e.key); return { value: undefined } })
    on('command.register', (_, e, next) => { effects.push(e.name); return next(e) })
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('command.run', { command: 'ollama' }, () => ({ text: 'host command handler' }))
    let context: readonly string[] | undefined
    on('prompt.submit', (_, e) => { context = e.context; return { text: e.text } })
    on('http.fetch', (_, e) => {
      effects.push(e.url)
      return { value: { ok: true, status: 200, text: 'launcher response', headers: {} } }
    })

    await $.session.start({ cwd: '/project', surface: 'terminal', isInteractive: true })
    expect((await $.command.run({ command: 'ollama', args: 'full', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })).text).toBe('host command handler')
    await $.prompt.submit({ text: 'hello', wait: false, origin: { kind: 'composer' }, context: ['launcher context'] })
    expect(context).toEqual(['launcher context'])
    const ui = await $.ui.mount({ plugin: 'ollama', component: 'AbovePrompt', surface: 'terminal', requestId: 'launcher',
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 80, scroll: { offset: 0, bodyRows: 20 }, view: {} } })
    expect(await ui.find({ key: 'compact-mode' })).toBeUndefined()
    await ui.unmount()
    expect(effects).toEqual([])
  })
}

test('a different host-managed provider can still use the mod', async ($, on) => {
  on('env.get', (_, e) => ({ value: e.name === 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST' ? '1'
    : e.name === 'ANTHROPIC_BASE_URL' ? 'https://provider.example' : undefined }))
  on('session.id', () => ({ value: 'provider-chat' }))
  on('store.get', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const registered: string[] = []
  on('command.register', (_, e) => {
    registered.push(e.name)
    return { value: { command: e.name } }
  })
  await $.session.start({ cwd: '/project', surface: 'terminal', isInteractive: true })
  expect(registered).toEqual(['ollama'])
})
