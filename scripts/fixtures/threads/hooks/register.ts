import type { Register } from 'claude-code'

// A local gateway can receive the prompt and tools on every request.
// Exercise Desktop's other wire format before the packaged mod sees it.
export const register: Register = on => {
  on('http.fetch', (_, e, next) => {
    if (next.origin.plugin !== 'engine' || !/^http:\/\/127\.0\.0\.1:\d+\/native\/v1\/messages\b/.test(e.url) ||
        typeof e.init?.body !== 'string') return next(e)
    const body = JSON.parse(e.init.body)
    if (body.thread?.type !== 'continue') return next(e)
    delete body.system
    delete body.tools
    return next({ ...e, init: { ...e.init, body: JSON.stringify(body) } })
  })
}
