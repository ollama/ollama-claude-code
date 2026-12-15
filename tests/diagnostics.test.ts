import { expect, test } from 'claude-code/testing'
import { redactResponseBody } from '../hooks/diagnostics'

test('error diagnostics retain JSON, plain text and proxy HTML', () => {
  for (const text of ['{"error":{"type":"invalid_request_error","message":"context length exceeded"}}', 'runner exited\nCUDA error', '<html>502 Bad Gateway</html>', '\u001b[31merror\u0000']) {
    expect(redactResponseBody({ text })).toBe(text)
  }
})

test('error diagnostics redact the configured key and common credential fields', () => {
  const apiKey = 'cloud-key-123'
  const text = JSON.stringify({ error: 'runner exited', detail: `Invalid token ${apiKey}`, authorization: 'Bearer header-token',
    nested: { 'X-API-Key': 'another-key', access_token: 'access-value', password: 'password-value', secret: 'escaped"value' } })
  expect(redactResponseBody({ text }, apiKey)).toBe(JSON.stringify({ error: 'runner exited', detail: 'Invalid token [REDACTED]', authorization: '[REDACTED]',
    nested: { 'X-API-Key': '[REDACTED]', access_token: '[REDACTED]', password: '[REDACTED]', secret: '[REDACTED]' } }))
  expect(redactResponseBody({ text: 'Authorization: Bearer header-token\nProxy-Authorization: Basic dXNlcjpwYXNz' }))
    .toBe('Authorization: Bearer [REDACTED]\nProxy-Authorization: Basic [REDACTED]')
  for (const escapedKey of ['key"with\\escapes', '\\secret']) {
    expect(redactResponseBody({ text: JSON.stringify({ error: `Invalid key ${escapedKey}` }) }, escapedKey)).toBe('{"error":"Invalid key [REDACTED]"}')
  }
})

test('long error bodies are redacted in full before logging', () => {
  for (const tail of ['tail'.repeat(2000), '\n\\"\u0000'.repeat(3000), '😀'.repeat(6001)]) {
    expect(redactResponseBody({ text: 'x'.repeat(4090) + 'cloud-key' + tail }, 'cloud-key')).toBe('x'.repeat(4090) + '[REDACTED]' + tail)
  }
})

test('an empty response is distinguishable from a body held by the native streaming reader', () => {
  expect(redactResponseBody({ text: '' })).toBe('')
  expect(redactResponseBody({ text: '', isStreaming: true })).toBe(null)
  expect(redactResponseBody({ text: 'available error', isStreaming: true })).toBe('available error')
})
