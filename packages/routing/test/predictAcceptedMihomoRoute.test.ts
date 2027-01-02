import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import type { AcceptedRouteCheck, AppliedRouteStamp, EffectiveSelectorNode } from '../src/prediction/predictAcceptedMihomoRoute'
const require = createRequire(import.meta.url)
const api = require('../dist/cjs/index.js')
const { predictAcceptedMihomoRoute: predict, verifyEffectiveSelectorGraph: verify, isAcceptedPredictionCurrent: isCurrent } = api as typeof import('../src/prediction/predictAcceptedMihomoRoute')

const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
// Independent canonical encoder kept test-local, not using candidate helper.
function graphEncoding(nodes: readonly EffectiveSelectorNode[]) {
  return JSON.stringify(nodes.map(node => node.kind === 'group'
    ? [node.kind, node.name, node.type, node.members, node.membershipComplete]
    : [node.kind, node.name, node.protocol, node.egress, node.alternateEgressExcluded]))
}
function refreshPayload(input: Required<AcceptedRouteCheck>) {
  for (const stamp of [input.snapshot.stamp, input.before.stamp, input.after.stamp, input.admission.stamp]) {
    stamp.rulesSha256 = digest(JSON.stringify(input.snapshot.rules))
    stamp.selectorSha256 = digest(graphEncoding(input.snapshot.selectorGraph))
  }
}
function fixture(platform: 'windows' | 'android' = 'windows'): Required<AcceptedRouteCheck> {
  const stamp: AppliedRouteStamp = {
    instanceId: 'native-instance-1', generation: 1, configSha256: 'a'.repeat(64),
    rulesSha256: '', selectorSha256: '',
    routingRevision: 1, dnsRevision: 1, providerRevision: 1, admissionRevision: 1, selectionRevision: 1,
  }
  const graph: EffectiveSelectorNode[] = [
    { name: 'SLAVE-SELECT', kind: 'group', type: 'select', membershipComplete: true, members: ['SLAVE-AUTO', 'vp1'] },
    { name: 'SLAVE-AUTO', kind: 'group', type: 'url-test', membershipComplete: true, members: ['vp1', 'vp2'] },
    { name: 'vp1', kind: 'leaf', protocol: 'vless', egress: 'verified-vpn', alternateEgressExcluded: true },
    { name: 'vp2', kind: 'leaf', protocol: 'ss', egress: 'verified-vpn', alternateEgressExcluded: true },
  ]
  const current = {
    provenance: 'native-current' as const, platform, kernel: 'mihomo', routingMode: 'rule',
    stamp: { ...stamp }, status: 'running' as const, transitioning: false, desiredMatchesApplied: true,
  }
  const input: Required<AcceptedRouteCheck> = {
    hostname: 'example.com', contextId: 'app-1', requestId: 'request-1',
    snapshot: { provenance: 'native-accepted', platform, kernel: 'mihomo', routingMode: 'rule',
      stamp: { ...stamp }, rules: ['DOMAIN,example.com,SLAVE-SELECT', 'MATCH,DIRECT'],
      selectorGraphComplete: true, selectorGraph: graph },
    before: structuredClone(current), after: structuredClone(current),
    admission: { provenance: 'native-app-admission', platform, stamp: { ...stamp }, contextId: 'app-1', scope: 'engine-admitted' },
  }
  refreshPayload(input)
  return input
}
async function expectUnknown(input: AcceptedRouteCheck, reason: string): Promise<void> {
  assert.deepEqual(await predict(input), { kind: 'UNKNOWN', reason })
}
for (const platform of ['windows', 'android'] as const) {
  test(platform + ' complete synthetic native evidence can only PREDICT', async () => {
    const input = fixture(platform)
    assert.deepEqual(await predict(input), { kind: 'PREDICTED', basis: 'native-accepted-snapshot',
      generation: 1, stamp: input.before.stamp, platform: input.before.platform, identity: { requestId: input.requestId, hostname: 'example.com', contextId: input.contextId }, action: 'proxy', ruleIndex: 0, ruleType: 'DOMAIN' })
  })
}
for (const part of ['snapshot', 'before', 'after'] as const) {
  test('missing ' + part + ' cannot establish applied generation', async () => {
    const input: AcceptedRouteCheck = fixture()
    delete input[part]
    await expectUnknown(input, 'not-applied')
  })
}
for (const key of ['instanceId', 'generation', 'configSha256', 'rulesSha256', 'selectorSha256', 'routingRevision', 'dnsRevision',
  'providerRevision', 'admissionRevision', 'selectionRevision'] as const) {
  for (const phase of ['before', 'after'] as const) {
    test('race or stale ' + phase + ' ' + key, async () => {
      const input = fixture()
      Object.assign(input[phase].stamp, { [key]: key === 'instanceId' ? 'other-instance' : key.endsWith('Sha256') ? 'b'.repeat(64) : 2 })
      await expectUnknown(input, 'stale')
    })
  }
}
test('invalid SHA cannot establish a generation', async () => {
  const input = fixture()
  input.snapshot.stamp.configSha256 = 'profile-hash'
  await expectUnknown(input, 'not-applied')
})
test('missing revision fails closed, not zero default', async () => {
  const input = fixture()
  delete (input.snapshot.stamp as Partial<AppliedRouteStamp>).providerRevision
  await expectUnknown(input, 'not-applied')
})
test('old cached Android config not accepted as current new settings', async () => {
  const input = fixture('android')
  input.after.desiredMatchesApplied = false
  await expectUnknown(input, 'stale')
})
test('connecting/recovery/reload in progress', async () => {
  const input = fixture()
  input.after.transitioning = true
  await expectUnknown(input, 'stale')
})
test('no running engine', async () => {
  const input = fixture()
  input.before.status = 'not-running'
  await expectUnknown(input, 'not-applied')
})
test('actual global mode not rule even if accepted rule', async () => {
  const input = fixture()
  input.after.routingMode = 'global'
  await expectUnknown(input, 'unsupported-mode')
})
test('other kernel no capability inference', async () => {
  const input = fixture()
  input.after.kernel = 'singbox'
  await expectUnknown(input, 'unsupported-kernel')
})
test('other platform cannot be reused', async () => {
  const input = fixture()
  input.after.platform = 'android'
  await expectUnknown(input, 'stale')
})
for (const scope of ['excluded', 'unknown'] as const) {
  test('app scope ' + scope, async () => {
    const input = fixture()
    input.admission.scope = scope
    await expectUnknown(input, 'app-context')
  })
}
test('missing native admission proof', async () => {
  const input: AcceptedRouteCheck = fixture()
  delete input.admission
  await expectUnknown(input, 'app-context')
})
test('wrong app context', async () => {
  const input = fixture()
  input.admission.contextId = 'app-2'
  await expectUnknown(input, 'app-context')
})
test('stale app admission generation', async () => {
  const input = fixture()
  input.admission.stamp.admissionRevision++
  await expectUnknown(input, 'app-context')
})
test('Android cannot spoof Windows process name proof', async () => {
  const input = fixture('android')
  input.admission.windowsProcessName = 'browser.exe'
  input.snapshot.rules = ['PROCESS-NAME,browser.exe,DIRECT', 'MATCH,SLAVE-SELECT']
  refreshPayload(input)
  assert.deepEqual(await predict(input), { kind: 'UNKNOWN', reason: 'process-context', blockedAt: 0 })
})
test('Windows native process context passed only after all guards', async () => {
  const input = fixture()
  input.admission.windowsProcessName = 'browser.exe'
  input.snapshot.rules = ['PROCESS-NAME,browser.exe,DIRECT', 'MATCH,SLAVE-SELECT']
  refreshPayload(input)
  assert.deepEqual(await predict(input), { kind: 'PREDICTED', basis: 'native-accepted-snapshot', generation: 1, stamp: input.before.stamp, platform: 'windows', identity: { requestId: input.requestId, hostname: input.hostname, contextId: input.contextId }, action: 'direct', ruleIndex: 0, ruleType: 'PROCESS-NAME' })
})
test('P1 earlier unresolved provider is still unknown', async () => {
  const input = fixture()
  input.snapshot.rules = ['RULE-SET,fixture,DIRECT', 'MATCH,SLAVE-SELECT']
  refreshPayload(input)
  assert.deepEqual(await predict(input), { kind: 'UNKNOWN', reason: 'provider-membership', blockedAt: 0 })
})
test('raw URL never accepted at boundary', async () => {
  const input = fixture()
  input.hostname = 'https://example.com/a'
  await expectUnknown(input, 'invalid-host')
})
test('incomplete graph blocks even DIRECT (strict P2 gate)', async () => {
  const input = fixture()
  input.snapshot.rules = ['MATCH,DIRECT']
  Object.assign(input.snapshot, { selectorGraphComplete: false })
  await expectUnknown(input, 'selector-unverified')
})
test('valid shared DAG, including all auto leaves', () => assert.equal(verify(fixture().snapshot.selectorGraph), true))
const group = (name: string, members: string[]): Extract<EffectiveSelectorNode, { kind: 'group' }> => ({ name, kind: 'group', type: 'select', membershipComplete: true, members })
function graph(): EffectiveSelectorNode[] { return [...fixture().snapshot.selectorGraph] }
for (const [label, change] of [
  ['unselected DIRECT fallback', (g: EffectiveSelectorNode[]) => { g[1] = group('SLAVE-AUTO', ['vp1', 'DIRECT']) }],
  ['REJECT fallback', (g: EffectiveSelectorNode[]) => { g[1] = group('SLAVE-AUTO', ['REJECT']) }],
  ['PASS fallback', (g: EffectiveSelectorNode[]) => { g[1] = group('SLAVE-AUTO', ['PASS']) }],
  ['unknown leaf', (g: EffectiveSelectorNode[]) => { g[1] = group('SLAVE-AUTO', ['vp3']) }],
  ['cycle', (g: EffectiveSelectorNode[]) => { g[1] = group('SLAVE-AUTO', ['SLAVE-SELECT']) }],
  ['empty group', (g: EffectiveSelectorNode[]) => { g[1] = group('SLAVE-AUTO', []) }],
  ['duplicate names', (g: EffectiveSelectorNode[]) => { g.push(g[2]!) }],
  ['duplicate memberships', (g: EffectiveSelectorNode[]) => { g[1] = group('SLAVE-AUTO', ['vp1', 'vp1']) }],
  ['reserved alias disguised as leaf', (g: EffectiveSelectorNode[]) => { g[2] = { ...g[2]!, name: 'direct' }; g[1] = group('SLAVE-AUTO', ['direct']) }],
  ['direct protocol disguised as leaf', (g: EffectiveSelectorNode[]) => { Object.assign(g[3]!, { protocol: 'direct' }) }],
  ['unknown SOCKS sidecar protocol', (g: EffectiveSelectorNode[]) => { Object.assign(g[3]!, { protocol: 'socks5' }) }],
  ['unproven leaf egress', (g: EffectiveSelectorNode[]) => { Object.assign(g[3]!, { egress: 'unknown' }) }],
  ['alternate dialer path', (g: EffectiveSelectorNode[]) => { Object.assign(g[3]!, { alternateEgressExcluded: false }) }],
  ['unexpanded provider group', (g: EffectiveSelectorNode[]) => { Object.assign(g[1]!, { membershipComplete: false }) }],
  ['unsupported relay type', (g: EffectiveSelectorNode[]) => { Object.assign(g[1]!, { type: 'relay' }) }],
] as const) {
  test('selector rejects ' + label, async () => {
    const g = graph()
    change(g)
    assert.equal(verify(g), false)
    const input = fixture()
    input.snapshot.selectorGraph = g
    await expectUnknown(input, 'selector-unverified')
  })
}
test('bounded graph rejects more than 4096 records', () => assert.equal(verify(Array(4097).fill(graph()[2])), false))
test('pure evaluation leaves evidence unchanged', async () => {
  const input = fixture()
  const original = structuredClone(input)
  await predict(input)
  assert.deepEqual(input, original)
})

test('tampered effective rules cannot masquerade as accepted SHA', async () => {
  const input = fixture()
  input.snapshot.rules = ['MATCH,DIRECT']
  await expectUnknown(input, 'payload-unverified')
})
test('tampered otherwise valid topology cannot masquerade as accepted SHA', async () => {
  const input = fixture()
  input.snapshot.selectorGraph = [...input.snapshot.selectorGraph].reverse()
  await expectUnknown(input, 'payload-unverified')
})
test('snapshot evaluation captures exact generation before hashing await', async () => {
  const input = fixture()
  const pending = predict(input)
  input.snapshot.stamp.generation++
  input.snapshot.rules = ['MATCH,DIRECT']
  assert.deepEqual(await pending, { kind: 'PREDICTED', basis: 'native-accepted-snapshot',
    generation: 1, stamp: input.before.stamp, platform: input.before.platform, identity: { requestId: input.requestId, hostname: 'example.com', contextId: input.contextId }, action: 'proxy', ruleIndex: 0, ruleType: 'DOMAIN' })
})

test('case-fold ambiguous names fail closed', async () => {
  const g = graph()
  g.push({ ...g[2]!, name: 'VP1' })
  assert.equal(verify(g), false)
})
test('unreachable unproven extra record not allowed in rooted evidence', async () => {
  const g = graph()
  g.push(group('unreachable', []))
  assert.equal(verify(g), false)
})

test('final publish guard rejects same generation number on replacement process', async () => {
  const input = fixture()
  const prediction = await predict(input)
  assert.equal(isCurrent(prediction, input.after, input), true)
  input.after.stamp.instanceId = 'new-process'
  assert.equal(isCurrent(prediction, input.after, input), false)
})
test('final publish guard rejects post-hash revision and pending change', async () => {
  const input = fixture()
  const prediction = await predict(input)
  input.after.stamp.selectionRevision++
  assert.equal(isCurrent(prediction, input.after, input), false)
  input.after.stamp.selectionRevision--
  input.after.desiredMatchesApplied = false
  assert.equal(isCurrent(prediction, input.after, input), false)
})

// Independent Sol adversarial regressions. Use exact original R1 API shape
// plus ignored extra requestId so these can be run on R1 without adaptation.
test('R2 regression: incoming members.toJSON cannot bind unsafe DIRECT hash to safe leaf', async () => {
  const input = fixture()
  const members = ['leaf1']
  Object.defineProperty(members, 'toJSON', { value: () => ['DIRECT'] })
  const g = [group('SLAVE-SELECT', members),
    { kind: 'leaf', name: 'leaf1', protocol: 'vless', egress: 'verified-vpn', alternateEgressExcluded: true } as const]
  // Exact Sol reproduction: old R1 encoded SLAVE-SELECT with DIRECT while
  // verifying its indexed member leaf1 as a valid VPN egress.
  input.snapshot.selectorGraph = g
  refreshPayload(input)
  assert.equal(graphEncoding(g), '[["group","SLAVE-SELECT","select",["DIRECT"],true],["leaf","leaf1","vless","verified-vpn",true]]')
  assert.equal(verify(g), true) // indexed capture verifies safe leaf1, never its serialization hook
  await expectUnknown(input, 'payload-unverified')
})
test('R2 regression: incoming graph getter cannot swap valid graph for hashed unsafe graph', async () => {
  const input = fixture()
  const safe = graph()
  const unsafe = graph()
  unsafe[1] = group('SLAVE-AUTO', ['DIRECT'])
  input.snapshot.selectorGraph = unsafe
  refreshPayload(input)
  let reads = 0
  Object.defineProperty(input.snapshot, 'selectorGraph', { get: () => ++reads === 1 ? safe : unsafe })
  await expectUnknown(input, 'payload-unverified')
  assert.equal(reads, 1)
})
test('R2 regression: incoming array serialization and iteration hooks ignored for clean captured graph', async () => {
  const input = fixture()
  const g = graph()
  const members = ['vp1', 'vp2']
  g[1] = { ...group('SLAVE-AUTO', members), type: 'url-test' }
  input.snapshot.selectorGraph = g
  refreshPayload(input)
  Object.defineProperty(members, 'toJSON', { value: () => { throw Error('incoming toJSON') } })
  Object.defineProperty(members, Symbol.iterator, { value: () => { throw Error('incoming iterator') } })
  Object.defineProperty(g, 'map', { value: () => { throw Error('incoming map') } })
  assert.equal((await predict(input)).kind, 'PREDICTED')
})
test('R2 regression: rule array iterator is ignored, same captured indexed rule bytes hashed and evaluated', async () => {
  const input = fixture()
  Object.defineProperty(input.snapshot.rules, Symbol.iterator, { value: () => { throw Error('incoming rule iterator') } })
  assert.equal((await predict(input)).kind, 'PREDICTED')
})
test('R2 regression: result stamp cannot be rewritten to newer native generation', async () => {
  const input = fixture()
  const result = await predict(input)
  assert.equal(result.kind, 'PREDICTED')
  if (result.kind !== 'PREDICTED') return
  const changed = Reflect.set(result.stamp, 'generation', 2)
  input.after.stamp.generation = 2
  assert.equal(isCurrent(result, input.after, input), false)
  assert.equal(changed, false)
  assert.equal(result.generation, 1)
  assert.equal(result.stamp.generation, 1)
})
test('R2 regression: result stamp cannot be rewritten to replacement process', async () => {
  const input = fixture()
  const result = await predict(input)
  assert.equal(result.kind, 'PREDICTED')
  if (result.kind !== 'PREDICTED') return
  const changed = Reflect.set(result.stamp, 'instanceId', 'replacement-process')
  input.after.stamp.instanceId = 'replacement-process'
  assert.equal(isCurrent(result, input.after, input), false)
  assert.equal(changed, false)
})
test('R2 regression: final guard rejects changed request, hostname, context or absent identity', async () => {
  const input = fixture()
  const result = await predict(input)
  assert.equal(isCurrent(result, input.after, input), true)
  assert.equal(isCurrent(result, input.after, { ...input, requestId: 'request-2' }), false)
  assert.equal(isCurrent(result, input.after, { ...input, hostname: 'other.example' }), false)
  assert.equal(isCurrent(result, input.after, { ...input, contextId: 'app-2' }), false)
  assert.equal(isCurrent(result, input.after, undefined), false)
})
test('R2 regression: frozen result and identity cannot be retargeted', async () => {
  const input = fixture()
  const result = await predict(input)
  assert.equal(result.kind, 'PREDICTED')
  if (result.kind !== 'PREDICTED') return
  assert.equal(Reflect.set(result, 'generation', 2), false)
  assert.equal(Reflect.set(result.identity, 'requestId', 'request-2'), false)
  assert.equal(Reflect.set(result, 'stamp', { ...result.stamp, generation: 2 }), false)
  assert.equal(isCurrent(result, input.after, input), true)
})
test('R2 guard requires generation consistent with stamp even in frozen copy', async () => {
  const input = fixture()
  const result = await predict(input)
  assert.equal(result.kind, 'PREDICTED')
  if (result.kind !== 'PREDICTED') return
  const forged = Object.freeze({ ...result, generation: 2 })
  assert.equal(isCurrent(forged, input.after, input), false)
})
test('R2 captured native stamp drops unrelated serialization hook', async () => {
  const input = fixture()
  Object.defineProperty(input.snapshot.stamp, 'toJSON', { enumerable: true, value: () => { throw Error('incoming stamp toJSON') } })
  const result = await predict(input)
  assert.equal(result.kind, 'PREDICTED')
  if (result.kind !== 'PREDICTED') return
  assert.equal(Object.hasOwn(result.stamp, 'toJSON'), false)
  assert.doesNotThrow(() => JSON.stringify(result.stamp))
})

test('R2 public encoder serializes captured member bytes, not hooks', () => {
  const members = ['leaf1']
  Object.defineProperty(members, 'toJSON', { value: () => ['DIRECT'] })
  const g = [group('SLAVE-SELECT', members),
    { kind: 'leaf', name: 'leaf1', protocol: 'vless', egress: 'verified-vpn', alternateEgressExcluded: true } as const]
  assert.equal(api.encodeSelectorGraph(g), '[["group","SLAVE-SELECT","select",["leaf1"],true],["leaf","leaf1","vless","verified-vpn",true]]')
})
test('R2 native stamp fields are captured once before comparison', async () => {
  const input = fixture()
  let reads = 0
  Object.defineProperty(input.snapshot.stamp, 'generation', { get: () => ++reads === 1 ? 1 : 2 })
  const result = await predict(input)
  assert.equal(result.kind, 'PREDICTED')
  if (result.kind !== 'PREDICTED') return
  assert.equal(reads, 1)
  assert.equal(result.stamp.generation, 1)
  assert.equal(isCurrent(result, input.after, input), true)
})
test('R2 missing request identity fails closed', async () => {
  const input = fixture()
  input.requestId = ''
  await expectUnknown(input, 'app-context')
})

test('R2 primitive encoding ignores inherited array toJSON', () => {
  const members = ['leaf1']
  const g = [group('SLAVE-SELECT', members),
    { kind: 'leaf', name: 'leaf1', protocol: 'vless', egress: 'verified-vpn', alternateEgressExcluded: true } as const]
  const prior = Object.getOwnPropertyDescriptor(Array.prototype, 'toJSON')
  let encoded: string
  try {
    Object.defineProperty(Array.prototype, 'toJSON', { configurable: true, value: () => ['DIRECT'] })
    encoded = api.encodeSelectorGraph(g)
  } finally {
    if (prior) Object.defineProperty(Array.prototype, 'toJSON', prior)
    else Reflect.deleteProperty(Array.prototype, 'toJSON')
  }
  assert.equal(encoded, '[["group","SLAVE-SELECT","select",["leaf1"],true],["leaf","leaf1","vless","verified-vpn",true]]')
})
