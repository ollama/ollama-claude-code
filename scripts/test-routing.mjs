// Drive the packaged mod through Claude Code. Both providers are local fixtures.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { gunzipSync } from 'node:zlib'

const home = await mkdtemp(join(tmpdir(), 'ollama-routing-'))
const requests = []
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (req.url === '/api/show') return res.end('{"capabilities":["tools"]}')
  if (!req.url.split('?')[0].endsWith('/v1/messages')) return res.writeHead(404).end('{}')
  const bytes = Buffer.concat(chunks)
  const body = JSON.parse(req.headers['content-encoding'] === 'gzip' ? gunzipSync(bytes) : bytes)
  const native = req.url.startsWith('/native/')
  requests.push(native ? 'Claude' : body.model)
  if (!native) {
    assert.equal(req.headers['x-api-key'], undefined)
    assert.equal(req.headers.authorization, undefined)
    assert.equal(body.thread, undefined)
  }
  const delegate = JSON.stringify(body.messages.at(-1)).includes('delegate-once')
  const block = delegate ? { type: 'tool_use', id: 'toolu_test', name: 'Agent', input: {} } : { type: 'text', text: '' }
  const delta = delegate
    ? { type: 'input_json_delta', partial_json: JSON.stringify({ subagent_type: 'general-purpose', description: 'Test', prompt: 'child', run_in_background: false }) }
    : { type: 'text_delta', text: 'ok' }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (type, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  send('message_start', { message: { id: 'msg_' + requests.length, type: 'message', role: 'assistant', model: body.model,
    content: [], usage: { input_tokens: 10, output_tokens: 0 } } })
  send('content_block_start', { index: 0, content_block: block })
  send('content_block_delta', { index: 0, delta })
  send('content_block_stop', { index: 0 })
  send('message_delta', { delta: { stop_reason: delegate ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } })
  send('message_stop')
  res.end()
})

async function chat(prompts, { resume, parent, side } = {}) {
  const url = 'http://127.0.0.1:' + server.address().port
  const child = spawn('claude', ['-p', '--plugin-dir', resolve('dist/ollama'), '--verbose', '--strict-mcp-config',
    '--setting-sources', 'user', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--tools', 'Agent', '--allowedTools', 'Agent', '--max-turns', '4', ...(resume ? ['--resume', resume] : [])], {
    cwd: home, timeout: 30000, stdio: ['pipe', 'pipe', 'inherit'],
    env: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_TETHER_LIVE: '1',
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
      CLAUDE_CODE_HOST_SESSION_ID: 'local_' + crypto.randomUUID(), CLAUDE_CODE_SIDE_CHAT: side ? '1' : undefined,
      CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS: parent,
      ANTHROPIC_BASE_URL: url + '/native', ANTHROPIC_API_KEY: 'fixture', OLLAMA_HOST: url },
  })
  const done = once(child, 'close')
  const submit = text => child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text },
    session_id: '', parent_tool_use_id: null }) + '\n')
  let index = 0, session
  submit(prompts[index])
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const event = JSON.parse(line)
      if (event.type !== 'result') continue
      assert.equal(event.subtype, 'success', event.result)
      if (prompts[index] === '/compact') assert.doesNotMatch(event.result, /Error during compaction/)
      if (!prompts[index].startsWith('/')) assert.equal(event.result, 'ok', prompts[index])
      session = event.session_id
      if (++index === prompts.length) child.stdin.end()
      else submit(prompts[index])
    }
    assert.equal((await done)[0], 0)
    assert.equal(index, prompts.length)
    return session
  } finally {
    if (child.exitCode === null) child.kill()
    await done
  }
}

try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const parent = await chat(['/ollama off', 'one', '/reload-plugins', 'two', '/ollama model test:cloud',
    '/ollama subagent', 'delegate-once', '/ollama full', 'three', '/ollama off', 'four'])
  assert.deepEqual(requests, ['Claude', 'Claude', 'Claude', 'test:cloud', 'Claude', 'test:cloud', 'Claude'])

  // Desktop resumes a copy of the transcript for both forks and side chats.
  const projects = join(home, '.claude', 'projects')
  const file = (await readdir(projects, { recursive: true })).find(path => path.endsWith(parent + '.jsonl'))
  assert.ok(file, 'Claude did not create the parent transcript')
  const transcript = await readFile(join(projects, file), 'utf8')
  async function copy() {
    const id = crypto.randomUUID()
    await writeFile(join(projects, dirname(file), id + '.jsonl'), transcript.replaceAll(parent, id))
    return id
  }
  await chat(['/ollama full']) // Change the default in an unrelated chat.
  requests.length = 0
  // After /clear the saved choice may belong to an earlier CLI ID.
  await chat(['/compact'], { resume: await copy(), parent: `${crypto.randomUUID()},${parent},unknown` })
  assert.deepEqual([...new Set(requests)], ['Claude'])
  requests.length = 0
  // Without a parent ID a side chat starts Off, even when new chats use Full.
  await chat(['side', '/ollama model side:cloud', '/ollama full', 'switch'], { resume: await copy(), side: true })
  assert.deepEqual(requests, ['Claude', 'side:cloud'])
  console.log('CLI routing passed')
} finally {
  server.close()
  await rm(home, { recursive: true, force: true })
}
