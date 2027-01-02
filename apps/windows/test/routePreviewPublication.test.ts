import test from 'node:test'
import assert from 'node:assert/strict'
import { createRoutePreviewPublicationGate } from '../src/renderer/src/lib/route-preview-publication.ts'

const unknown = (requestId: string) => ({ requestId, kind: 'UNKNOWN', reason: 'native-evidence-unavailable' })
const predicted = (requestId: string) => ({ requestId, kind: 'PREDICTED', basis: 'native-accepted-snapshot', action: 'proxy', ruleIndex: 0, ruleType: 'DOMAIN', generation: 1 })

test('current sanitized UNKNOWN and PREDICTED may pass the same identity gate', () => {
  const gate = createRoutePreviewPublicationGate()
  const ticket = gate.begin('request-1')
  assert.ok(Object.isFrozen(ticket))
  assert.equal(gate.canPublish(ticket, unknown('request-1')), true)
  assert.equal(gate.canPublish(ticket, predicted('request-1')), true)
  assert.equal(gate.canPublish(ticket, unknown('wrong-id')), false)
})

test('older UNKNOWN or PREDICTED response cannot replace newer result, even if request ID is reused', () => {
  const gate = createRoutePreviewPublicationGate()
  const old = gate.begin('request-1')
  const current = gate.begin('request-1')
  assert.equal(gate.canPublish(old, unknown('request-1')), false)
  assert.equal(gate.canPublish(old, predicted('request-1')), false)
  assert.equal(gate.canPublish(current, unknown('request-1')), true)
  assert.equal(gate.canPublish(current, predicted('request-1')), true)
})

test('invalidate on input/context/lifecycle/navigation suppresses every pending response', () => {
  const gate = createRoutePreviewPublicationGate()
  const old = gate.begin('old')
  gate.invalidate()
  assert.equal(gate.canPublish(old, unknown('old')), false)
  assert.equal(gate.canPublish(old, predicted('old')), false)
  const next = gate.begin('next')
  assert.equal(gate.canPublish(next, unknown('next')), true)
  assert.equal(gate.canPublish(old, unknown('old')), false)
})

test('forged/cross-instance tickets, malformed response or inherited/accessor identity never publish', () => {
  const a = createRoutePreviewPublicationGate()
  const b = createRoutePreviewPublicationGate()
  const ticket = a.begin('fixture')
  const other = b.begin('fixture')
  assert.equal(a.canPublish({ requestId: 'fixture' }, unknown('fixture')), false)
  assert.equal(a.canPublish(other, unknown('fixture')), false)
  let reads = 0
  const getter = { get requestId() { reads++; return 'fixture' }, kind: 'UNKNOWN' }
  const kindGetter = { requestId: 'fixture', get kind() { reads++; return 'UNKNOWN' } }
  for (const response of [null, 42, { requestId: 'fixture' }, { requestId: 'fixture', kind: 'OBSERVED' }, Object.create(unknown('fixture')), getter, kindGetter]) {
    assert.equal(a.canPublish(ticket, response), false)
  }
  assert.equal(reads, 0)
})

test('reentrant final correlation trap starting a newer request prevents stale UNKNOWN/PREDICTED publication', () => {
  const gate = createRoutePreviewPublicationGate()
  for (const result of [unknown('old'), predicted('old')]) {
    const old = gate.begin('old')
    let next: ReturnType<typeof gate.begin> | undefined
    const reentrant = new Proxy(result, { getOwnPropertyDescriptor(target, key) {
      if (key === 'kind') next = gate.begin('next')
      return Reflect.getOwnPropertyDescriptor(target, key)
    } })
    assert.equal(gate.canPublish(old, reentrant), false)
    assert.ok(next)
    assert.equal(gate.canPublish(next, unknown('next')), true)
  }
})

test('invalid new request and throwing response descriptor fail closed', () => {
  const gate = createRoutePreviewPublicationGate()
  const old = gate.begin('old')
  assert.throws(() => gate.begin('bad\n'), /Invalid route preview request ID/)
  assert.equal(gate.canPublish(old, unknown('old')), false)
  const next = gate.begin('next')
  const throwing = new Proxy({}, { getOwnPropertyDescriptor() { throw Error('fixture') } })
  assert.equal(gate.canPublish(next, throwing), false)
})
