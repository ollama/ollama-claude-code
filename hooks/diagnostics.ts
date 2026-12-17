import type { HttpResponse } from 'claude-code'

// A server can echo sensitive content in an error body or header. Only keep a
// single bounded identifier, and discard it entirely if it contains our key.
export function safeRequestId(response: Pick<HttpResponse, 'headers'>, apiKey: string): string | undefined {
  try {
    const { headers } = response
    const names = Object.keys(headers).filter(name => name.toLowerCase() === 'x-request-id')
    if (names.length !== 1) return
    const id = headers[names[0]!]
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) return
    if (apiKey && id.includes(apiKey)) return
    return id
  } catch { /* Unavailable headers must not affect request delivery. */ }
}
