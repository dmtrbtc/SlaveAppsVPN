import test from 'node:test'
import assert from 'node:assert/strict'
import { createAndroidRoutePreview } from '../src/renderer/src/android/route-preview.ts'

const valid = { requestId: 'request_1', hostname: 'example.com' }

test('current Android bridge cannot prove an accepted generation: valid canonical request is UNKNOWN only', async () => {
  const adapter = createAndroidRoutePreview()
  for (const hostname of ['example.com', 'a.b.example.co.uk', 'xn--80aswg.xn--p1ai']) {
    const result = await adapter.preview({ ...valid, hostname })
    assert.deepEqual(result, { requestId: valid.requestId, kind: 'UNKNOWN', reason: 'native-evidence-unavailable' })
    assert.ok(Object.isFrozen(result))
    assert.deepEqual(Object.keys(result), ['requestId', 'kind', 'reason'])
  }
})

test('canonical-only request rejects raw URLs, credentials, paths, ports, IPs, case, controls and Unicode', async () => {
  const adapter = createAndroidRoutePreview()
  for (const hostname of ['', 'example.com.', 'EXAMPLE.com', 'https://example.com', 'https://secret:fixture@example.com/path',
    'example.com:443', 'example.com/path', 'example.com?fixture=x', 'example.com#fragment', '127.0.0.1', '0x7f.0x0.0x0.0x1',
    '::1', '[::1]', 'localhost', '*.example.com', '-foo.example.com', 'foo..com', 'foo.123', 'пример.рф', 'example.com\n',
    'example.com\u0000', `${'a'.repeat(64)}.com`, 123, null]) {
    assert.deepEqual(await adapter.preview({ ...valid, hostname }), { requestId: valid.requestId, kind: 'UNKNOWN', reason: 'invalid-host' })
  }
})

test('requestId is an opaque correlation token, never reflect invalid input', async () => {
  const adapter = createAndroidRoutePreview()
  for (const requestId of ['', 'bad id', 'bad\n', 'raw/secret', 'https://fixture', 'A'.repeat(129), 42, null, undefined]) {
    const result = await adapter.preview({ ...valid, requestId })
    assert.deepEqual(result, { requestId: '', kind: 'UNKNOWN', reason: 'payload-unverified' })
  }
})

test('supplied renderer claims cannot manufacture native context, ACK, hashes or route result', async () => {
  const adapter = createAndroidRoutePreview()
  for (const extra of [{ contextId: 'native' }, { snapshot: { provenance: 'native-accepted' } }, { configSha256: 'a'.repeat(64) },
    { activeProxy: 'fixture' }, { status: 'connected' }, { mode: 'rule' }, { kind: 'PREDICTED' }, { direction: 'direct' }, { restored: true }]) {
    assert.deepEqual(await adapter.preview({ ...valid, ...extra }), { requestId: valid.requestId, kind: 'UNKNOWN', reason: 'payload-unverified' })
  }
})

test('malformed object/accessors/prototype claims are rejected without reading getters', async () => {
  const adapter = createAndroidRoutePreview()
  let reads = 0
  const malicious = { requestId: 'fixture', get hostname() { reads++; return 'example.com' } }
  assert.deepEqual(await adapter.preview(malicious), { requestId: 'fixture', kind: 'UNKNOWN', reason: 'payload-unverified' })
  const maliciousId = { get requestId() { reads++; return 'fixture' }, hostname: 'example.com' }
  assert.deepEqual(await adapter.preview(maliciousId), { requestId: '', kind: 'UNKNOWN', reason: 'payload-unverified' })
  assert.equal(reads, 0)
  for (const input of [null, [], 42, 'raw', Object.create(valid), new Proxy({}, { getPrototypeOf() { throw Error('fixture') } })]) {
    assert.deepEqual(await adapter.preview(input), { requestId: '', kind: 'UNKNOWN', reason: 'payload-unverified' })
  }
})

test('rapid requests and invalidation stale the earlier ticket, never manufacture route proof', async () => {
  const adapter = createAndroidRoutePreview()
  const first = adapter.preview({ ...valid, requestId: 'first' })
  const second = adapter.preview({ ...valid, requestId: 'second', hostname: 'second.example' })
  assert.deepEqual(await first, { requestId: 'first', kind: 'UNKNOWN', reason: 'stale' })
  assert.deepEqual(await second, { requestId: 'second', kind: 'UNKNOWN', reason: 'native-evidence-unavailable' })
  const pending = adapter.preview({ ...valid, requestId: 'pending' })
  adapter.invalidate()
  assert.deepEqual(await pending, { requestId: 'pending', kind: 'UNKNOWN', reason: 'stale' })
  const earlier = adapter.preview({ ...valid, requestId: 'earlier' })
  const rejected = adapter.preview({ ...valid, requestId: 'rejected', hostname: 'bad/path' })
  assert.equal((await earlier).reason, 'stale')
  assert.equal((await rejected).reason, 'invalid-host')
})

test('adapter instances do not share tickets; same request ID does not imply same native generation', async () => {
  const a = createAndroidRoutePreview()
  const b = createAndroidRoutePreview()
  const pendingA = a.preview(valid)
  const pendingB = b.preview(valid)
  a.invalidate()
  assert.equal((await pendingA).reason, 'stale')
  assert.equal((await pendingB).reason, 'native-evidence-unavailable')
  const first = b.preview(valid)
  const second = b.preview(valid)
  assert.equal((await first).reason, 'stale')
  assert.equal((await second).reason, 'native-evidence-unavailable')
})

test('no network calls or mutation of provided request during preview', async () => {
  const adapter = createAndroidRoutePreview()
  const oldFetch = globalThis.fetch
  let fetchCalls = 0
  try {
    globalThis.fetch = (() => { fetchCalls++; throw Error('unexpected network') }) as typeof fetch
    const request = Object.freeze({ ...valid })
    const before = JSON.stringify(request)
    assert.equal((await adapter.preview(request)).kind, 'UNKNOWN')
    assert.equal(JSON.stringify(request), before)
    assert.equal(fetchCalls, 0)
  } finally { globalThis.fetch = oldFetch }
})
