import { expect, test } from 'claude-code/testing'
import { safeRequestId } from '../hooks/diagnostics'

test('only a single request ID is read, regardless of header casing', () => {
  const headers = { 'x-Request-Id': 'req_0123-ABC', get authorization(): string { throw new Error('Unexpected header read') } }
  expect(safeRequestId({ headers }, '')).toBe('req_0123-ABC')
  expect(safeRequestId({ headers: { 'X-Request-ID': 'a'.repeat(128) } }, '')).toBe('a'.repeat(128))
  expect(safeRequestId({ headers: {} }, '')).toBeUndefined()
  expect(safeRequestId({ headers: { 'X-Request-ID': 'first', 'x-request-id': 'second' } }, '')).toBeUndefined()
})

test('discard malformed request IDs and echoed credentials instead of logging any part of them', () => {
  for (const id of ['', 'a'.repeat(129), 'req\r\nforged', 'req\n', 'req\u001b[31m', 'req\u2028line', 'first,second',
    '{"error":"private"}', 'Bearer token', 'cloud-key', 'req-cloud-key-suffix']) {
    expect(safeRequestId({ headers: { 'X-Request-ID': id } }, 'cloud-key')).toBeUndefined()
  }
})
