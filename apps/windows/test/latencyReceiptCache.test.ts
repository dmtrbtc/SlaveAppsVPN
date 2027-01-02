import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createLatencyReceiptCache, type LatencyProbeContext, type LatencyProbeTarget, type LatencyProbeRequest } from '../src/renderer/src/lib/latency-receipt-cache.ts'

const context = (patch: Partial<LatencyProbeContext> = {}) => Object.freeze({ engineInstance: 'engine-1', connectionEpoch: 1, acceptedConfigGeneration: 1, sourceRevision: 1, selectionRevision: 1, networkEpoch: 1, ...patch })
const target = (patch: Partial<LatencyProbeTarget> = {}) => Object.freeze({ nodeId: 'node-1', sourceId: 'source-1', proxyName: 'Same display name', ...patch })
const original = context(), first = target(), unknown = { status: 'NOT_TESTED' }
const targets = (...values: LatencyProbeTarget[]) => Object.freeze(values)
const receipt = (request: LatencyProbeRequest, patch: Record<string, unknown> = {}) => Object.freeze({ ...('cacheIncarnation' in request ? {cacheIncarnation: request.cacheIncarnation} : {}), requestId: request.requestId, context: request.context, target: request.targets[0], modality: 'NATIVE_URLTEST', outcome: 'MEASURED', latencyMs: 42, ...patch })
function fixture() {
  const cache = createLatencyReceiptCache()
  const request = cache.begin(original, targets(first), 100, 5000)!
  assert.ok(request)
  return { cache, request }
}

test('current bound native URLTest fixture is accepted; age is conservative start time, not arrival', () => {
  const { cache, request } = fixture()
  assert.deepEqual(cache.read(first, original, 100), unknown)
  assert.equal(cache.accept(receipt(request), original, 110), true)
  assert.deepEqual(cache.read(first, original, 120), { status: 'MEASURED', latencyMs: 42, ageMs: 20 })
  assert.equal(Object.isFrozen(request), true)
  assert.equal(Object.isFrozen(request.context), true)
  assert.equal(Object.isFrozen(request.targets), true)
  assert.equal(Object.isFrozen(request.targets[0]), true)
})

test('new same-name reconnect rejects earlier receipt even if same source and config numbers', () => {
  const { cache, request } = fixture()
  assert.equal(cache.accept(receipt(request), original, 110), true)
  cache.invalidate() // disconnect or renderer-known lifecycle change: no inferred witness
  assert.deepEqual(cache.read(first, original, 120), unknown)
  const reconnect = context({ connectionEpoch: 2 })
  const next = cache.begin(reconnect, targets(first), 130, 5000)!
  assert.equal(cache.accept(receipt(request), reconnect, 140), false)
  assert.deepEqual(cache.read(first, reconnect, 150), unknown)
  assert.equal(cache.accept(receipt(next), reconnect, 160), true)
  assert.equal(cache.read(first, reconnect, 170).status, 'MEASURED')
})

test('each trusted witness change invalidates prior receipt and clears old sample', () => {
  for (const patch of [{ engineInstance: 'engine-2' }, { connectionEpoch: 2 }, { acceptedConfigGeneration: 2 }, { sourceRevision: 2 }, { selectionRevision: 2 }, { networkEpoch: 2 }]) {
    const { cache, request } = fixture()
    assert.equal(cache.accept(receipt(request), original, 110), true)
    const changed = context(patch)
    assert.deepEqual(cache.read(first, changed, 120), unknown)
    assert.deepEqual(cache.read(first, original, 130), unknown)
    assert.equal(cache.accept(receipt(request), changed, 140), false)
  }
})

test('same name source replacement requires exact source and node identity, not display label', () => {
  const { cache, request } = fixture()
  const nextSource = target({ nodeId: 'node-2', sourceId: 'source-2' })
  const updated = context({ sourceRevision: 2, acceptedConfigGeneration: 2 })
  const next = cache.begin(updated, targets(nextSource), 120, 5000)!
  assert.equal(cache.accept(receipt(request), updated, 130), false)
  assert.equal(cache.accept(receipt(next, { target: first }), updated, 140), false)
  assert.deepEqual(cache.read(nextSource, updated, 150), unknown)
  assert.equal(cache.accept(receipt(next), updated, 160), true)
  assert.deepEqual(cache.read(first, updated, 170), unknown)
  assert.equal(cache.read(nextSource, updated, 180).status, 'MEASURED')
})

test('new round supersedes old even in exactly same witnessed context', () => {
  const { cache, request } = fixture()
  const next = cache.begin(original, targets(first), 120, 5000)!
  assert.notEqual(next.requestId, request.requestId)
  assert.equal(cache.accept(receipt(request), original, 130), false)
  assert.deepEqual(cache.read(first, original, 140), unknown)
  assert.equal(cache.accept(receipt(next), original, 150), true)
})

test('legacy unstamped, raw TCP and forged foreign or malformed receipt cannot become current evidence', () => {
  const { cache, request } = fixture()
  const variants = [Object.freeze({proxyName: first.proxyName, latencyMs: 42, success: true}),
    receipt(request, {modality:'TCP_ENDPOINT'}), receipt(request, {context:context({engineInstance:'foreign'})}),
    receipt(request, {target:target({nodeId:'foreign'})}), receipt(request, {target:target({sourceId:'foreign'})}),
    receipt(request, {target:target({proxyName:'Different'})}), receipt(request, {rawUrl:'https://fixture.invalid', requestId:request.requestId+2}),
    receipt(request, {requestId:request.requestId+1}), receipt(request, {context:{...request.context}})]
  let now=101
  for(const sample of variants) assert.equal(cache.accept(sample, original, now++), false)
  assert.deepEqual(cache.read(first, original, now++), unknown)
  assert.equal(cache.accept(receipt(request), original, now), true)
})

test('native result boundaries: Android zero allowed, negative/nonfinite/sentinel/shape invalid', () => {
  for (const value of [-1, NaN, Infinity, 65535, '42', null]) {
    const { cache, request } = fixture(); assert.equal(cache.accept(receipt(request, {latencyMs:value}), original, 110), false)
    assert.deepEqual(cache.read(first, original, 120), unknown)
  }
  for (const value of [0, 0.1, 1, 65534]) {
    const { cache, request } = fixture(); assert.equal(cache.accept(receipt(request, {latencyMs:value}), original, 110), true)
    assert.deepEqual(cache.read(first, original, 120), {status:'MEASURED',latencyMs:value,ageMs:20})
  }
})

test('native no-result differs from NOT_TESTED and cannot assert node failure; explicit unknown stays NOT_TESTED', () => {
  for(const outcome of ['NO_RESULT','UNKNOWN']) {
    const { cache, request }=fixture();assert.equal(cache.accept(receipt(request,{outcome,latencyMs:null}),original,110),true)
    assert.deepEqual(cache.read(first,original,120), outcome==='NO_RESULT'?{status:'NO_RESULT',ageMs:20}:unknown)
  }
  const {cache,request}=fixture();assert.equal(cache.accept(receipt(request,{outcome:'NO_RESULT',latencyMs:1}),original,110),false)
})

test('exact duplicates do not extend age; contradictory duplicate sticky NOT_TESTED regardless order', () => {
  for(const firstValue of [42,99]) {
    const {cache,request}=fixture();const ok=receipt(request,{latencyMs:firstValue});const conflict=receipt(request,{latencyMs:firstValue===42?99:42})
    assert.equal(cache.accept(ok,original,110),true);assert.equal(cache.accept(ok,original,120),true)
    assert.deepEqual(cache.read(first,original,130),{status:'MEASURED',latencyMs:firstValue,ageMs:30})
    assert.equal(cache.accept(conflict,original,140),false);assert.equal(cache.accept(ok,original,150),false)
    assert.deepEqual(cache.read(first,original,160),unknown)
  }
})

test('deadline and maximum age fail closed, no receipt arrival extends request lifetime', () => {
  const {cache,request}=fixture();assert.equal(cache.accept(receipt(request),original,5101),false)
  assert.deepEqual(cache.read(first,original,5102),unknown)
  const next=cache.begin(original,targets(first),5200,5000)!
  assert.equal(cache.accept(receipt(next),original,5201),true)
  assert.equal(cache.read(first,original,65199).status,'MEASURED')
  assert.deepEqual(cache.read(first,original,65200),unknown)
})

test('clock rollback clears cache and missing current witness cannot revive old sample',()=>{
  const {cache,request}=fixture();assert.equal(cache.accept(receipt(request),original,110),true)
  assert.deepEqual(cache.read(first,original,109),unknown);assert.deepEqual(cache.read(first,original,120),unknown)
  const next=cache.begin(original,targets(first),130,5000)!;assert.equal(cache.accept(receipt(next),original,140),true)
  assert.deepEqual(cache.read(first,undefined,150),unknown);assert.deepEqual(cache.read(first,original,160),unknown)
})

test('unproven current context and duplicate name/target IDs, mutable/accessor/extra fields fail closed',()=>{
  const cache=createLatencyReceiptCache()
  for(const c of [undefined, {...original},context({acceptedConfigGeneration:0}),context({connectionEpoch:0}),Object.freeze({...original,rawUrl:'https://fixture.invalid'})]) assert.equal(cache.begin(c,targets(first),100,1),null)
  assert.equal(cache.begin(original,[first],100,1),null)
  assert.equal(cache.begin(original,targets(first,target({nodeId:'node-2'})),100,1),null)
  assert.equal(cache.begin(original,targets(first,target({proxyName:'Other'})),100,1),null)
  const accessor=Object.freeze({...first,get nodeId(): never {throw Error('must not invoke')}})
  assert.equal(cache.begin(original,targets(accessor),100,1),null)
  assert.equal(cache.begin(original,targets(first),100,60001),null)
})

test('reentrant descriptor invalidation cannot publish stale positive result',()=>{
  const {cache,request}=fixture();const raw=receipt(request)
  const proxy=new Proxy(raw,{getOwnPropertyDescriptor(t,key){if(key==='outcome')cache.invalidate();return Reflect.getOwnPropertyDescriptor(t,key)}})
  assert.equal(cache.accept(proxy,original,110),false);assert.deepEqual(cache.read(first,original,120),unknown)
})

test('independently correlated per-target values do not change another target and no name lookup',()=>{
 const cache=createLatencyReceiptCache();const second=target({nodeId:'node-2',sourceId:'source-2',proxyName:'Another'});const req=cache.begin(original,targets(first,second),100,5000)!
 assert.equal(cache.accept(receipt(req,{target:second,latencyMs:7}),original,110),true)
 assert.deepEqual(cache.read(first,original,120),unknown);assert.deepEqual(cache.read(second,original,130),{status:'MEASURED',latencyMs:7,ageMs:30})
})

test('different owner cache incarnations prevent old round 1 replay into new round 1',()=>{
 const a=createLatencyReceiptCache(), b=createLatencyReceiptCache()
 const old=a.begin(original,targets(first),100,5000)!, current=b.begin(original,targets(first),200,5000)!
 assert.equal(old.requestId,current.requestId)
 assert.equal(b.accept(receipt(old),original,210),false)
 assert.deepEqual(b.read(first,original,220),unknown)
 assert.notEqual(old.cacheIncarnation,current.cacheIncarnation)
 assert.match(current.cacheIncarnation,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
 const {cacheIncarnation,...legacy}=receipt(current)
 assert.equal(cacheIncarnation,current.cacheIncarnation)
 assert.equal(b.accept(Object.freeze(legacy),original,230),false)
 assert.equal(b.accept(receipt(current),original,240),true)
 assert.equal(b.read(first,original,250).status,'MEASURED')
})

test('malformed begin advances owner monotonic clock before checking shape',()=>{
 const {cache}=fixture()
 assert.equal(cache.begin(undefined,targets(first),1000,5000),null)
 assert.equal(cache.begin(original,targets(first),110,5000),null)
 const current=cache.begin(original,targets(first),1010,5000)!
 assert.equal(cache.accept(receipt(current),original,1020),true)
 assert.equal(cache.read(first,original,1030).status,'MEASURED')
})

test('fully correlated malformed duplicate is sticky NOT_TESTED; foreign malformed cannot erase prior result',()=>{
 for(const malformed of [ {latencyMs:65535}, {latencyMs:'42'}, {outcome:'INVALID'}, {rawBody:'fixture'} ]){
  const {cache,request}=fixture();assert.equal(cache.accept(receipt(request),original,110),true)
  assert.equal(cache.accept(receipt(request,{...malformed,requestId:request.requestId+1}),original,120),false)
  assert.equal(cache.accept(receipt(request,{...malformed,target:target({nodeId:'foreign'})}),original,121),false)
  assert.equal(cache.accept(receipt(request,{...malformed,cacheIncarnation:'00000000-0000-4000-8000-000000000001'}),original,122),false)
  assert.equal(cache.read(first,original,130).status,'MEASURED')
  assert.equal(cache.accept(receipt(request,malformed),original,140),false)
  assert.deepEqual(cache.read(first,original,150),unknown)
  assert.equal(cache.accept(receipt(request),original,160),false)
  assert.deepEqual(cache.read(first,original,170),unknown)
 }
})

test('correlated missing result field invalidates only its bound target; malformed first result cannot become later positive',()=>{
 const cache=createLatencyReceiptCache();const second=target({nodeId:'node-2',sourceId:'source-2',proxyName:'Another'});const req=cache.begin(original,targets(first,second),100,5000)!
 assert.equal(cache.accept(receipt(req,{target:second}),original,110),true)
 const {latencyMs,...missing}=receipt(req)
 assert.equal(latencyMs,42)
 assert.equal(cache.accept(Object.freeze(missing),original,120),false)
 assert.equal(cache.accept(receipt(req),original,130),false)
 assert.deepEqual(cache.read(first,original,140),unknown)
 assert.equal(cache.read(second,original,150).status,'MEASURED')
})

test('secure owner incarnation unavailable: no predictable fallback and no measurement round',t=>{
 t.mock.method(globalThis.crypto,'randomUUID',()=>{throw Error('fixture crypto unavailable')})
 const cache=createLatencyReceiptCache()
 assert.equal(cache.begin(original,targets(first),100,5000),null)
 assert.deepEqual(cache.read(first,original,110),unknown)
})

test('foreign malformed descriptor and malformed query cannot erase valid correlated sample',()=>{
 const {cache,request}=fixture();assert.equal(cache.accept(receipt(request),original,110),true)
 const foreign=new Proxy(receipt(request,{requestId:request.requestId+1}),{getOwnPropertyDescriptor(){throw Error('foreign descriptor')}})
 assert.equal(cache.accept(foreign,original,120),false)
 assert.equal(cache.read(first,original,130).status,'MEASURED')
 const badTarget=new Proxy(target({nodeId:'foreign'}),{getOwnPropertyDescriptor(){throw Error('foreign query')}})
 assert.deepEqual(cache.read(badTarget,original,140),unknown)
 assert.equal(cache.read(first,original,150).status,'MEASURED')
})
