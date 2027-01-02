import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import type {
  FreshHttpsTransport, ObservationApp, ObservationBinding, ObservationEvidence,
  ObservationFixtureInput, ObservationRouteAction, ObservationUnknownReason,
} from '../src/observation/routeObservationFixture'
const require = createRequire(import.meta.url)
const api = require('../dist/cjs/index.js')
const { evaluateRouteObservationFixture: evaluateSnapshot, createRouteObservationFixtureSnapshot: createSnapshot } =
  api as typeof import('../src/observation/routeObservationFixture')

// Test-only trusted producer for ordinary synthetic fixtures. Clone before
// freezing so mutation tests can construct the next independent attempt.
// Adversarial raw fixtures below deliberately bypass this producer.
function freezeFixture(value: unknown): unknown {
  if (value && typeof value === 'object') {
    for (const key of Reflect.ownKeys(value)) {
      const field = Object.getOwnPropertyDescriptor(value, key)
      if (field && 'value' in field) freezeFixture(field.value)
    }
    Object.freeze(value)
  }
  return value
}
function evaluate(input: unknown) {
  return evaluateSnapshot(createSnapshot(freezeFixture(structuredClone(input))))
}
const RAW_UNKNOWN = Object.freeze({ requestId: '', kind: 'UNKNOWN', reason: 'snapshot-unverified' })
function expectRawRejected(input: unknown): void {
  assert.deepEqual(evaluateSnapshot(input), RAW_UNKNOWN)
  assert.equal(createSnapshot(input), null)
}

const token = '0123456789abcdef0123456789abcdef'
const otherToken = 'fedcba9876543210fedcba9876543210'
const requestId = 'fixture-request-1'
function app(platform: 'windows' | 'android'): ObservationApp {
  return platform === 'windows'
    ? { provenance: 'native-os-admission', admission: 'engine-admitted', platform, contextId: 'native-app-1', pid: 1234, processCreationId: 'creation-1' }
    : { provenance: 'native-os-admission', admission: 'engine-admitted', platform, contextId: 'native-app-1', uid: 10123 }
}
function binding(platform: 'windows' | 'android' = 'windows'): ObservationBinding {
  return { requestId, nonce: token, flowId: 'native-flow-1', streamId: 'fresh-stream-1', host: 'route-observation.test', port: 443,
    stamp: { instanceId: 'native-engine-1', generation: 1, configSha256: 'a'.repeat(64), rulesSha256: 'b'.repeat(64), selectorSha256: 'c'.repeat(64),
      routingRevision: 1, dnsRevision: 1, providerRevision: 1, admissionRevision: 1, selectionRevision: 1 },
    networkEpoch: 1, app: app(platform) }
}
function transport(): FreshHttpsTransport {
  return { protocol: 'https-tcp', fresh: true, redirects: 0, retries: 0, reused: false, multiplexed: false, quic: false }
}
function eventBase(base: ObservationBinding, eventId: string, at: number) {
  return { eventId, at, binding: structuredClone(base) }
}
function fixture(action: ObservationRouteAction = 'direct', platform: 'windows' | 'android' = 'windows'): ObservationFixtureInput {
  const b = binding(platform)
  const evidence: ObservationEvidence[] = [
    { ...eventBase(b, 'engine-1', 110), kind: 'engine-decision', source: 'native-engine', action, match: 'rule', ruleIndex: 3 },
  ]
  if (action === 'reject') {
    evidence.push(
      { ...eventBase(b, 'reject-1', 120), kind: 'native-reject', source: 'native-engine', terminal: true, rejectId: 'linked-reject-1' },
      { ...eventBase(b, 'closure-1', 130), kind: 'client-closed', source: 'fixture-client', linkedRejectId: 'linked-reject-1', noHttpsResponse: true },
    )
  } else {
    evidence.push(
      action === 'direct'
        ? { ...eventBase(b, 'egress-1', 120), kind: 'direct-egress', source: 'native-direct-observer', positive: true }
        : { ...eventBase(b, 'egress-1', 120), kind: 'proxy-forwarded', source: 'native-proxy-observer', positive: true },
      { ...eventBase(b, 'server-1', 130), kind: 'server-accepted', source: 'fixture-server', acceptedNonce: token },
      { ...eventBase(b, 'response-1', 140), kind: 'client-https-response', source: 'fixture-client', tlsVerified: true, status: 200, echoNonce: token },
    )
  }
  return {
    attempt: { provenance: 'fixture-opened', acceptance: 'native-accepted', kernel: 'mihomo', routingMode: 'rule', nonceUse: 'fresh-single-use',
      binding: structuredClone(b), openedAt: 100, deadline: 1000, transport: transport() },
    completion: { provenance: 'fixture-sealed', complete: true, binding: structuredClone(b),
      current: { provenance: 'native-current', kernel: 'mihomo', routingMode: 'rule', status: 'running', transitioning: false, desiredMatchesApplied: true,
        stamp: structuredClone(b.stamp), networkEpoch: b.networkEpoch, app: structuredClone(b.app) },
      closedAt: 150, now: 160, transport: transport(), evidence },
  }
}
function expectUnknown(input: unknown, reason: ObservationUnknownReason, id = requestId): void {
  assert.deepEqual(evaluate(input), { requestId: id, kind: 'UNKNOWN', reason })
}
function expectObserved(input: unknown, action: ObservationRouteAction): void {
  assert.deepEqual(evaluate(input), { requestId, kind: 'OBSERVED', basis: 'correlated-fixture-evidence',
    action, match: 'rule', ruleIndex: 3 })
}
function replaceEvidence(f: ObservationFixtureInput, evidence: ObservationEvidence[]): void { f.completion.evidence = evidence }
function append(f: ObservationFixtureInput, evidence: ObservationEvidence): void {
  replaceEvidence(f, [...f.completion.evidence, evidence])
}
function eventOf(f: ObservationFixtureInput, kind: ObservationEvidence['kind']): ObservationEvidence {
  const evidence = f.completion.evidence.find(e => e.kind === kind)
  assert.ok(evidence)
  return evidence
}

test('no native accepted generation cannot become observed', () => {
  const f = fixture()
  Object.assign(f.attempt, { acceptance: 'compiled-only' })
  expectUnknown(f, 'not-applied')
})
test('missing accepted stamp hash cannot become observed', () => {
  const f = fixture()
  delete (f.attempt.binding.stamp as Partial<ObservationBinding['stamp']>).configSha256
  expectUnknown(f, 'not-applied')
})
test('P1 predicts proxy while independent P3 fixture observes direct', () => {
  const prediction = api.predictMihomoRoute({ hostname: 'route-observation.test',
    orderedRules: ['DOMAIN,route-observation.test,SLAVE-SELECT', 'MATCH,DIRECT'],
    context: { kernel: 'mihomo', routingMode: 'rule', rulesStatus: 'available', trafficScope: 'engine-admitted', proxyGroupVerified: true } })
  assert.equal(prediction.kind, 'PREDICTED')
  assert.equal(prediction.action, 'proxy')
  expectObserved(fixture('direct'), 'direct')
})
for (const platform of ['windows', 'android'] as const) {
  for (const action of ['direct', 'proxy', 'reject'] as const) {
    test(platform + ' complete correlated synthetic ' + action, () => expectObserved(fixture(action, platform), action))
  }
}
test('explicit default engine decision is supported without rule index', () => {
  const f = fixture()
  const e = f.completion.evidence[0]!
  replaceEvidence(f, [{ ...eventBase(e.binding, e.eventId, e.at), kind: 'engine-decision', source: 'native-engine',
    action: 'direct', match: 'explicit-default' }, ...f.completion.evidence.slice(1)])
  assert.deepEqual(evaluate(f), { requestId, kind: 'OBSERVED', basis: 'correlated-fixture-evidence', action: 'direct', match: 'explicit-default' })
})
for (const [action, kind] of [
  ['direct', 'engine-decision'], ['direct', 'direct-egress'], ['direct', 'server-accepted'], ['direct', 'client-https-response'],
  ['proxy', 'proxy-forwarded'], ['proxy', 'client-https-response'],
  ['reject', 'engine-decision'], ['reject', 'native-reject'], ['reject', 'client-closed'],
] as const) {
  test(action + ' without ' + kind + ' remains unknown', () => {
    const f = fixture(action)
    replaceEvidence(f, f.completion.evidence.filter(e => e.kind !== kind))
    expectUnknown(f, 'missing-positive-evidence')
  })
}
test('HTTPS success alone is not evidence of route', () => {
  const f = fixture()
  replaceEvidence(f, [eventOf(f, 'client-https-response')])
  expectUnknown(f, 'missing-positive-evidence')
})
test('selected proxy with neither forwarding nor TLS is not observed', () => {
  const f = fixture('proxy')
  replaceEvidence(f, [eventOf(f, 'engine-decision')])
  expectUnknown(f, 'missing-positive-evidence')
})
for (const failure of ['timeout', 'reset', 'tls', 'cancelled', 'redirect', 'retry', 'reuse', 'quic', 'multiplex'] as const) {
  test(failure + ' alone never proves native reject', () => {
    const f = fixture('reject')
    replaceEvidence(f, [{ ...eventBase(f.attempt.binding, 'fail-1', 145), kind: 'degraded', source: 'fixture-client', failure }])
    expectUnknown(f, 'degraded-evidence')
  })
  test(failure + ' degrades even otherwise positive evidence', () => {
    const f = fixture('proxy')
    append(f, { ...eventBase(f.attempt.binding, 'fail-1', 145), kind: 'degraded', source: 'fixture-client', failure })
    expectUnknown(f, 'degraded-evidence')
    replaceEvidence(f, [...f.completion.evidence].reverse())
    expectUnknown(f, 'degraded-evidence')
  })
}
test('server nonce mismatch cannot bind success', () => {
  const f = fixture()
  Object.assign(eventOf(f, 'server-accepted'), { acceptedNonce: otherToken })
  expectUnknown(f, 'ambiguous-evidence')
})
test('client response echoed wrong nonce cannot bind success', () => {
  const f = fixture()
  Object.assign(eventOf(f, 'client-https-response'), { echoNonce: otherToken })
  expectUnknown(f, 'ambiguous-evidence')
})
test('client TLS not verified is degraded, even positive engine and server', () => {
  const f = fixture()
  Object.assign(eventOf(f, 'client-https-response'), { tlsVerified: false })
  expectUnknown(f, 'degraded-evidence')
})
test('client redirect HTTP status is degraded', () => {
  const f = fixture()
  Object.assign(eventOf(f, 'client-https-response'), { status: 302 })
  expectUnknown(f, 'degraded-evidence')
})
test('native engine selected but no explicit terminal reject', () => {
  const f = fixture('reject')
  Object.assign(eventOf(f, 'native-reject'), { terminal: false })
  expectUnknown(f, 'invalid-evidence')
})
test('native reject and client closure must link the exact reject ID', () => {
  const f = fixture('reject')
  Object.assign(eventOf(f, 'client-closed'), { linkedRejectId: 'different-reject' })
  expectUnknown(f, 'ambiguous-evidence')
})
test('client close reports HTTPS already received, cannot claim reject', () => {
  const f = fixture('reject')
  Object.assign(eventOf(f, 'client-closed'), { noHttpsResponse: false })
  expectUnknown(f, 'invalid-evidence')
})

test('concurrent same-host foreign attempt cannot affect matching flow', () => {
  const f = fixture('direct')
  const other = fixture('proxy')
  for (const e of other.completion.evidence) {
    e.binding.requestId = 'fixture-request-2'
    e.binding.nonce = otherToken
    e.binding.flowId = 'other-native-flow'
    if (e.kind === 'server-accepted') e.acceptedNonce = otherToken
    if (e.kind === 'client-https-response') e.echoNonce = otherToken
  }
  replaceEvidence(f, [...other.completion.evidence, ...f.completion.evidence])
  expectObserved(f, 'direct')
})
test('only foreign complete evidence does not establish current flow', () => {
  const f = fixture()
  for (const e of f.completion.evidence) {
    e.binding.requestId = 'foreign'; e.binding.nonce = otherToken; e.binding.flowId = 'foreign-flow'
    if (e.kind === 'server-accepted') e.acceptedNonce = otherToken
    if (e.kind === 'client-https-response') e.echoNonce = otherToken
  }
  expectUnknown(f, 'missing-positive-evidence')
})
for (const [key, value] of [['nonce', otherToken], ['requestId', 'replay-request'], ['flowId', 'other-flow'], ['streamId', 'other-stream']] as const) {
  test('partial identity/replay/multiplex mismatch: ' + key, () => {
    const f = fixture()
    eventOf(f, 'client-https-response').binding[key] = value
    expectUnknown(f, 'ambiguous-evidence')
  })
}
test('nonce registry not fresh/single use cannot observe', () => {
  const f = fixture()
  Object.assign(f.attempt, { nonceUse: 'replayed' })
  expectUnknown(f, 'ambiguous-evidence')
})
test('wrong Windows PID cannot observe another app', () => {
  const f = fixture()
  Object.assign(eventOf(f, 'direct-egress').binding.app, { pid: 4321 })
  expectUnknown(f, 'app-context')
})
test('same Windows PID with replacement creation identity cannot observe', () => {
  const f = fixture()
  Object.assign(f.completion.current.app, { processCreationId: 'creation-2' })
  expectUnknown(f, 'app-context')
})
test('wrong Android UID cannot observe', () => {
  const f = fixture('proxy', 'android')
  Object.assign(eventOf(f, 'proxy-forwarded').binding.app, { uid: 10124 })
  expectUnknown(f, 'app-context')
})
test('native app bypasses tunnel, not admitted', () => {
  const f = fixture()
  Object.assign(f.attempt.binding.app, { admission: 'excluded' })
  expectUnknown(f, 'app-context')
})
for (const key of ['generation', 'routingRevision', 'dnsRevision', 'providerRevision', 'admissionRevision', 'selectionRevision'] as const) {
  test('current accepted stamp changed: ' + key, () => {
    const f = fixture()
    f.completion.current.stamp[key]++
    expectUnknown(f, 'stale')
  })
}
test('replacement native engine same generation is stale', () => {
  const f = fixture()
  f.completion.current.stamp.instanceId = 'native-engine-2'
  expectUnknown(f, 'stale')
})
test('current effective SHA changed at same generation', () => {
  const f = fixture()
  f.completion.current.stamp.configSha256 = 'f'.repeat(64)
  expectUnknown(f, 'stale')
})
test('different kernel cannot claim fixture observation', () => {
  const f = fixture()
  Object.assign(f.attempt, { kernel: 'singbox' })
  expectUnknown(f, 'not-applied')
})
test('actual routing mode not rule stale', () => {
  const f = fixture()
  Object.assign(f.completion.current, { routingMode: 'global' })
  expectUnknown(f, 'stale')
})
test('network epoch changed since open', () => {
  const f = fixture()
  f.completion.current.networkEpoch++
  expectUnknown(f, 'stale')
})
for (const change of ['generation', 'instance', 'network', 'tunnel', 'app'] as const) {
  test('lifecycle changed then returned to identical final metadata: ' + change, () => {
    const f = fixture()
    append(f, { ...eventBase(f.attempt.binding, 'invalidated-1', 145), kind: 'invalidated', source: 'native-lifecycle', change })
    expectUnknown(f, 'stale')
    replaceEvidence(f, [...f.completion.evidence].reverse())
    expectUnknown(f, 'stale')
  })
}
test('correlated engine evidence from previous generation is stale', () => {
  const f = fixture()
  eventOf(f, 'engine-decision').binding.stamp.generation++
  expectUnknown(f, 'stale')
})
test('correlated egress evidence from different network epoch is stale', () => {
  const f = fixture()
  eventOf(f, 'direct-egress').binding.networkEpoch++
  expectUnknown(f, 'stale')
})

function* permutations<T>(values: readonly T[]): Generator<T[]> {
  if (!values.length) { yield []; return }
  for (let i = 0; i < values.length; i++) {
    for (const tail of permutations([...values.slice(0, i), ...values.slice(i + 1)])) yield [values[i]!, ...tail]
  }
}
test('positive evidence observed independently of arrival order', () => {
  const f = fixture('proxy')
  for (const order of permutations(f.completion.evidence)) {
    replaceEvidence(f, order)
    expectObserved(f, 'proxy')
  }
})
test('linked native reject/closure observed independently of arrival order', () => {
  const f = fixture('reject')
  for (const order of permutations(f.completion.evidence)) {
    replaceEvidence(f, order)
    expectObserved(f, 'reject')
  }
})
for (const conflict of ['both-egress', 'reject-and-forward', 'reject-and-response', 'contradictory-engine'] as const) {
  test('contradictory ' + conflict + ' UNKNOWN in EVERY arrival permutation', () => {
    const f = fixture('direct')
    const b = f.attempt.binding
    if (conflict === 'both-egress') append(f, { ...eventBase(b, 'proxy-2', 145), kind: 'proxy-forwarded', source: 'native-proxy-observer', positive: true })
    else if (conflict === 'reject-and-forward') append(f, { ...eventBase(b, 'reject-2', 145), kind: 'native-reject', source: 'native-engine', terminal: true, rejectId: 'reject-2' })
    else if (conflict === 'reject-and-response') append(f, { ...eventBase(b, 'close-2', 145), kind: 'client-closed', source: 'fixture-client', linkedRejectId: 'reject-2', noHttpsResponse: true })
    else append(f, { ...eventBase(b, 'decision-2', 145), kind: 'engine-decision', source: 'native-engine', action: 'proxy', match: 'explicit-default' })
    for (const order of permutations(f.completion.evidence)) {
      replaceEvidence(f, order)
      expectUnknown(f, 'contradictory-evidence')
    }
  })
}
test('exact idempotent evidence duplicate allowed; no extra role', () => {
  const f = fixture()
  append(f, structuredClone(eventOf(f, 'server-accepted')))
  expectObserved(f, 'direct')
})
test('same event ID changed timestamp ambiguous in either order', () => {
  const f = fixture()
  append(f, { ...eventOf(f, 'server-accepted'), at: 145 })
  expectUnknown(f, 'ambiguous-evidence')
  replaceEvidence(f, [...f.completion.evidence].reverse())
  expectUnknown(f, 'ambiguous-evidence')
})
test('distinct server accept receipt indicates ambiguous reuse', () => {
  const f = fixture()
  append(f, { ...eventOf(f, 'server-accepted'), eventId: 'server-2' })
  expectUnknown(f, 'ambiguous-evidence')
})
test('late duplicate cannot revive or improve sealed attempt', () => {
  const f = fixture()
  append(f, { ...eventOf(f, 'server-accepted'), at: 151 })
  expectUnknown(f, 'expired')
})
test('foreign event with unrelated late timestamp ignored', () => {
  const f = fixture()
  const foreign = structuredClone(eventOf(f, 'server-accepted'))
  foreign.binding.requestId = 'foreign'
  foreign.binding.nonce = otherToken
  foreign.binding.flowId = 'foreign-flow'
  if (foreign.kind === 'server-accepted') foreign.acceptedNonce = otherToken
  foreign.at = 99999
  append(f, foreign)
  expectObserved(f, 'direct')
})
test('no complete terminal evidence cannot observe', () => {
  const f = fixture()
  Object.assign(f.completion, { complete: false })
  expectUnknown(f, 'incomplete-evidence')
})
test('deadline elapsed before completion evaluation', () => {
  const f = fixture()
  f.completion.now = f.attempt.deadline + 1
  expectUnknown(f, 'expired')
})
test('client event before attempt opened is expired', () => {
  const f = fixture()
  eventOf(f, 'client-https-response').at = 99
  expectUnknown(f, 'expired')
})
test('attempt deadline exceeds 15s maximum', () => {
  const f = fixture()
  f.attempt.deadline = 15101
  expectUnknown(f, 'invalid-attempt')
})
test('non-fixture host/port never allowed by MVP', () => {
  const f = fixture()
  Object.assign(f.attempt.binding, { host: 'external.example', port: 8443 })
  expectUnknown(f, 'invalid-attempt')
})
for (const change of [{ redirects: 1 }, { retries: 1 }, { reused: true }, { multiplexed: true }, { quic: true }, { fresh: false }]) {
  test('transport degradation at seal: ' + JSON.stringify(change), () => {
    const f = fixture()
    Object.assign(f.completion.transport, change)
    expectUnknown(f, 'degraded-evidence')
  })
}
test('oversize evidence array fails closed', () => {
  const f = fixture()
  replaceEvidence(f, Array(129).fill(f.completion.evidence[0]))
  assert.deepEqual(evaluate(f), RAW_UNKNOWN)
})
test('raw payload extras rejected and no private data leaked', () => {
  const f = fixture()
  Object.assign(eventOf(f, 'client-https-response'), { header: 'private-secret', body: 'private-body' })
  const result = evaluate(f)
  assert.deepEqual(result, { requestId, kind: 'UNKNOWN', reason: 'invalid-evidence' })
  assert.ok(!JSON.stringify(result).includes('private'))
})
test('own getter on evidence field never invoked', () => {
  const f = fixture()
  let calls = 0
  Object.defineProperty(eventOf(f, 'direct-egress'), 'positive', { get() { calls++; return true } })
  expectRawRejected(f)
  assert.equal(createSnapshot(freezeFixture(f)), null)
  assert.equal(calls, 0)
})
test('own getter on evidence array index never invoked', () => {
  const f = fixture()
  let calls = 0
  const e = f.completion.evidence[0]
  Object.defineProperty(f.completion.evidence, '0', { get() { calls++; return e } })
  expectRawRejected(f)
  assert.equal(createSnapshot(freezeFixture(f)), null)
  assert.equal(calls, 0)
})
test('evidence array custom iterator/toJSON cannot mint owned immutable fixture', () => {
  const f = fixture()
  Object.defineProperty(f.completion.evidence, Symbol.iterator, { value() { throw Error('iterator') } })
  Object.defineProperty(f.completion.evidence, 'toJSON', { value() { throw Error('toJSON') } })
  expectRawRejected(f)
  assert.equal(createSnapshot(freezeFixture(f)), null)
})
test('evidence object serialization hook is extra field, reject without invoking', () => {
  const f = fixture()
  let calls = 0
  Object.defineProperty(eventOf(f, 'direct-egress'), 'toJSON', { value() { calls++; return {} } })
  expectRawRejected(f)
  assert.equal(createSnapshot(freezeFixture(f)), null)
  assert.equal(calls, 0)
})
test('unowned raw reentrant descriptor never called by evaluator or mutable-input gate', () => {
  const f = fixture()
  let reads = 0
  let nested: unknown
  const target = eventOf(f, 'direct-egress')
  const p = new Proxy(target, {
    getOwnPropertyDescriptor(t, key) {
      if (key === 'binding') {
        reads++
        nested = evaluate(fixture('reject'))
      }
      return Reflect.getOwnPropertyDescriptor(t, key)
    },
  })
  replaceEvidence(f, f.completion.evidence.map(e => e === target ? p : e))
  expectRawRejected(f)
  assert.equal(reads, 0)
  assert.equal(nested, undefined)
})
test('result frozen, no private nonce/host/flow/app/stamp, input remains unchanged', () => {
  const f = fixture()
  const original = structuredClone(f)
  const result = evaluate(f)
  assert.deepEqual(f, original)
  assert.equal(Object.isFrozen(result), true)
  assert.equal(Reflect.set(result, 'action', 'proxy'), false)
  const text = JSON.stringify(result)
  for (const privateValue of [token, 'route-observation.test', 'native-flow-1', 'fresh-stream-1', 'native-app-1', 'native-engine-1', 'a'.repeat(64)]) {
    assert.ok(!text.includes(privateValue))
  }
  f.completion.current.networkEpoch++
  expectUnknown(f, 'stale')
  assert.equal(result.kind, 'OBSERVED') // old fixture receipt is immutable, caller must invalidate delivery
})

test('foreign request with different nonce but same native flow is reuse/multiplex ambiguity', () => {
  const f = fixture()
  const e = structuredClone(eventOf(f, 'server-accepted'))
  e.binding.requestId = 'foreign'
  e.binding.nonce = otherToken
  e.binding.streamId = 'other-stream'
  if (e.kind === 'server-accepted') e.acceptedNonce = otherToken
  append(f, e)
  expectUnknown(f, 'ambiguous-evidence')
})
test('request ID containing private nonce is never echoed', () => {
  const f = fixture()
  f.attempt.binding.requestId = 'public-' + token
  expectUnknown(f, 'invalid-attempt', '')
})
test('reentrant evidence capture mutating final native witness invalidates prior successful verdict', () => {
  const f = fixture()
  const target = eventOf(f, 'direct-egress')
  let reads = 0
  const p = new Proxy(target, {
    getOwnPropertyDescriptor(t, key) {
      if (key === 'binding') { reads++; f.completion.current.networkEpoch++ }
      return Reflect.getOwnPropertyDescriptor(t, key)
    },
  })
  replaceEvidence(f, f.completion.evidence.map(e => e === target ? p : e))
  expectRawRejected(f)
  assert.equal(reads, 0)
})

// Exact independent Sol R1 false-positive regressions.
test('R2 Sol: malformed foreign event cannot be ignored behind otherwise complete evidence', () => {
  const f = fixture()
  replaceEvidence(f, [...f.completion.evidence, {
    binding: { requestId: 'foreign', nonce: otherToken, flowId: 'foreign-flow' },
    kind: 'not-a-native-event', rawBody: 'secret',
  } as unknown as ObservationEvidence])
  expectUnknown(f, 'invalid-evidence')
})
test('R2 Sol: foreign server accept echoes current token rather than own token', () => {
  const f = fixture()
  const e = structuredClone(eventOf(f, 'server-accepted'))
  e.binding.requestId = 'foreign'; e.binding.nonce = otherToken; e.binding.flowId = 'foreign-flow'
  // Intentionally leave acceptedNonce=current token: contradictory receipt.
  append(f, e)
  expectUnknown(f, 'ambiguous-evidence')
})
test('R2 Sol: foreign client response echoes current token rather than own token', () => {
  const f = fixture()
  const e = structuredClone(eventOf(f, 'client-https-response'))
  e.binding.requestId = 'foreign'; e.binding.nonce = otherToken; e.binding.flowId = 'foreign-flow'
  append(f, e)
  expectUnknown(f, 'ambiguous-evidence')
})
test('R2 Sol: foreign malformed source still fails closed', () => {
  const f = fixture()
  const e = structuredClone(eventOf(f, 'server-accepted'))
  e.binding.requestId = 'foreign'; e.binding.nonce = otherToken; e.binding.flowId = 'foreign-flow'
  Object.assign(e, { acceptedNonce: otherToken, source: 'not-fixture-server' })
  append(f, e)
  expectUnknown(f, 'invalid-evidence')
})
test('R2 Sol: entire completion.current reference replaced during source descriptor', () => {
  const f = fixture()
  const target = eventOf(f, 'direct-egress')
  let reads = 0
  const p = new Proxy(target, {
    getOwnPropertyDescriptor(t, key) {
      if (key === 'source') {
        reads++
        f.completion.current = { ...f.completion.current, stamp: { ...f.completion.current.stamp, generation: 2 } }
      }
      return Reflect.getOwnPropertyDescriptor(t, key)
    },
  })
  replaceEvidence(f, f.completion.evidence.map(e => e === target ? p : e))
  expectRawRejected(f)
  assert.equal(reads, 0)
  assert.equal(f.completion.current.stamp.generation, 1)
})
test('R2 Sol: entire enclosing completion reference replaced during evidence descriptor', () => {
  const f = fixture()
  const target = eventOf(f, 'direct-egress')
  const p = new Proxy(target, {
    getOwnPropertyDescriptor(t, key) {
      if (key === 'source') f.completion = { ...f.completion, current: { ...f.completion.current, networkEpoch: 2 } }
      return Reflect.getOwnPropertyDescriptor(t, key)
    },
  })
  replaceEvidence(f, f.completion.evidence.map(e => e === target ? p : e))
  expectRawRejected(f)
})
test('R2 Sol: nonce uppercase alias never echoed as public request ID', () => {
  const f = fixture()
  const alias = token.toUpperCase()
  for (const b of [f.attempt.binding, f.completion.binding, ...f.completion.evidence.map(e => e.binding)]) b.requestId = alias
  expectUnknown(f, 'invalid-attempt', '')
})
for (const uid of [99000, 100000, 4294967295, 20000, 199999]) {
  test('R2 Sol: isolated/system/sandbox/out-of-signed-range Android UID ' + uid + ' cannot observe', () => {
    const f = fixture('proxy', 'android')
    for (const a of [f.attempt.binding.app, f.completion.binding.app, f.completion.current.app, ...f.completion.evidence.map(e => e.binding.app)]) Object.assign(a, { uid })
    expectUnknown(f, 'app-context')
  })
}
test('R2 normal secondary-user Android UID110123 is valid syntactic appId (fixture only)', () => {
  const f = fixture('proxy', 'android')
  for (const a of [f.attempt.binding.app, f.completion.binding.app, f.completion.current.app, ...f.completion.evidence.map(e => e.binding.app)]) Object.assign(a, { uid: 110123 })
  expectObserved(f, 'proxy')
})
test('R2 Sol: client closure at100 before terminal native reject120 contradicts actual event time', () => {
  const f = fixture('reject')
  eventOf(f, 'client-closed').at = 100
  for (const order of permutations(f.completion.evidence)) {
    replaceEvidence(f, order)
    expectUnknown(f, 'contradictory-evidence')
  }
})
for (const kind of ['direct-egress', 'server-accepted', 'client-https-response'] as const) {
  test('R2 actual event-time causal inversion ' + kind + ' remains unknown regardless arrival order', () => {
    const f = fixture('direct')
    eventOf(f, kind).at = 100
    for (const order of permutations(f.completion.evidence)) {
      replaceEvidence(f, order)
      expectUnknown(f, 'contradictory-evidence')
    }
  })
}
test('R2 native terminal reject before engine decision is contradictory', () => {
  const f = fixture('reject')
  eventOf(f, 'native-reject').at = 100
  expectUnknown(f, 'contradictory-evidence')
})
test('R2 equal event-time ms is allowed when complete causality otherwise valid', () => {
  const f = fixture('proxy')
  for (const e of f.completion.evidence) e.at = 130
  expectObserved(f, 'proxy')
})
test('R2 valid unrelated lifecycle invalidation is scoped to its own attempt', () => {
  const f = fixture()
  const b = structuredClone(f.attempt.binding)
  b.requestId = 'foreign'; b.nonce = otherToken; b.flowId = 'foreign-flow'
  append(f, { ...eventBase(b, 'foreign-invalidation', 9000), kind: 'invalidated', source: 'native-lifecycle', change: 'network' })
  expectObserved(f, 'direct')
})
test('R2 malformed foreign binding with unsupported UID remains invalid', () => {
  const f = fixture()
  const e = structuredClone(eventOf(f, 'server-accepted'))
  e.binding.requestId = 'foreign'; e.binding.nonce = otherToken; e.binding.flowId = 'foreign-flow'
  e.binding.app = { provenance: 'native-os-admission', admission: 'engine-admitted', platform: 'android', contextId: 'foreign-android', uid: 99000 }
  Object.assign(e, { acceptedNonce: otherToken })
  append(f, e)
  expectUnknown(f, 'invalid-evidence')
})

test('R2 sealed evidence array append during descriptor capture invalidates collection', () => {
  const f = fixture()
  const e = eventOf(f, 'direct-egress')
  let reads = 0
  const p = new Proxy(e, {
    getOwnPropertyDescriptor(t, key) {
      if (key === 'source') {
        reads++
        ;(f.completion.evidence as ObservationEvidence[]).push({
          ...eventBase(f.attempt.binding, 'late-added-proxy', 145), kind: 'proxy-forwarded', source: 'native-proxy-observer', positive: true,
        })
      }
      return Reflect.getOwnPropertyDescriptor(t, key)
    },
  })
  replaceEvidence(f, f.completion.evidence.map(item => item === e ? p : item))
  expectRawRejected(f)
  assert.equal(reads, 0)
})
test('R2 sealed evidence array same-length slot replacement during descriptor capture invalidates collection', () => {
  const f = fixture()
  const e = eventOf(f, 'direct-egress')
  const p = new Proxy(e, {
    getOwnPropertyDescriptor(t, key) {
      if (key === 'source') {
        ;(f.completion.evidence as ObservationEvidence[])[0] = {
          ...eventBase(f.attempt.binding, 'replacement-engine', 110), kind: 'engine-decision', source: 'native-engine', action: 'proxy', match: 'explicit-default',
        }
      }
      return Reflect.getOwnPropertyDescriptor(t, key)
    },
  })
  replaceEvidence(f, f.completion.evidence.map(item => item === e ? p : item))
  expectRawRejected(f)
})

// Exact independent Sol R2 false-positive mutual raw reentrancy. These call
// the exported evaluator directly (not the trusted test producer), so the
// same tests reproduce the previous positive verdict on R2.
test('R3 Sol: current stamp descriptor appends sticky invalidation after evidence checks', () => {
  const f = fixture()
  let reads = 0
  f.completion.current = new Proxy(f.completion.current, {
    getOwnPropertyDescriptor(t, key) {
      if (key === 'stamp') {
        reads++
        ;(f.completion.evidence as ObservationEvidence[]).push({
          ...eventBase(f.attempt.binding, 'late-invalidation', 145), kind: 'invalidated', source: 'native-lifecycle', change: 'network',
        })
      }
      return Reflect.getOwnPropertyDescriptor(t, key)
    },
  })
  assert.deepEqual(evaluateSnapshot(f), RAW_UNKNOWN)
  assert.equal(reads, 0)
  assert.equal(f.completion.evidence.length, 4)
})
test('R3 Sol: final enclosing current descriptor mutates current generation', () => {
  const f = fixture()
  let reads = 0
  f.completion = new Proxy(f.completion, {
    getOwnPropertyDescriptor(t, key) {
      if (key === 'current' && ++reads === 3) t.current.stamp.generation = 2
      return Reflect.getOwnPropertyDescriptor(t, key)
    },
  })
  assert.deepEqual(evaluateSnapshot(f), RAW_UNKNOWN)
  assert.equal(reads, 0)
  assert.equal(f.completion.current.stamp.generation, 1)
})
test('R3 raw mutable otherwise complete fixture cannot yield positive result or owned handle', () => {
  expectRawRejected(fixture())
})
test('R3 plain shallow-frozen envelope with mutable nested evidence cannot mint owned handle', () => {
  const f = Object.freeze(fixture())
  expectRawRejected(f)
})
test('R3 frozen outer and frozen attempt but mutable nested stamp cannot mint owned handle', () => {
  const f = fixture()
  freezeFixture(f.completion)
  Object.freeze(f.attempt.binding)
  Object.freeze(f.attempt)
  Object.freeze(f)
  expectRawRejected(f)
})
test('R3 deeply frozen raw DTO still cannot evaluate until trusted snapshot preparation', () => {
  const f = freezeFixture(fixture('proxy'))
  assert.deepEqual(evaluateSnapshot(f), RAW_UNKNOWN)
  const handle = createSnapshot(f)
  assert.ok(handle)
  assert.equal(Object.isFrozen(handle), true)
  assert.deepEqual(evaluateSnapshot(handle), { requestId, kind: 'OBSERVED', basis: 'correlated-fixture-evidence', action: 'proxy', match: 'rule', ruleIndex: 3 })
  assert.deepEqual(evaluateSnapshot(handle), evaluateSnapshot(handle))
})
test('R3 structural lookalike or cloned opaque handle cannot evaluate', () => {
  const handle = createSnapshot(freezeFixture(fixture()))
  assert.ok(handle)
  assert.deepEqual(evaluateSnapshot(Object.freeze({ kind: 'owned-fixture-snapshot' })), RAW_UNKNOWN)
  assert.deepEqual(evaluateSnapshot(structuredClone(handle)), RAW_UNKNOWN)
  assert.deepEqual(evaluateSnapshot(new Proxy(handle, {})), RAW_UNKNOWN)
})
test('R3 trusted deeply frozen source and handle expose no mutable evidence', () => {
  const f = fixture()
  freezeFixture(f)
  const handle = createSnapshot(f)
  assert.ok(handle)
  assert.equal(Reflect.set(f.completion.current.stamp, 'generation', 2), false)
  assert.equal(Reflect.set(f.completion, 'current', { ...f.completion.current, networkEpoch: 2 }), false)
  assert.equal(Reflect.set(f.completion.evidence, '4', eventOf(f, 'direct-egress')), false)
  assert.equal(Reflect.set(handle, 'nonce', token), false)
  assert.ok(!JSON.stringify(handle).includes(token))
  assert.deepEqual(evaluateSnapshot(handle), { requestId, kind: 'OBSERVED', basis: 'correlated-fixture-evidence', action: 'direct', match: 'rule', ruleIndex: 3 })
})
test('R3 throwing frozen-state Proxy trap fails closed during trusted preparation', () => {
  const f = new Proxy(fixture(), { isExtensible() { throw Error('trap') } })
  expectRawRejected(f)
})
test('R3 bounded deep immutable data rejects cycle and over-depth', () => {
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  Object.freeze(cyclic)
  assert.equal(createSnapshot(cyclic), null)
  let nested: unknown = 'end'
  for (let i = 0; i < 12; i++) nested = Object.freeze({ nested })
  assert.equal(createSnapshot(nested), null)
})
