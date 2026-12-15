import { expect, test } from 'claude-code/testing'
import { responseDiagnostic } from '../hooks/diagnostics'

test('error diagnostics retain JSON, plain text and proxy HTML', () => {
  for (const text of ['{"error":{"type":"invalid_request_error","message":"context length exceeded"}}', 'runner exited\nCUDA error', '<html>502 Bad Gateway</html>', '\u001b[31merror\u0000']) {
    expect(responseDiagnostic({ text })).toEqual({ requestId: null, responseBody: text })
  }
})

test('error diagnostics redact the configured key and common credential fields before truncation', () => {
  const apiKey = 'cloud-key-123'
  const text = JSON.stringify({ error: 'runner exited', detail: `Invalid token ${apiKey}`, authorization: 'Bearer header-token',
    nested: { 'X-API-Key': 'another-key', access_token: 'access-value', password: 'password-value', secret: 'escaped"value' } })
  const diagnostic = responseDiagnostic({ text }, apiKey)
  expect(diagnostic).toEqual({ requestId: null, responseBody: JSON.stringify({ error: 'runner exited', detail: 'Invalid token [REDACTED]', authorization: '[REDACTED]',
    nested: { 'X-API-Key': '[REDACTED]', access_token: '[REDACTED]', password: '[REDACTED]', secret: '[REDACTED]' } }) })
  expect(responseDiagnostic({ text: 'Authorization: Bearer header-token\nProxy-Authorization: Basic dXNlcjpwYXNz' })).toEqual({
    requestId: null,
    responseBody: 'Authorization: Bearer [REDACTED]\nProxy-Authorization: Basic [REDACTED]',
  })
  for (const escapedKey of ['key"with\\escapes', '\\secret']) {
    expect(responseDiagnostic({ text: JSON.stringify({ error: `Invalid key ${escapedKey}` }) }, escapedKey)).toEqual({ requestId: null, responseBody: '{"error":"Invalid key [REDACTED]"}' })
  }
})

test('long error bodies are bounded and credentials crossing the limit are redacted first', () => {
  const diagnostic = responseDiagnostic({ text: 'x'.repeat(4090) + 'cloud-key-at-cutoff' + 'tail'.repeat(2000) }, 'cloud-key-at-cutoff')
  expect(diagnostic).toEqual({ requestId: null, responseBody: 'x'.repeat(4090) + '[REDAC' })
  expect(responseDiagnostic({ text: 'x'.repeat(4096) })).toEqual({ requestId: null, responseBody: 'x'.repeat(4096) })
})

test('an empty response is distinguishable from a body held by the native streaming reader', () => {
  expect(responseDiagnostic({ text: '' })).toEqual({ requestId: null, responseBody: '' })
  expect(responseDiagnostic({ text: '', isStreaming: true })).toEqual({ requestId: null, responseBody: null })
  expect(responseDiagnostic({ text: 'available error', isStreaming: true })).toEqual({ requestId: null, responseBody: 'available error' })
})
