import type { HttpResponse } from 'claude-code'

// Debug-only response data. Redaction is best effort: a server can echo other
// sensitive content in its error text. Never pass request data here.
export function redactResponseBody(response: Pick<HttpResponse, 'text' | 'isStreaming'> | undefined, apiKey = '') {
  // Native HTTP hooks normally expose only headers, including on HTTP errors.
  // Do not replay the request or consume its stream just to obtain a body.
  if (!response || response.isStreaming && !response.text) return null
  let body = response.text
  if (apiKey) body = body.replaceAll(JSON.stringify(apiKey).slice(1, -1), '[REDACTED]').replaceAll(apiKey, '[REDACTED]')
  return body
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/gi, '$1 [REDACTED]')
    .replace(/("(?:authorization|proxy-authorization|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)"\s*:\s*)"(?:\\.|[^"\\])*"/gi, '$1"[REDACTED]"')
}
