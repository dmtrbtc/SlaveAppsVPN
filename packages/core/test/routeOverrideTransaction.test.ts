import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import type { AppliedRouteStamp } from '@slave-vpn/routing'
import type { OverridePlan, OverrideTransactionState, OverrideNativeFence, OverrideTransition, OverridePreparedCompilation, OverrideNativeResult, OverrideRule, ExplicitOverrideApproval } from '../src/routing/routeOverrideTransaction.js'

const require = createRequire(import.meta.url)
const { hashOverrideRules, hashOverrideState, canCommitOverrideState, verifyOverridePreSideEffect, planExactOverride, planExactOverrideUndo, authorizeExactOverride, claimExactOverrideDispatch,
  markExactOverrideInterrupted, recordExactOverrideNativeResult, cancelPreparedExactOverride } = require('../dist/cjs/routing/routeOverrideTransaction.js') as typeof import('../src/routing/routeOverrideTransaction.js')

const broad: OverrideRule = { id: 'broad', domain: 'example.com', matchType: 'suffix', action: 'proxy' }
const existing: OverrideRule = { id: 'existing', domain: 'mail.example.com', matchType: 'exact', action: 'direct' }
const legacy: OverrideRule = { id: 'legacy', domain: 'пример.рф', matchType: 'suffix', action: 'direct' }
const unrelated: OverrideRule = { id: 'other', domain: 'other.example.net', matchType: 'exact', action: 'reject' }
const originals = [broad, existing, legacy, unrelated]
const stamp: AppliedRouteStamp = { instanceId: 'native-instance', generation: 7, configSha256: 'a'.repeat(64), rulesSha256: 'b'.repeat(64),
  selectorSha256: 'c'.repeat(64), routingRevision: 1, dnsRevision: 1, providerRevision: 1, admissionRevision: 1, selectionRevision: 1 }
const expectedRulesSha = 'e'.repeat(64)
const configFor = (p: OverridePlan) => p.baseStamp.configSha256 === 'f'.repeat(64) ? '8'.repeat(64) : 'f'.repeat(64)
const effectiveFor = (p: OverridePlan) => p.baseStamp.rulesSha256 === expectedRulesSha ? '9'.repeat(64) : expectedRulesSha
const req = { operationId: 'op-1', hostname: 'mail.example.com', scope: 'exact' as const, action: 'proxy' as const, newRuleId: 'allocated-new' }
const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T

async function fixture(rules: readonly OverrideRule[] = originals) {
  const state: OverrideTransactionState = { journalRevision: 1, settingsRevision: 1, rules: copy(rules), activeOperationId: null, records: [] }
  const native: OverrideNativeFence = { provenance: 'native-current-route-edit', kernel: 'mihomo', routingMode: 'rule', status: 'running', transitioning: false,
    stamp: copy(stamp), appliedSettingsRevision: state.settingsRevision, appliedUserRulesSha256: await hashOverrideRules(state.rules) }
  return { state, native }
}
function planOf(result: Awaited<ReturnType<typeof planExactOverride>>): OverridePlan {
  assert.equal(result.kind, 'PLAN', JSON.stringify(result)); if (result.kind !== 'PLAN') throw new Error('test plan expected'); return result.plan
}
function commitOf(result: OverrideTransition): Extract<OverrideTransition, { kind: 'COMMIT' }> {
  assert.equal(result.kind, 'COMMIT', JSON.stringify(result)); if (result.kind !== 'COMMIT') throw new Error('test commit expected'); return result
}
function approve(plan: OverridePlan): ExplicitOverrideApproval { return { ownerApproved: true, operationId: plan.operationId, intentSha256: plan.intentSha256, activePreview: { operationId: plan.operationId, intentSha256: plan.intentSha256, hostname: plan.hostname, scope: plan.scope, kind: plan.kind, action: plan.delta.after?.action ?? null, undoOf: plan.undoOf, expectedEffectiveRulesSha256: effectiveFor(plan), expectedConfigSha256:configFor(plan), expectedSelectorSha256:plan.baseStamp.selectorSha256 } } }
function id(state: OverrideTransactionState, plan: OverridePlan) { return { operationId: plan.operationId, intentSha256: plan.intentSha256, expectedJournalRevision: state.journalRevision } }
function compile(state: OverrideTransactionState, plan: OverridePlan, effective = effectiveFor(plan)): OverridePreparedCompilation {
  return { provenance: 'privileged-route-edit-compile', operationId: plan.operationId, intentSha256: plan.intentSha256,
    desiredRevision: state.settingsRevision, desiredUserRulesSha256: plan.afterRulesSha256, expectedEffectiveRulesSha256: effective, expectedConfigSha256:configFor(plan), expectedSelectorSha256:plan.baseStamp.selectorSha256, ruleIntentVerified: true, unrelatedStatePreserved:true }
}
function preCompile(state: OverrideTransactionState, plan: OverridePlan, effective = effectiveFor(plan)): OverridePreparedCompilation {
  return compile({ ...state, settingsRevision: state.settingsRevision + 1 }, plan, effective)
}
function authorize(state: OverrideTransactionState, native: OverrideNativeFence | null, plan: OverridePlan, approval: ExplicitOverrideApproval,
  compilation: OverridePreparedCompilation | null = preCompile(state, plan)) {
  return authorizeExactOverride(state, native, plan, approval, compilation)
}
function acceptedFence(state: OverrideTransactionState, plan: OverridePlan, effective = effectiveFor(plan)): OverrideNativeFence {
  return { provenance: 'native-current-route-edit', kernel: 'mihomo', routingMode: 'rule', status: 'running', transitioning: false,
    stamp: { ...plan.baseStamp, generation: plan.baseStamp.generation + 1, configSha256: configFor(plan), rulesSha256: effective, routingRevision: plan.baseStamp.routingRevision + 1 },
    appliedSettingsRevision: state.settingsRevision, appliedUserRulesSha256: plan.afterRulesSha256 }
}
function ack(state: OverrideTransactionState, plan: OverridePlan, outcome: OverrideNativeResult['outcome'], native: OverrideNativeFence): OverrideNativeResult {
  return { provenance: 'native-route-edit-result', operationId: plan.operationId, intentSha256: plan.intentSha256, desiredRevision: state.settingsRevision,
    desiredUserRulesSha256: plan.afterRulesSha256, outcome, unrelatedStatePreserved:true, stamp: native.stamp }
}
async function prepared(request: typeof req = req, originalRules = originals) {
  const f = await fixture(originalRules)
  const plan = planOf(await planExactOverride(f.state, f.native, request))
  const authorized = commitOf(await authorize(f.state, f.native, plan, approve(plan)))
  return { ...f, plan, prepared: authorized.next, authorized }
}
async function claimed(request: typeof req = req, originalRules = originals) {
  const f = await prepared(request, originalRules)
  const c = commitOf(await claimExactOverrideDispatch(f.prepared, f.native, id(f.prepared, f.plan), compile(f.prepared, f.plan)))
  return { ...f, claimed: c.next, claim: c }
}
async function applied(request: typeof req = req, originalRules = originals) {
  const f = await claimed(request, originalRules)
  const current = acceptedFence(f.claimed, f.plan)
  const c = commitOf(await recordExactOverrideNativeResult(f.claimed, current, id(f.claimed, f.plan), ack(f.claimed, f.plan, 'accepted', current)))
  return { ...f, current, applied: c.next, accepted: c }
}
const reject = (reason: string) => ({ kind: 'REFUSED', reason })

test('preview is read-only, scope exact, replacement keeps literal rule ID/order and plan digest binds all relevant state', async () => {
  const f = await fixture(), before = JSON.stringify(f.state)
  const p = planOf(await planExactOverride(f.state, f.native, req))
  assert.deepEqual(p.delta, { index: 1, before: existing, after: { ...existing, action: 'proxy' } })
  assert.equal(p.scope, 'exact')
  assert.equal(p.beforeRulesSha256, hash(JSON.stringify(originals.map(x => [x.id,x.domain,x.matchType,x.action]))))
  const st = [stamp.instanceId,stamp.generation,stamp.configSha256,stamp.rulesSha256,stamp.selectorSha256,stamp.routingRevision,stamp.dnsRevision,stamp.providerRevision,stamp.admissionRevision,stamp.selectionRevision]
  const tuple = (r: OverrideRule | null) => r ? [r.id,r.domain,r.matchType,r.action] : null
  assert.equal(p.intentSha256, hash(JSON.stringify(['slave-route-exact-v2',p.operationId,p.kind,p.undoOf,p.scope,p.hostname,p.expectedJournalRevision,p.expectedStateSha256,p.expectedSettingsRevision,st,p.beforeRulesSha256,p.afterRulesSha256,p.delta.index,tuple(p.delta.before),tuple(p.delta.after)])))
  assert.ok(Object.isFrozen(p) && Object.isFrozen(p.delta) && Object.isFrozen(p.baseStamp))
  assert.equal(JSON.stringify(f.state), before)
})

test('preview refuses noncanonical raw URL/broad target, duplicate literal exact target and unsupported native state; no-op does not mutate', async () => {
  const f = await fixture()
  for (const hostname of ['*.example.com', 'https://example.com/path', 'EXAMPLE.com', '127.0.0.1', 'пример.рф']) {
    assert.deepEqual(await planExactOverride(f.state, f.native, { ...req, hostname }), reject('invalid'))
  }
  assert.deepEqual(await planExactOverride(f.state, f.native, { ...req, scope: 'suffix' } as unknown as typeof req), reject('invalid'))
  assert.deepEqual(await planExactOverride(f.state, null, req), reject('native-unverified'))
  assert.deepEqual(await planExactOverride(f.state, { ...f.native, routingMode: 'global' } as unknown as OverrideNativeFence, req), reject('native-unverified'))
  assert.deepEqual(await planExactOverride(f.state, f.native, { ...req, action: 'direct' }), { kind: 'UNCHANGED' })
  assert.deepEqual(await planExactOverride(f.state, null, { ...req, action: 'direct' }), reject('native-unverified'))
  const duplicate = await fixture([...originals, { ...existing, id: 'duplicate' }])
  assert.deepEqual(await planExactOverride(duplicate.state, duplicate.native, req), reject('target-conflict'))
})

test('unknown stored metadata is refused; max 200 rules permits replacement but not creation; new ID collision rejected', async () => {
  const f = await fixture([...originals, ...Array.from({ length: 196 }, (_, i): OverrideRule => ({ id: `rule-${i}`, domain: `host-${i}.example.net`, matchType: 'exact', action: 'proxy' }))])
  assert.equal(f.state.rules.length, 200)
  assert.equal((await planExactOverride(f.state, f.native, req)).kind, 'PLAN')
  assert.deepEqual(await planExactOverride(f.state, f.native, { ...req, hostname: 'new.example.com' }), reject('limit'))
  const small = await fixture()
  assert.deepEqual(await planExactOverride(small.state, small.native, { ...req, hostname: 'new.example.com', newRuleId: broad.id }), reject('target-conflict'))
  const corrupt = { ...small.state, rules: [{ ...broad, protected: true }, existing] }
  assert.deepEqual(await planExactOverride(corrupt, small.native, req), reject('invalid'))
  assert.deepEqual(await planExactOverride({ ...small.state, rules: [broad, { ...existing, id: broad.id }] }, small.native, req), reject('invalid'))
})

test('authorization requires explicit exact approval and refuses tampered plan/hash or changed native stamp', async () => {
  const f = await fixture(), p = planOf(await planExactOverride(f.state, f.native, req))
  assert.deepEqual(await authorize(f.state, f.native, p, { ...approve(p), ownerApproved: false } as unknown as ExplicitOverrideApproval), reject('approval-required'))
  assert.deepEqual(await authorize(f.state, f.native, p, { ...approve(p), intentSha256: 'a'.repeat(64) }), reject('approval-required'))
  assert.deepEqual(await authorize(f.state, f.native, { ...p, hostname: 'other.example' }, approve(p)), reject('invalid'))
  assert.deepEqual(await authorize(f.state, f.native, { ...p, delta: { ...p.delta, after: { ...p.delta.after!, action: 'reject' } } }, approve(p)), reject('invalid'))
  assert.deepEqual(await authorize(f.state, { ...f.native, stamp: { ...stamp, dnsRevision: 2 } }, p, approve(p)), reject('native-unverified'))
  assert.deepEqual(await authorize(f.state, { ...f.native, appliedUserRulesSha256: 'f'.repeat(64) }, p, approve(p)), reject('native-unverified'))
})

test('CAS stale revisions or out-of-band changed list refuse approval even without revision bump', async () => {
  const f = await fixture(), p = planOf(await planExactOverride(f.state, f.native, req))
  assert.deepEqual(await authorize({ ...f.state, journalRevision: 2 }, f.native, p, approve(p)), reject('stale'))
  assert.deepEqual(await authorize({ ...f.state, settingsRevision: 2 }, f.native, p, approve(p)), reject('stale'))
  assert.deepEqual(await authorize({ ...f.state, rules: [existing,broad,legacy,unrelated] }, f.native, p, approve(p)), reject('stale'))
})

test('authorization produces only a durable PREPARED CAS proposal; preserves originals; replay/conflict never dispatch', async () => {
  const f = await prepared(), c = f.authorized
  assert.equal(c.expectedJournalRevision, 1)
  assert.equal(c.next.journalRevision, 2)
  assert.equal(c.next.settingsRevision, 2)
  assert.equal(c.receipt.status, 'PREPARED')
  assert.equal(c.dispatch, undefined)
  assert.deepEqual(c.next.rules, [broad,{ ...existing, action: 'proxy' },legacy,unrelated])
  assert.deepEqual(f.state.rules, originals)
  assert.equal(c.next.activeOperationId, f.plan.operationId)
  assert.ok(Object.isFrozen(c.next) && Object.isFrozen(c.next.rules) && Object.isFrozen(c.next.records[0]))
  assert.equal((await authorize(c.next, f.native, f.plan, approve(f.plan))).kind, 'REPLAY')
  const other = planOf(await planExactOverride(f.state, f.native, { ...req, action: 'reject' }))
  assert.deepEqual(await authorize(c.next, f.native, other, approve(other)), reject('operation-conflict'))
  assert.deepEqual(await planExactOverride(c.next, f.native, { ...req, operationId: 'op-2' }), reject('busy'))
})

test('two proposals from same state can be computed but durable CAS allows one winner; loser cannot authorize against new state', async () => {
  const f = await fixture()
  const p1 = planOf(await planExactOverride(f.state, f.native, req))
  const p2 = planOf(await planExactOverride(f.state, f.native, { ...req, operationId: 'op-2', hostname: 'new.example.net' }))
  const c1 = commitOf(await authorize(f.state, f.native, p1, approve(p1)))
  const c2 = commitOf(await authorize(f.state, f.native, p2, approve(p2)))
  let durable = f.state
  async function cas(c: Extract<OverrideTransition, {kind:'COMMIT'}>) { if (!await canCommitOverrideState(durable,c)) return false; durable = c.next; return true }
  assert.equal(await cas(c1), true); assert.equal(await cas(c2), false)
  assert.deepEqual(await authorize(durable, f.native, p2, approve(p2)), reject('busy'))
})

test('dispatch claim requires verified exact compilation hash, prior native stamp and current desired revision; one committed claim only', async () => {
  const f = await prepared(), c = compile(f.prepared, f.plan), command = id(f.prepared, f.plan)
  for (const bad of [null, { ...c, desiredRevision: 99 }, { ...c, desiredUserRulesSha256: 'd'.repeat(64) }, { ...c, expectedEffectiveRulesSha256: stamp.rulesSha256 },
    { ...c, ruleIntentVerified: false } as unknown as OverridePreparedCompilation]) {
    assert.deepEqual(await claimExactOverrideDispatch(f.prepared, f.native, command, bad), reject('native-unverified'))
  }
  assert.deepEqual(await claimExactOverrideDispatch(f.prepared, f.native, { ...command, expectedJournalRevision: 1 }, c), reject('stale'))
  assert.deepEqual(await claimExactOverrideDispatch(f.prepared, { ...f.native, stamp: { ...stamp, generation: 8 } }, command, c), reject('native-unverified'))
  const claim = commitOf(await claimExactOverrideDispatch(f.prepared, f.native, command, c))
  assert.equal(claim.receipt.status, 'CLAIMED')
  assert.deepEqual(claim.dispatch, { operationId: f.plan.operationId, intentSha256: f.plan.intentSha256, desiredRevision: f.prepared.settingsRevision, desiredUserRulesSha256: f.plan.afterRulesSha256, expectedEffectiveRulesSha256: expectedRulesSha, expectedConfigSha256:configFor(f.plan),expectedSelectorSha256:f.plan.baseStamp.selectorSha256 })
  assert.equal(claim.next.settingsRevision, f.prepared.settingsRevision)
  const replay = await claimExactOverrideDispatch(claim.next, f.native, command, c)
  assert.equal(replay.kind, 'REPLAY'); assert.ok(!('dispatch' in replay))
})

test('native result before durable dispatch claim is refused; success must be exact operation/current new accepted generation', async () => {
  const f = await claimed(), current = acceptedFence(f.claimed, f.plan)
  const good = ack(f.claimed, f.plan, 'accepted', current)
  assert.deepEqual(await recordExactOverrideNativeResult(f.prepared, current, id(f.prepared, f.plan), good), reject('stale'))
  const c = commitOf(await recordExactOverrideNativeResult(f.claimed, current, id(f.claimed, f.plan), good))
  assert.equal(c.receipt.status, 'APPLIED'); assert.equal(c.next.activeOperationId, null)
  assert.equal(c.dispatch, undefined); assert.deepEqual(c.next.rules, f.claimed.rules)
  assert.deepEqual(c.next.records[0]!.acceptedStamp, current.stamp)
  const duplicate = await recordExactOverrideNativeResult(c.next, current, id(f.claimed, f.plan), good)
  assert.equal(duplicate.kind, 'REPLAY'); assert.ok(!('dispatch' in duplicate))
})

test('successful-looking but unverified/mismatched ACK stays UNKNOWN; never infer acceptance from generation alone', async () => {
  const f = await claimed(), current = acceptedFence(f.claimed, f.plan), good = ack(f.claimed, f.plan, 'accepted', current)
  const oldGen = { ...current, stamp: { ...current.stamp, generation: stamp.generation } }
  const wrongDigest = acceptedFence(f.claimed, f.plan, '1'.repeat(64))
  for (const [native, result] of [[null, good], [current, null], [current, { ...good, operationId: 'another-op' }],
    [current, { ...good, intentSha256: '1'.repeat(64) }], [current, { ...good, desiredRevision: 99 }],
    [current, { ...good, desiredUserRulesSha256: '1'.repeat(64) }], [oldGen, ack(f.claimed,f.plan,'accepted',oldGen)],
    [wrongDigest, ack(f.claimed,f.plan,'accepted',wrongDigest)], [{ ...current, stamp: { ...current.stamp, selectionRevision: 2 } }, good],
    [{ ...current, stamp: { ...current.stamp, instanceId: 'restarted' } }, good]] as [OverrideNativeFence|null, OverrideNativeResult|null][]) {
    const c=commitOf(await recordExactOverrideNativeResult(f.claimed,native,id(f.claimed,f.plan),result))
    assert.equal(c.receipt.status,'UNKNOWN'); assert.equal(c.dispatch,undefined); assert.deepEqual(c.next.rules,f.claimed.rules); assert.equal(c.next.activeOperationId,f.plan.operationId)
  }
})

test('interrupted claim becomes UNKNOWN, never retry; reconciliation can prove accepted result with no new dispatch', async () => {
  const f = await claimed()
  const interrupted = commitOf(await markExactOverrideInterrupted(f.claimed, id(f.claimed,f.plan)))
  assert.equal(interrupted.receipt.status,'UNKNOWN'); assert.equal(interrupted.dispatch,undefined)
  assert.deepEqual(await planExactOverride(interrupted.next,f.native,{ ...req, operationId:'op-2' }),reject('busy'))
  const replay = await claimExactOverrideDispatch(interrupted.next,f.native,id(interrupted.next,f.plan),compile(f.prepared,f.plan))
  assert.equal(replay.kind,'REPLAY'); assert.ok(!('dispatch' in replay))
  const current = acceptedFence(interrupted.next,f.plan)
  const reconciled=commitOf(await recordExactOverrideNativeResult(interrupted.next,current,id(interrupted.next,f.plan),ack(interrupted.next,f.plan,'accepted',current)))
  assert.equal(reconciled.receipt.status,'APPLIED'); assert.equal(reconciled.dispatch,undefined)
})

test('verified rejection restores only prior desired rule at same old native generation; no kernel rollback dispatch', async () => {
  const f = await claimed()
  const c = commitOf(await recordExactOverrideNativeResult(f.claimed,f.native,id(f.claimed,f.plan),ack(f.claimed,f.plan,'rejected',f.native)))
  assert.equal(c.receipt.status,'REJECTED_ROLLED_BACK'); assert.equal(c.dispatch,undefined)
  assert.deepEqual(c.next.rules,originals); assert.equal(c.next.settingsRevision,f.claimed.settingsRevision+1)
  assert.equal(c.next.activeOperationId,null)
  assert.deepEqual(await planExactOverride(c.next,f.native,{ ...req, operationId:'op-2' }),reject('native-unverified'))
})

test('reject/accept with newer desired edits or changed native generation never rolls back protected rules', async () => {
  const f = await claimed()
  const newer = { ...f.claimed, journalRevision:f.claimed.journalRevision+1, settingsRevision:f.claimed.settingsRevision+1,
    rules:[...f.claimed.rules,{ id:'newer',domain:'newer.example.net',matchType:'exact' as const,action:'proxy' as const }] }
  assert.deepEqual(await recordExactOverrideNativeResult(newer,f.native,id(f.claimed,f.plan),ack(f.claimed,f.plan,'rejected',f.native)),reject('stale'))
  const c=commitOf(await recordExactOverrideNativeResult(newer,f.native,id(newer,f.plan),ack(f.claimed,f.plan,'rejected',f.native)))
  assert.equal(c.receipt.status,'UNKNOWN');assert.equal(c.receipt.detail,'desired-changed');assert.deepEqual(c.next.rules,newer.rules)
  const changedNative={ ...f.native, stamp:{ ...stamp, generation:stamp.generation+1 } }
  const d=commitOf(await recordExactOverrideNativeResult(f.claimed,changedNative,id(f.claimed,f.plan),ack(f.claimed,f.plan,'rejected',f.native)))
  assert.equal(d.receipt.status,'UNKNOWN');assert.deepEqual(d.next.rules,f.claimed.rules)
})

test('explicit undo of replacement restores exact old rule with new operation/hash; previous receipt immutable', async () => {
  const f=await applied(), u=planOf(await planExactOverrideUndo(f.applied,f.current,{operationId:'undo-1',undoOf:f.plan.operationId}))
  assert.notEqual(u.intentSha256,f.plan.intentSha256);assert.deepEqual(u.delta,{index:1,before:{...existing,action:'proxy'},after:existing})
  assert.deepEqual(await authorize(f.applied,f.current,u,{...approve(u),ownerApproved:false} as unknown as ExplicitOverrideApproval),reject('approval-required'))
  const a=commitOf(await authorize(f.applied,f.current,u,approve(u)));assert.deepEqual(a.next.rules,originals)
  const c=commitOf(await claimExactOverrideDispatch(a.next,f.current,id(a.next,u),compile(a.next,u,'9'.repeat(64))))
  const native=acceptedFence(c.next,u,'9'.repeat(64));const result=commitOf(await recordExactOverrideNativeResult(c.next,native,id(c.next,u),ack(c.next,u,'accepted',native)))
  assert.equal(result.receipt.status,'APPLIED');assert.deepEqual(result.next.rules,originals)
  assert.equal(result.next.records[0]!.status,'APPLIED');assert.equal(result.next.records[1]!.plan.undoOf,f.plan.operationId)
})

test('undo of new exact exception removes only allocated rule, restoring broad inheritance; cannot undo after another generation or revision', async () => {
  const f=await applied({...req,hostname:'video.example.com'})
  assert.deepEqual(f.applied.rules,[...originals,{id:req.newRuleId,domain:'video.example.com',matchType:'exact',action:'proxy'}])
  const u=planOf(await planExactOverrideUndo(f.applied,f.current,{operationId:'undo-new',undoOf:f.plan.operationId}))
  assert.equal(u.delta.after,null);assert.equal(u.delta.index,originals.length)
  const a=commitOf(await authorize(f.applied,f.current,u,approve(u)));assert.deepEqual(a.next.rules,originals)
  assert.deepEqual(await planExactOverrideUndo(f.applied,{...f.current,stamp:{...f.current.stamp,providerRevision:2}},{operationId:'undo-stale',undoOf:f.plan.operationId}),reject('undo-unavailable'))
  assert.deepEqual(await planExactOverrideUndo({...f.applied,settingsRevision:f.applied.settingsRevision+1},f.current,{operationId:'undo-stale',undoOf:f.plan.operationId}),reject('undo-unavailable'))
})

test('intent/corrupt journal active operation mismatch cannot dispatch; async snapshot is copied before hash', async () => {
  const f=await prepared()
  const altered={...f.prepared,records:[{...f.prepared.records[0]!,plan:{...f.plan,hostname:'altered.example'}}]}
  assert.deepEqual(await claimExactOverrideDispatch(altered,f.native,id(f.prepared,f.plan),compile(f.prepared,f.plan)),reject('invalid'))
  assert.deepEqual(await claimExactOverrideDispatch({...f.prepared,activeOperationId:null},f.native,id(f.prepared,f.plan),compile(f.prepared,f.plan)),reject('invalid'))
  const x=await fixture(); const mutable=copy(x.state) as {journalRevision:number;settingsRevision:number;rules:OverrideRule[];activeOperationId:string|null;records:[]}
  const pending=planExactOverride(mutable,x.native,req);mutable.rules.reverse();const original=planOf(await pending)
  assert.equal(original.beforeRulesSha256,await hashOverrideRules(x.state.rules))
})


test('trusted latest preview/current controls gate refuses old click after changed host/action or supersession', async () => {
  const f=await fixture(), p=planOf(await planExactOverride(f.state,f.native,req)), a=approve(p)
  for(const delta of [{hostname:'changed.example'}, {action:'reject' as const}, {operationId:'newer'}, {intentSha256:'c'.repeat(64)}, {kind:'undo' as const}]) {
    assert.deepEqual(await authorize(f.state,f.native,p,{...a,activePreview:{...a.activePreview,...delta}}),reject('stale'))
  }
  assert.deepEqual(await authorize(f.state,f.native,p,{...a,activePreview:null} as unknown as ExplicitOverrideApproval),reject('stale'))
})

test('journal acceptance metadata mismatch fails closed before undo or replay', async () => {
  const f=await applied(), original=f.applied.records[0]!
  const corrupted={...f.applied,records:[{...original,expectedEffectiveRulesSha256:'1'.repeat(64)}]}
  assert.deepEqual(await planExactOverrideUndo(corrupted,f.current,{operationId:'undo-corrupt',undoOf:f.plan.operationId}),reject('invalid'))
  assert.deepEqual(await authorize(corrupted,f.current,f.plan,approve(f.plan)),reject('invalid'))
})


test('authorization refuses unverified or changed effective compiler proof before any desired/journal commit', async () => {
  const f=await fixture(), p=planOf(await planExactOverride(f.state,f.native,req)), a=approve(p), c=preCompile(f.state,p)
  for(const wrong of [null,{...c,expectedEffectiveRulesSha256:'2'.repeat(64)},{...c,desiredRevision:99},{...c,ruleIntentVerified:false} as unknown as OverridePreparedCompilation]) {
    assert.deepEqual(await authorize(f.state,f.native,p,a,wrong),reject('native-unverified'))
  }
  assert.deepEqual(f.state.rules,originals);assert.equal(f.state.records.length,0)
  const prepared=commitOf(await authorize(f.state,f.native,p,a,c)).next
  assert.equal(prepared.records[0]!.expectedEffectiveRulesSha256,c.expectedEffectiveRulesSha256)
  assert.deepEqual(await claimExactOverrideDispatch(prepared,f.native,id(prepared,p),{...compile(prepared,p),expectedEffectiveRulesSha256:'2'.repeat(64)}),reject('native-unverified'))
})

test('owner can cancel only never-claimed PREPARED with exact old native stamp and desired revision/hash', async () => {
  const f=await prepared(), command={...id(f.prepared,f.plan),ownerApproved:true as const}
  assert.deepEqual(await cancelPreparedExactOverride(f.prepared,f.native,{...command,ownerApproved:false} as unknown as typeof command),reject('approval-required'))
  assert.deepEqual(await cancelPreparedExactOverride(f.prepared,{...f.native,stamp:{...stamp,generation:8}},command),reject('native-unverified'))
  const cancelled=commitOf(await cancelPreparedExactOverride(f.prepared,f.native,command))
  assert.equal(cancelled.receipt.status,'CANCELLED_ROLLED_BACK');assert.deepEqual(cancelled.next.rules,originals);assert.equal(cancelled.dispatch,undefined)
  assert.equal((await claimExactOverrideDispatch(cancelled.next,f.native,id(cancelled.next,f.plan),compile(f.prepared,f.plan))).kind,'REPLAY')
  const g=await claimed();assert.deepEqual(await cancelPreparedExactOverride(g.claimed,g.native,{...id(g.claimed,g.plan),ownerApproved:true}),reject('busy'))
})

test('serialization hooks/accessors, symbols, extras and sparse arrays fail before approval or protected metadata loss', async () => {
  const f=await fixture(), p=planOf(await planExactOverride(f.state,f.native,req)), a=approve(p)
  let calls=0
  const hooked={...a,ownerApproved:false,toJSON(){calls++;return a}}
  assert.deepEqual(await authorize(f.state,f.native,p,hooked as unknown as ExplicitOverrideApproval),reject('invalid'))
  const protectedRule={...broad,protected:true,toJSON(){calls++;return broad}}
  assert.deepEqual(await authorize({...f.state,rules:[protectedRule,...originals.slice(1)]},f.native,p,a),reject('invalid'))
  const accessor={...a};Object.defineProperty(accessor,'ownerApproved',{enumerable:true,get(){calls++;return true}})
  assert.deepEqual(await authorize(f.state,f.native,p,accessor),reject('invalid'))
  assert.equal(calls,0)
  assert.deepEqual(await authorize({...f.state,extra:true} as OverrideTransactionState,f.native,p,a),reject('invalid'))
  const symbol=Symbol(); assert.deepEqual(await authorize({...f.state,[symbol]:true} as OverrideTransactionState,f.native,p,a),reject('invalid'))
  const sparse=[...originals]; delete sparse[1];assert.deepEqual(await authorize({...f.state,rules:sparse},f.native,p,a),reject('invalid'))
  const hidden={...broad};Object.defineProperty(hidden,'protected',{value:true,enumerable:false})
  assert.deepEqual(await authorize({...f.state,rules:[hidden,...originals.slice(1)]},f.native,p,a),reject('invalid'))
})
test('full CAS identity refuses out-of-band settings, rules or journal changes without journal revision bump', async () => {
  const f=await prepared(), c=f.authorized
  assert.ok(await canCommitOverrideState(f.state,c))
  assert.equal(await canCommitOverrideState({...f.state,settingsRevision:2},c),false)
  assert.equal(await canCommitOverrideState({...f.state,rules:[...originals].reverse()},c),false)
  const g=await applied(), u=planOf(await planExactOverrideUndo(g.applied,g.current,{operationId:'undo-cas',undoOf:g.plan.operationId}))
  const next=commitOf(await authorize(g.applied,g.current,u,approve(u)))
  const changed={...g.applied,records:[{...g.applied.records[0]!,acceptedStamp:{...g.current.stamp,generation:g.current.stamp.generation+1}}]}
  assert.equal(await canCommitOverrideState(changed,next),false)
  assert.deepEqual(await authorize(changed,g.current,u,approve(u)),reject('stale'))
})
test('claim pre-side-effect fence needs exact durable committed state, old current native generation and complete compilation', async () => {
  const f=await claimed(), d=f.claim.dispatch!, c=compile(f.claimed,f.plan), digest=await hashOverrideState(f.claimed)
  assert.equal(await verifyOverridePreSideEffect(f.claimed,f.native,d,c,digest),true)
  assert.equal(await verifyOverridePreSideEffect(f.claimed,{...f.native,stamp:{...stamp,generation:8}},d,c,digest),false)
  assert.equal(await verifyOverridePreSideEffect({...f.claimed,settingsRevision:3},f.native,d,c,digest),false)
  assert.equal(await verifyOverridePreSideEffect(f.claimed,f.native,{...d,expectedConfigSha256:'2'.repeat(64)},c,digest),false)
  assert.equal(await verifyOverridePreSideEffect(f.claimed,f.native,d,{...c,unrelatedStatePreserved:false} as unknown as OverridePreparedCompilation,digest),false)
  const interrupted=commitOf(await markExactOverrideInterrupted(f.claimed,id(f.claimed,f.plan)))
  assert.equal(await verifyOverridePreSideEffect(interrupted.next,f.native,d,c,await hashOverrideState(interrupted.next)),false)
})
test('complete effective artifact binding and operation attestation; revision regressions/changes never APPLIED', async () => {
  const f=await claimed(), current=acceptedFence(f.claimed,f.plan)
  for(const delta of [{configSha256:'2'.repeat(64)},{selectorSha256:'2'.repeat(64)},{routingRevision:1},{dnsRevision:2},{providerRevision:2},{admissionRevision:2},{selectionRevision:2}]){
    const changed={...current,stamp:{...current.stamp,...delta}}
    assert.equal(commitOf(await recordExactOverrideNativeResult(f.claimed,changed,id(f.claimed,f.plan),ack(f.claimed,f.plan,'accepted',changed))).receipt.status,'UNKNOWN')
  }
  const bad={...ack(f.claimed,f.plan,'accepted',current),unrelatedStatePreserved:false} as unknown as OverrideNativeResult
  assert.equal(commitOf(await recordExactOverrideNativeResult(f.claimed,current,id(f.claimed,f.plan),bad)).receipt.status,'UNKNOWN')
  const base={...stamp,routingRevision:5,dnsRevision:5,providerRevision:5,admissionRevision:5,selectionRevision:5}
  const fixture2=await fixture(), native={...fixture2.native,stamp:base}
  const p=planOf(await planExactOverride(fixture2.state,native,req))
  const a=commitOf(await authorize(fixture2.state,native,p,approve(p)))
  const claim=commitOf(await claimExactOverrideDispatch(a.next,native,id(a.next,p),compile(a.next,p)))
  for(const field of ['routingRevision','dnsRevision','providerRevision','admissionRevision','selectionRevision'] as const){
    const good=acceptedFence(claim.next,p), changed={...good,stamp:{...good.stamp,[field]:4}}
    assert.equal(commitOf(await recordExactOverrideNativeResult(claim.next,changed,id(claim.next,p),ack(claim.next,p,'accepted',changed))).receipt.status,'UNKNOWN')
  }
})
