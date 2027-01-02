import type { AppliedRouteStamp } from '@slave-vpn/routing'

/** Offline P4 contract. Only a privileged transaction owner supplies durable
 * JSON state, owner approval and verified native evidence. No storage, engine,
 * network or UI access. COMMIT is a CAS proposal, never a write/ACK. */
export type OverrideAction = 'proxy' | 'direct' | 'reject'
export interface OverrideRule {
  readonly id: string
  readonly domain: string
  readonly matchType: 'exact' | 'suffix'
  readonly action: OverrideAction
}

/** Independently verified native current evidence, not source YAML, settings
 * or HTTP reload success. Internal only, never populated by renderer input. */
export interface OverrideNativeFence {
  readonly provenance: 'native-current-route-edit'
  readonly kernel: 'mihomo'
  readonly routingMode: 'rule'
  readonly status: 'running'
  readonly transitioning: false
  readonly stamp: AppliedRouteStamp
  readonly appliedSettingsRevision: number
  readonly appliedUserRulesSha256: string
}
interface ExactDelta {
  readonly index: number
  readonly before: OverrideRule | null
  readonly after: OverrideRule | null
}
export interface OverridePlan {
  readonly operationId: string
  readonly kind: 'apply' | 'undo'
  readonly undoOf: string | null
  readonly scope: 'exact'
  readonly hostname: string
  readonly expectedJournalRevision: number
  readonly expectedStateSha256: string
  readonly expectedSettingsRevision: number
  readonly baseStamp: AppliedRouteStamp
  readonly beforeRulesSha256: string
  readonly afterRulesSha256: string
  readonly delta: ExactDelta
  readonly intentSha256: string
}
export type OverrideStatus = 'PREPARED' | 'CLAIMED' | 'UNKNOWN' | 'APPLIED' | 'REJECTED_ROLLED_BACK' | 'CANCELLED_ROLLED_BACK'
export interface OverrideRecord {
  readonly plan: OverridePlan
  readonly status: OverrideStatus
  readonly desiredRevision: number
  readonly expectedEffectiveRulesSha256: string
  readonly expectedConfigSha256: string
  readonly expectedSelectorSha256: string
  readonly acceptedStamp: AppliedRouteStamp | null
  readonly detail: 'awaiting-dispatch' | 'awaiting-native' | 'ambiguous-native-result' | 'desired-changed' | 'interrupted' | 'native-accepted' | 'native-rejected-rolled-back' | 'owner-cancelled-before-dispatch'
}
/** Commit this entire state atomically: desired rules list, both revisions and
 * operation journal. Never persist list and journal separately. */
export interface OverrideTransactionState {
  readonly journalRevision: number
  readonly settingsRevision: number
  readonly rules: readonly OverrideRule[]
  readonly activeOperationId: string | null
  readonly records: readonly OverrideRecord[]
}
export interface ExplicitOverrideApproval {
  readonly ownerApproved: true
  readonly operationId: string
  readonly intentSha256: string
  /** Independently captured latest preview and current controls at the owner
   * click by the privileged UI adapter. Never trust a renderer assertion. */
  readonly activePreview: {
    readonly operationId: string
    readonly intentSha256: string
    readonly hostname: string
    readonly scope: 'exact'
    readonly kind: 'apply' | 'undo'
    readonly action: OverrideAction | null
    readonly undoOf: string | null
    readonly expectedEffectiveRulesSha256: string
  readonly expectedConfigSha256: string
  readonly expectedSelectorSha256: string
  }
}
/** Privileged compiler proves that exact desired user list was compiled with
 * the reviewed intent (including exact target/remove, guard limitations) into
 * this effective ordered-rule digest. No renderer-provided proof. */
export interface OverridePreparedCompilation {
  readonly provenance: 'privileged-route-edit-compile'
  readonly operationId: string
  readonly intentSha256: string
  readonly desiredRevision: number
  readonly desiredUserRulesSha256: string
  readonly expectedEffectiveRulesSha256: string
  readonly expectedConfigSha256: string
  readonly expectedSelectorSha256: string
  readonly ruleIntentVerified: true
  readonly unrelatedStatePreserved: true
}
export interface OverrideNativeResult {
  readonly provenance: 'native-route-edit-result'
  readonly operationId: string
  readonly intentSha256: string
  readonly desiredRevision: number
  readonly desiredUserRulesSha256: string
  readonly outcome: 'accepted' | 'rejected' | 'unknown'
  readonly unrelatedStatePreserved: true
  readonly stamp?: AppliedRouteStamp
}
export interface OverrideReceipt {
  readonly operationId: string
  readonly intentSha256: string
  readonly status: OverrideStatus
  readonly desiredRevision: number
  readonly detail: OverrideRecord['detail']
}
export type OverrideRefusal = 'invalid' | 'busy' | 'stale' | 'approval-required' | 'operation-conflict' | 'target-conflict' | 'limit' | 'native-unverified' | 'undo-unavailable'
export type OverridePlanResult = { kind: 'PLAN'; plan: OverridePlan } | { kind: 'UNCHANGED' } | { kind: 'REFUSED'; reason: OverrideRefusal }
export interface OverrideDispatch {
  readonly operationId: string
  readonly intentSha256: string
  readonly desiredRevision: number
  readonly desiredUserRulesSha256: string
  readonly expectedEffectiveRulesSha256: string
  readonly expectedConfigSha256: string
  readonly expectedSelectorSha256: string
}
export type OverrideTransition =
  | { kind: 'REFUSED'; reason: OverrideRefusal }
  | { kind: 'REPLAY'; receipt: OverrideReceipt }
  | { kind: 'COMMIT'; expectedJournalRevision: number; expectedSettingsRevision: number; expectedRulesSha256: string; expectedStateSha256: string; next: OverrideTransactionState; receipt: OverrideReceipt;
      /** One-time dispatch may run only AFTER successful durable CAS commit
       * of CLAIMED. Never replay a command after crash or unknown ACK. */
      dispatch?: OverrideDispatch }

const MAX_RULES = 200
// Never evict idempotency records here. If journal cannot grow, refuse new
// operations until a separately reviewed durable archive/tombstone policy.
const MAX_RECORDS = 1000
const HASH = /^[a-f0-9]{64}$/
const ID = /^[A-Za-z0-9_-]{1,128}$/
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const ACTIVE = new Set<OverrideStatus>(['PREPARED', 'CLAIMED', 'UNKNOWN'])
const STATUS = new Set<OverrideStatus>(['PREPARED', 'CLAIMED', 'UNKNOWN', 'APPLIED', 'REJECTED_ROLLED_BACK', 'CANCELLED_ROLLED_BACK'])
const isHash = (value: unknown): value is string => typeof value === 'string' && value.length === 64 && HASH.test(value)
const isId = (value: unknown): value is string => typeof value === 'string' && value.trim() === value && ID.test(value)
const isRevision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value < Number.MAX_SAFE_INTEGER
const isAction = (value: unknown): value is OverrideAction => value === 'proxy' || value === 'direct' || value === 'reject'
const refused = (reason: OverrideRefusal): { kind: 'REFUSED'; reason: OverrideRefusal } => ({ kind: 'REFUSED', reason })

/** Trusted persisted JSON data only. Copy before any async hash; caller cannot
 * mutate the reducer's captured snapshot across a hashing yield. */
// Reject serialization hooks, accessors, symbols, sparse arrays, custom prototypes,
// non-JSON values and cycles BEFORE any reads or hash. Privileged adapter must
// decode trusted bytes, not pass Proxy objects from an untrusted realm.
function copy<T>(data: T): T {
  const active = new Set<object>()
  let count = 0
  function visit(value: unknown, depth: number): unknown {
    if (++count > 300000 || depth > 32) throw Error('Invalid capture size')
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
    if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return value
    if (typeof value !== 'object' || active.has(value)) throw Error('Invalid plain capture')
    const array = Array.isArray(value)
    if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) throw Error('Invalid prototype')
    active.add(value)
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const keys = Reflect.ownKeys(descriptors)
    const out: Record<string, unknown> | unknown[] = array ? [] : {}
    if (keys.some(k => typeof k !== 'string')) throw Error('Invalid key')
    if (array) {
      const length = descriptors.length?.value
      if (!Number.isSafeInteger(length) || length < 0 || length > 10000 || keys.length !== length + 1) throw Error('Invalid array')
      for (let i=0; i<length; i++) {
        const d = descriptors[String(i)]
        if (!d || !('value' in d) || !d.enumerable) throw Error('Invalid array item')
        ;(out as unknown[]).push(visit(d.value, depth+1))
      }
    } else {
      for (const key of (keys as string[]).sort()) {
        const d = descriptors[key]!
        if (key === 'toJSON' || key === '__proto__' || key === 'constructor' || key === 'prototype' || !('value' in d) || !d.enumerable) throw Error('Invalid data field')
        Object.defineProperty(out, key, { value: visit(d.value,depth+1), enumerable:true, writable:true, configurable:true })
      }
    }
    active.delete(value)
    return Object.freeze(out)
  }
  return visit(data, 0) as T
}
function keys(value: unknown, allowed: string): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === allowed.split(',').sort().join(',')
}
function freezeJson<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeJson(child)
    Object.freeze(value)
  }
  return value
}
function canonicalHost(hostname: unknown): hostname is string {
  if (typeof hostname !== 'string' || hostname.length > 253 || hostname.trim() !== hostname) return false
  const labels = hostname.split('.')
  if (labels.length < 2 || labels.some(x => !LABEL.test(x)) || !/[a-z]/.test(labels.at(-1)!)) return false
  try { return new URL(`http://${hostname}`).hostname === hostname } catch { return false }
}
function validRule(rule: OverrideRule | null): rule is OverrideRule {
  // Preserve literal legacy domains; never normalize any existing rule.
  // Unknown extra fields are refused rather than silently discarded on write.
  return !!rule && typeof rule === 'object' && Object.keys(rule).sort().join(',') === 'action,domain,id,matchType' &&
    typeof rule.id === 'string' && rule.id.length >= 1 && rule.id.length <= 256 && typeof rule.domain === 'string' &&
    rule.domain.length >= 1 && rule.domain.length <= 8192 && (rule.matchType === 'exact' || rule.matchType === 'suffix') && isAction(rule.action)
}
function validStamp(stamp: AppliedRouteStamp | null | undefined): stamp is AppliedRouteStamp {
  return !!stamp && keys(stamp,'instanceId,generation,configSha256,rulesSha256,selectorSha256,routingRevision,dnsRevision,providerRevision,admissionRevision,selectionRevision') && isId(stamp.instanceId) && isRevision(stamp.generation) && isHash(stamp.configSha256) &&
    isHash(stamp.rulesSha256) && isHash(stamp.selectorSha256) && isRevision(stamp.routingRevision) &&
    isRevision(stamp.dnsRevision) && isRevision(stamp.providerRevision) && isRevision(stamp.admissionRevision) && isRevision(stamp.selectionRevision)
}
function stampTuple(s: AppliedRouteStamp) {
  return [s.instanceId, s.generation, s.configSha256, s.rulesSha256, s.selectorSha256,
    s.routingRevision, s.dnsRevision, s.providerRevision, s.admissionRevision, s.selectionRevision] as const
}
function sameStamp(a: AppliedRouteStamp | null, b: AppliedRouteStamp | null): boolean {
  return validStamp(a) && validStamp(b) && JSON.stringify(stampTuple(a)) === JSON.stringify(stampTuple(b))
}
function ruleTuple(r: OverrideRule | null) { return r ? [r.id, r.domain, r.matchType, r.action] : null }
function sameRule(a: OverrideRule | null, b: OverrideRule | null): boolean {
  return JSON.stringify(ruleTuple(a)) === JSON.stringify(ruleTuple(b))
}
function sameDelta(a: ExactDelta, b: ExactDelta): boolean {
  return a.index === b.index && sameRule(a.before, b.before) && sameRule(a.after, b.after)
}
async function sha256(value: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('')
}
export async function hashOverrideRules(input: readonly OverrideRule[]): Promise<string> {
  const rules = copy(input)
  if (!Array.isArray(rules) || rules.length > MAX_RULES || !rules.every(validRule) || new Set(rules.map(r => r.id)).size !== rules.length)
    throw new Error('Invalid literal user rule list')
  return sha256(JSON.stringify(rules.map(ruleTuple)))
}
export async function hashOverrideState(input: OverrideTransactionState): Promise<string> {
  const state = copy(input)
  if (!await validState(state)) throw Error('Invalid durable state')
  return sha256(JSON.stringify(state))
}
/** Owner must run under the same exclusive writer/native lifecycle lock as
 * durable CAS. A false result means no side effect; never fall back to rev only. */
export async function canCommitOverrideState(input: OverrideTransactionState, proposal: OverrideTransition): Promise<boolean> {
  try {
    const state=copy(input), p=copy(proposal)
    return p.kind==='COMMIT' && state.journalRevision===p.expectedJournalRevision &&
      state.settingsRevision===p.expectedSettingsRevision && await hashOverrideRules(state.rules)===p.expectedRulesSha256 &&
      await hashOverrideState(state)===p.expectedStateSha256
  } catch { return false }
}
function planEncoding(plan: Omit<OverridePlan, 'intentSha256'>): string {
  return JSON.stringify(['slave-route-exact-v2', plan.operationId, plan.kind, plan.undoOf, plan.scope, plan.hostname,
    plan.expectedJournalRevision, plan.expectedStateSha256, plan.expectedSettingsRevision, stampTuple(plan.baseStamp), plan.beforeRulesSha256, plan.afterRulesSha256,
    plan.delta.index, ruleTuple(plan.delta.before), ruleTuple(plan.delta.after)])
}
async function validPlan(plan: OverridePlan): Promise<boolean> {
  return !!plan && keys(plan,'operationId,kind,undoOf,scope,hostname,expectedJournalRevision,expectedStateSha256,expectedSettingsRevision,baseStamp,beforeRulesSha256,afterRulesSha256,delta,intentSha256') && isHash(plan.expectedStateSha256) && isId(plan.operationId) && (plan.kind === 'apply' ? plan.undoOf === null : plan.kind === 'undo' && isId(plan.undoOf) && plan.undoOf !== plan.operationId) &&
    plan.scope === 'exact' && canonicalHost(plan.hostname) && isRevision(plan.expectedJournalRevision) && isRevision(plan.expectedSettingsRevision) &&
    validStamp(plan.baseStamp) && isHash(plan.beforeRulesSha256) && isHash(plan.afterRulesSha256) && plan.beforeRulesSha256 !== plan.afterRulesSha256 &&
    keys(plan.delta,'index,before,after') && Number.isSafeInteger(plan.delta.index) && plan.delta.index >= 0 && plan.delta.index <= MAX_RULES &&
    (plan.delta.before === null || validRule(plan.delta.before)) && (plan.delta.after === null || validRule(plan.delta.after)) &&
    !sameRule(plan.delta.before, plan.delta.after) && exactTarget(plan.delta, plan.hostname) &&
    (plan.kind === 'apply' ? plan.delta.after !== null : plan.delta.before !== null) &&
    (plan.delta.before === null || plan.delta.after === null || plan.delta.before.id === plan.delta.after.id) && isHash(plan.intentSha256) && await sha256(planEncoding(plan)) === plan.intentSha256
}
async function validState(state: OverrideTransactionState): Promise<boolean> {
  if (!keys(state,'journalRevision,settingsRevision,rules,activeOperationId,records') || !isRevision(state.journalRevision) || !isRevision(state.settingsRevision) || !Array.isArray(state.rules) ||
    state.rules.length > MAX_RULES || !state.rules.every(validRule) || new Set(state.rules.map(r => r.id)).size !== state.rules.length ||
    !Array.isArray(state.records) || state.records.length > MAX_RECORDS) return false
  const ids = new Set<string>()
  let active: string | null = null
  for (const record of state.records as readonly OverrideRecord[]) {
    if (!keys(record,'plan,status,desiredRevision,expectedEffectiveRulesSha256,expectedConfigSha256,expectedSelectorSha256,acceptedStamp,detail') || !record.plan || !isId(record.plan.operationId) || !isHash(record.plan.intentSha256) || ids.has(record.plan.operationId) ||
      !STATUS.has(record.status) || !isRevision(record.desiredRevision) || !isRevision(record.plan.expectedSettingsRevision) ||
      record.desiredRevision !== record.plan.expectedSettingsRevision + 1 || record.desiredRevision > state.settingsRevision) return false
    if (!await validPlan(record.plan)) return false
    if (!isHash(record.expectedConfigSha256) || record.expectedConfigSha256 === record.plan.baseStamp.configSha256 || record.expectedSelectorSha256 !== record.plan.baseStamp.selectorSha256 || !isHash(record.expectedEffectiveRulesSha256) || record.expectedEffectiveRulesSha256 === record.plan.baseStamp.rulesSha256) return false
    if (({ PREPARED: ['awaiting-dispatch'], CLAIMED: ['awaiting-native'], UNKNOWN: ['ambiguous-native-result','desired-changed','interrupted'], APPLIED: ['native-accepted'], REJECTED_ROLLED_BACK: ['native-rejected-rolled-back'], CANCELLED_ROLLED_BACK: ['owner-cancelled-before-dispatch'] } as Record<OverrideStatus, readonly string[]>)[record.status]?.includes(record.detail) !== true) return false
    if (record.status === 'APPLIED' ? !acceptedStampMatches(record.acceptedStamp,record) :
      record.acceptedStamp !== null) return false
    ids.add(record.plan.operationId)
    if (ACTIVE.has(record.status)) {
      if (active !== null) return false
      active = record.plan.operationId
    }
  }
  return state.activeOperationId === active
}
function nativeMatches(native: OverrideNativeFence | null, revision: number, rulesHash: string, stamp?: AppliedRouteStamp): native is OverrideNativeFence {
  return !!native && keys(native,'provenance,kernel,routingMode,status,transitioning,stamp,appliedSettingsRevision,appliedUserRulesSha256') && native.provenance === 'native-current-route-edit' && native.kernel === 'mihomo' && native.routingMode === 'rule' &&
    native.status === 'running' && native.transitioning === false && validStamp(native.stamp) && native.appliedSettingsRevision === revision &&
    native.appliedUserRulesSha256 === rulesHash && (!stamp || sameStamp(native.stamp, stamp))
}
function compilationMatches(compilation: OverridePreparedCompilation | null, plan: OverridePlan, desiredRevision: number, expected?: Pick<OverrideRecord,'expectedEffectiveRulesSha256'|'expectedConfigSha256'|'expectedSelectorSha256'>): compilation is OverridePreparedCompilation {
  return !!compilation && keys(compilation,'provenance,operationId,intentSha256,desiredRevision,desiredUserRulesSha256,expectedEffectiveRulesSha256,expectedConfigSha256,expectedSelectorSha256,ruleIntentVerified,unrelatedStatePreserved') && compilation.provenance === 'privileged-route-edit-compile' && compilation.operationId === plan.operationId &&
    compilation.intentSha256 === plan.intentSha256 && compilation.desiredRevision === desiredRevision &&
    compilation.desiredUserRulesSha256 === plan.afterRulesSha256 && isHash(compilation.expectedEffectiveRulesSha256) &&
    compilation.expectedEffectiveRulesSha256 !== plan.baseStamp.rulesSha256 && compilation.ruleIntentVerified === true && compilation.unrelatedStatePreserved === true &&
    isHash(compilation.expectedConfigSha256) && compilation.expectedConfigSha256 !== plan.baseStamp.configSha256 &&
    compilation.expectedSelectorSha256 === plan.baseStamp.selectorSha256 &&
    (expected === undefined || (compilation.expectedEffectiveRulesSha256 === expected.expectedEffectiveRulesSha256 &&
      compilation.expectedConfigSha256 === expected.expectedConfigSha256 && compilation.expectedSelectorSha256 === expected.expectedSelectorSha256))
}
function acceptedStampMatches(stamp: AppliedRouteStamp | null | undefined, record: OverrideRecord): stamp is AppliedRouteStamp {
  const base = record.plan.baseStamp
  return validStamp(stamp) && stamp.instanceId === base.instanceId && stamp.generation > base.generation &&
    stamp.routingRevision > base.routingRevision && stamp.rulesSha256 === record.expectedEffectiveRulesSha256 &&
    stamp.configSha256 === record.expectedConfigSha256 && stamp.selectorSha256 === record.expectedSelectorSha256 &&
    stamp.dnsRevision === base.dnsRevision && stamp.providerRevision === base.providerRevision &&
    stamp.admissionRevision === base.admissionRevision && stamp.selectionRevision === base.selectionRevision
}
function applyDelta(rules: readonly OverrideRule[], delta: ExactDelta): OverrideRule[] | null {
  const next = rules.slice()
  if (delta.before === null) {
    if (delta.index > next.length || delta.after === null || next.some(r => r.id === delta.after!.id)) return null
    next.splice(delta.index, 0, delta.after)
  } else {
    const current = next[delta.index]
    if (!current || !sameRule(current, delta.before)) return null
    if (delta.after === null) next.splice(delta.index, 1)
    else {
      if (current.id !== delta.after.id) return null
      next.splice(delta.index, 1, delta.after)
    }
  }
  return next.length <= MAX_RULES ? next : null
}
function reverseDelta(delta: ExactDelta): ExactDelta { return { index: delta.index, before: delta.after, after: delta.before } }
function exactTarget(delta: ExactDelta, host: string): boolean {
  return [delta.before, delta.after].every(r => r === null || (r.matchType === 'exact' && r.domain === host))
}
function receipt(record: OverrideRecord): OverrideReceipt {
  return { operationId: record.plan.operationId, intentSha256: record.plan.intentSha256, status: record.status,
    desiredRevision: record.desiredRevision, detail: record.detail }
}
function replay(record: OverrideRecord): OverrideTransition { return freezeJson({ kind: 'REPLAY', receipt: receipt(record) }) }
async function commit(state: OverrideTransactionState, next: OverrideTransactionState, record: OverrideRecord, dispatch?: OverrideDispatch): Promise<OverrideTransition> {
  if (!isRevision(next.journalRevision) || !isRevision(next.settingsRevision)) return refused('limit')
  return freezeJson({ kind: 'COMMIT', expectedJournalRevision: state.journalRevision, expectedSettingsRevision:state.settingsRevision, expectedRulesSha256:await hashOverrideRules(state.rules), expectedStateSha256:await hashOverrideState(state), next, receipt: receipt(record), ...(dispatch ? { dispatch } : {}) })
}
function replaceRecord(state: OverrideTransactionState, record: OverrideRecord): OverrideRecord[] {
  return state.records.map(r => r.plan.operationId === record.plan.operationId ? record : r)
}
async function createPlan(state: OverrideTransactionState, native: OverrideNativeFence, operationId: string, kind: 'apply' | 'undo', undoOf: string | null, hostname: string, delta: ExactDelta): Promise<OverridePlanResult> {
  const before = await hashOverrideRules(state.rules)
  const next = applyDelta(state.rules, delta)
  if (!next) return refused('target-conflict')
  const after = await hashOverrideRules(next)
  if (before === after) return { kind: 'UNCHANGED' }
  if (!nativeMatches(native, state.settingsRevision, before)) return refused('native-unverified')
  const plan = { operationId, kind, undoOf, scope: 'exact' as const, hostname, expectedJournalRevision: state.journalRevision,
    expectedStateSha256:await hashOverrideState(state), expectedSettingsRevision: state.settingsRevision, baseStamp: native.stamp, beforeRulesSha256: before, afterRulesSha256: after, delta }
  return freezeJson({ kind: 'PLAN', plan: { ...plan, intentSha256: await sha256(planEncoding(plan)) } })
}

/** Read-only preview; proposed new ID allocated by privileged caller, never
 * renderer supplied. Literal exact replacement retains its old ID. */
export async function planExactOverride(input: OverrideTransactionState, nativeInput: OverrideNativeFence | null,
  request: { operationId: string; hostname: string; scope: 'exact'; action: OverrideAction; newRuleId: string }): Promise<OverridePlanResult> {
  try {
    const state = copy(input), native = copy(nativeInput), req = copy(request)
    if (!await validState(state) || !keys(req,'operationId,hostname,scope,action,newRuleId') || !isId(req.operationId) || req.scope !== 'exact' || !canonicalHost(req.hostname) || !isAction(req.action) || !isId(req.newRuleId)) return refused('invalid')
    if (state.activeOperationId !== null) return refused('busy')
    if (state.records.some(r => r.plan.operationId === req.operationId)) return refused('operation-conflict')
    if (state.records.length >= MAX_RECORDS) return refused('limit')
    const indexes = state.rules.flatMap((rule, i) => rule.matchType === 'exact' && rule.domain === req.hostname ? [i] : [])
    if (indexes.length > 1) return refused('target-conflict')
    const index = indexes[0] ?? state.rules.length
    const before = state.rules[index] ?? null
    if (before?.action === req.action) return nativeMatches(native, state.settingsRevision, await hashOverrideRules(state.rules)) ? { kind: 'UNCHANGED' } : refused('native-unverified')
    if (before === null && state.rules.length >= MAX_RULES) return refused('limit')
    if (before === null && state.rules.some(r => r.id === req.newRuleId)) return refused('target-conflict')
    if (!native) return refused('native-unverified')
    const after: OverrideRule = { id: before?.id ?? req.newRuleId, domain: req.hostname, matchType: 'exact', action: req.action }
    return await createPlan(state, native, req.operationId, 'apply', null, req.hostname, { index, before, after })
  } catch { return refused('invalid') }
}

/** Undo is a NEW explicitly approved operation, not a replay of the original.
 * Restore only while original accepted generation and full desired revision/hash unchanged. */
export async function planExactOverrideUndo(input: OverrideTransactionState, nativeInput: OverrideNativeFence | null,
  request: { operationId: string; undoOf: string }): Promise<OverridePlanResult> {
  try {
    const state = copy(input), native = copy(nativeInput), req = copy(request)
    if (!await validState(state) || !keys(req,'operationId,undoOf') || !isId(req.operationId) || !isId(req.undoOf) || req.operationId === req.undoOf) return refused('invalid')
    if (state.activeOperationId !== null) return refused('busy')
    if (state.records.some(r => r.plan.operationId === req.operationId)) return refused('operation-conflict')
    if (state.records.length >= MAX_RECORDS) return refused('limit')
    const original = state.records.find(r => r.plan.operationId === req.undoOf)
    if (!original || original.status !== 'APPLIED' || original.plan.kind !== 'apply' || !original.acceptedStamp || !await validPlan(original.plan) ||
      state.settingsRevision !== original.desiredRevision || await hashOverrideRules(state.rules) !== original.plan.afterRulesSha256 ||
      !nativeMatches(native, original.desiredRevision, original.plan.afterRulesSha256, original.acceptedStamp)) return refused('undo-unavailable')
    return await createPlan(state, native, req.operationId, 'undo', req.undoOf, original.plan.hostname, reverseDelta(original.plan.delta))
  } catch { return refused('invalid') }
}

/** Owner approval is interpreted by trusted future UI/adapter. The reducer
 * checks that it binds exactly to this plan (not a general allow-mutation flag). */
export async function authorizeExactOverride(input: OverrideTransactionState, nativeInput: OverrideNativeFence | null,
  planInput: OverridePlan, approvalInput: ExplicitOverrideApproval, compilationInput: OverridePreparedCompilation | null): Promise<OverrideTransition> {
  try {
    const state = copy(input), native = copy(nativeInput), plan = copy(planInput), approval = copy(approvalInput), compilation = copy(compilationInput)
    if (!await validState(state) || !await validPlan(plan) || !exactTarget(plan.delta, plan.hostname)) return refused('invalid')
    if (!keys(approval,'ownerApproved,operationId,intentSha256,activePreview') || approval.ownerApproved !== true || approval.operationId !== plan.operationId || approval.intentSha256 !== plan.intentSha256) return refused('approval-required')
    const preview = approval.activePreview
    if (!keys(preview,'operationId,intentSha256,hostname,scope,kind,action,undoOf,expectedEffectiveRulesSha256,expectedConfigSha256,expectedSelectorSha256') || preview.operationId !== plan.operationId || preview.intentSha256 !== plan.intentSha256 ||
      preview.hostname !== plan.hostname || preview.scope !== plan.scope || preview.kind !== plan.kind ||
      preview.action !== (plan.delta.after?.action ?? null) || preview.undoOf !== plan.undoOf || !isHash(preview.expectedConfigSha256) || !isHash(preview.expectedSelectorSha256) || !isHash(preview.expectedEffectiveRulesSha256)) return refused('stale')
    const old = state.records.find(r => r.plan.operationId === plan.operationId)
    if (old) return old.plan.intentSha256 === plan.intentSha256 && old.expectedEffectiveRulesSha256 === preview.expectedEffectiveRulesSha256 && old.expectedConfigSha256 === preview.expectedConfigSha256 && old.expectedSelectorSha256 === preview.expectedSelectorSha256 && await validPlan(old.plan) ? replay(old) : refused('operation-conflict')
    if (state.activeOperationId !== null) return refused('busy')
    if (state.records.length >= MAX_RECORDS) return refused('limit')
    if (state.journalRevision !== plan.expectedJournalRevision || state.settingsRevision !== plan.expectedSettingsRevision ||
      await hashOverrideRules(state.rules) !== plan.beforeRulesSha256 || await hashOverrideState(state) !== plan.expectedStateSha256) return refused('stale')
    if (!nativeMatches(native, state.settingsRevision, plan.beforeRulesSha256, plan.baseStamp)) return refused('native-unverified')
    if (plan.kind === 'apply') {
      const exact = state.rules.flatMap((rule, i) => rule.matchType === 'exact' && rule.domain === plan.hostname ? [i] : [])
      if (exact.length > 1 || plan.delta.after === null || (exact.length === 0 ? plan.delta.before !== null || plan.delta.index !== state.rules.length : plan.delta.index !== exact[0] || !sameRule(plan.delta.before, state.rules[exact[0]!]!))) return refused('target-conflict')
    } else {
      const original = state.records.find(r => r.plan.operationId === plan.undoOf)
      if (!original || original.status !== 'APPLIED' || original.plan.kind !== 'apply' || !original.acceptedStamp || !await validPlan(original.plan) ||
        state.settingsRevision !== original.desiredRevision || plan.beforeRulesSha256 !== original.plan.afterRulesSha256 ||
        !sameStamp(plan.baseStamp, original.acceptedStamp) || !sameDelta(plan.delta, reverseDelta(original.plan.delta))) return refused('undo-unavailable')
    }
    const nextRules = applyDelta(state.rules, plan.delta)
    if (!nextRules || await hashOverrideRules(nextRules) !== plan.afterRulesSha256) return refused('target-conflict')
    if (!compilationMatches(compilation, plan, state.settingsRevision + 1, preview)) return refused('native-unverified')
    const record: OverrideRecord = { plan, status: 'PREPARED', desiredRevision: state.settingsRevision + 1, expectedEffectiveRulesSha256: compilation.expectedEffectiveRulesSha256, expectedConfigSha256:compilation.expectedConfigSha256, expectedSelectorSha256:compilation.expectedSelectorSha256, acceptedStamp: null, detail: 'awaiting-dispatch' }
    return await commit(state, { journalRevision: state.journalRevision + 1, settingsRevision: record.desiredRevision,
      rules: nextRules, activeOperationId: plan.operationId, records: [...state.records, record] }, record)
  } catch { return refused('invalid') }
}
interface OperationIdentity { operationId: string; intentSha256: string; expectedJournalRevision: number }

/** Only after PREPARED state was durably committed and reloaded. CAS commit
 * CLAIMED before invoking native side effect. No method emits dispatch twice
 * for a committed operation, even if caller lost its original response. */
export async function claimExactOverrideDispatch(input: OverrideTransactionState, nativeInput: OverrideNativeFence | null,
  command: OperationIdentity, compilationInput: OverridePreparedCompilation | null): Promise<OverrideTransition> {
  try {
    const state = copy(input), native = copy(nativeInput), id = copy(command), compilation = copy(compilationInput)
    if (!await validState(state) || !keys(id,'operationId,intentSha256,expectedJournalRevision') || !isId(id.operationId) || !isHash(id.intentSha256)) return refused('invalid')
    const existing = state.records.find(r => r.plan.operationId === id.operationId)
    if (!existing || existing.plan.intentSha256 !== id.intentSha256 || !await validPlan(existing.plan)) return refused('operation-conflict')
    if (existing.status !== 'PREPARED') return replay(existing)
    if (state.activeOperationId !== id.operationId || state.journalRevision !== id.expectedJournalRevision ||
      state.settingsRevision !== existing.desiredRevision || await hashOverrideRules(state.rules) !== existing.plan.afterRulesSha256) return refused('stale')
    if (!nativeMatches(native, existing.plan.expectedSettingsRevision, existing.plan.beforeRulesSha256, existing.plan.baseStamp)) return refused('native-unverified')
    if (!compilationMatches(compilation, existing.plan, existing.desiredRevision, existing)) return refused('native-unverified')
    const record: OverrideRecord = { ...existing, status: 'CLAIMED', detail: 'awaiting-native' }
    return await commit(state, { ...state, journalRevision: state.journalRevision + 1, records: replaceRecord(state, record) }, record,
      { operationId: id.operationId, intentSha256: id.intentSha256, desiredRevision: existing.desiredRevision,
        desiredUserRulesSha256: existing.plan.afterRulesSha256, expectedEffectiveRulesSha256: compilation.expectedEffectiveRulesSha256, expectedConfigSha256:compilation.expectedConfigSha256, expectedSelectorSha256:compilation.expectedSelectorSha256 })
  } catch { return refused('invalid') }
}

/** Explicit cancellation of a durably PREPARED but never CLAIMED operation.
 * Restore only original desired delta with exact current revision/hash and old
 * accepted native stamp. After claim, cancellation cannot assume no effect. */
export async function cancelPreparedExactOverride(input: OverrideTransactionState, nativeInput: OverrideNativeFence | null,
  command: OperationIdentity & { ownerApproved: true }): Promise<OverrideTransition> {
  try {
    const state = copy(input), native = copy(nativeInput), id = copy(command)
    if (!await validState(state) || !keys(id,'operationId,intentSha256,expectedJournalRevision,ownerApproved') || !isId(id.operationId) || !isHash(id.intentSha256)) return refused('invalid')
    if (id.ownerApproved !== true) return refused('approval-required')
    const existing = state.records.find(r => r.plan.operationId === id.operationId)
    if (!existing || existing.plan.intentSha256 !== id.intentSha256 || !await validPlan(existing.plan)) return refused('operation-conflict')
    if (existing.status === 'CLAIMED' || existing.status === 'UNKNOWN') return refused('busy')
    if (existing.status !== 'PREPARED') return replay(existing)
    const plan = existing.plan
    if (state.journalRevision !== id.expectedJournalRevision || state.activeOperationId !== id.operationId ||
      state.settingsRevision !== existing.desiredRevision || await hashOverrideRules(state.rules) !== plan.afterRulesSha256) return refused('stale')
    if (!nativeMatches(native, plan.expectedSettingsRevision, plan.beforeRulesSha256, plan.baseStamp)) return refused('native-unverified')
    const restored = applyDelta(state.rules, reverseDelta(plan.delta))
    if (!restored || await hashOverrideRules(restored) !== plan.beforeRulesSha256) return refused('target-conflict')
    const record: OverrideRecord = { ...existing, status: 'CANCELLED_ROLLED_BACK', detail: 'owner-cancelled-before-dispatch' }
    return await commit(state, { ...state, journalRevision: state.journalRevision + 1, settingsRevision: state.settingsRevision + 1,
      rules: restored, activeOperationId: null, records: replaceRecord(state, record) }, record)
  } catch { return refused('invalid') }
}

/** Interrupted after committed claim means UNKNOWN, not permission to retry.
 * PREPARED is not a claim; it may proceed only with a fresh valid native fence
 * and durable CAS. This function never dispatches or changes desired rules. */
export async function markExactOverrideInterrupted(input: OverrideTransactionState, command: OperationIdentity): Promise<OverrideTransition> {
  try {
    const state = copy(input), id = copy(command)
    if (!await validState(state) || !keys(id,'operationId,intentSha256,expectedJournalRevision') || !isId(id.operationId) || !isHash(id.intentSha256)) return refused('invalid')
    const existing = state.records.find(r => r.plan.operationId === id.operationId)
    if (!existing || existing.plan.intentSha256 !== id.intentSha256 || !await validPlan(existing.plan)) return refused('operation-conflict')
    if (existing.status === 'PREPARED') return refused('stale')
    if (existing.status !== 'CLAIMED') return replay(existing)
    if (state.journalRevision !== id.expectedJournalRevision || state.activeOperationId !== id.operationId) return refused('stale')
    const record: OverrideRecord = { ...existing, status: 'UNKNOWN', detail: 'interrupted' }
    return await commit(state, { ...state, journalRevision: state.journalRevision + 1, records: replaceRecord(state, record) }, record)
  } catch { return refused('invalid') }
}

/** Reconcile claimed/UNKNOWN only with independently verified native evidence.
 * Correlated success requires current new accepted generation; rejection may
 * restore desired settings ONLY while old native stamp and exact desired
 * revision/hash still current. No kernel rollback command; unknown ACK never
 * triggers rollback or redispatch. */
export async function recordExactOverrideNativeResult(input: OverrideTransactionState, nativeInput: OverrideNativeFence | null,
  command: OperationIdentity, resultInput: OverrideNativeResult | null): Promise<OverrideTransition> {
  try {
    const state = copy(input), native = copy(nativeInput), id = copy(command), result = copy(resultInput)
    if (!await validState(state) || !keys(id,'operationId,intentSha256,expectedJournalRevision') || !isId(id.operationId) || !isHash(id.intentSha256)) return refused('invalid')
    const existing = state.records.find(r => r.plan.operationId === id.operationId)
    if (!existing || existing.plan.intentSha256 !== id.intentSha256 || !await validPlan(existing.plan)) return refused('operation-conflict')
    if (existing.status === 'PREPARED') return refused('stale')
    if (existing.status !== 'CLAIMED' && existing.status !== 'UNKNOWN') return replay(existing)
    if (state.journalRevision !== id.expectedJournalRevision || state.activeOperationId !== id.operationId) return refused('stale')
    const plan = existing.plan
    const desiredCurrent = state.settingsRevision === existing.desiredRevision && await hashOverrideRules(state.rules) === plan.afterRulesSha256
    const correlated = !!result && (keys(result,'provenance,operationId,intentSha256,desiredRevision,desiredUserRulesSha256,outcome,unrelatedStatePreserved,stamp') || keys(result,'provenance,operationId,intentSha256,desiredRevision,desiredUserRulesSha256,outcome,unrelatedStatePreserved')) && result.unrelatedStatePreserved === true && result.provenance === 'native-route-edit-result' && result.operationId === id.operationId &&
      result.intentSha256 === id.intentSha256 && result.desiredRevision === existing.desiredRevision && result.desiredUserRulesSha256 === plan.afterRulesSha256
    if (desiredCurrent && correlated && result.outcome === 'accepted' && acceptedStampMatches(result.stamp,existing) &&
      nativeMatches(native, existing.desiredRevision, plan.afterRulesSha256, result.stamp)) {
      const record: OverrideRecord = { ...existing, status: 'APPLIED', acceptedStamp: result.stamp, detail: 'native-accepted' }
      return await commit(state, { ...state, journalRevision: state.journalRevision + 1, activeOperationId: null, records: replaceRecord(state, record) }, record)
    }
    if (desiredCurrent && correlated && result.outcome === 'rejected' && validStamp(result.stamp) && sameStamp(result.stamp, plan.baseStamp) &&
      nativeMatches(native, plan.expectedSettingsRevision, plan.beforeRulesSha256, plan.baseStamp)) {
      const restored = applyDelta(state.rules, reverseDelta(plan.delta))
      if (restored && await hashOverrideRules(restored) === plan.beforeRulesSha256) {
        const record: OverrideRecord = { ...existing, status: 'REJECTED_ROLLED_BACK', detail: 'native-rejected-rolled-back' }
        return await commit(state, { ...state, journalRevision: state.journalRevision + 1, settingsRevision: state.settingsRevision + 1,
          rules: restored, activeOperationId: null, records: replaceRecord(state, record) }, record)
      }
    }
    const detail = desiredCurrent ? 'ambiguous-native-result' : 'desired-changed'
    if (existing.status === 'UNKNOWN' && existing.detail === detail) return replay(existing)
    const record: OverrideRecord = { ...existing, status: 'UNKNOWN', detail }
    return await commit(state, { ...state, journalRevision: state.journalRevision + 1, records: replaceRecord(state, record) }, record)
  } catch { return refused('invalid') }
}

/** Mandatory final fence under the exclusive durable writer AND native lifecycle
 * lock, immediately before native side effect. Only the uninterrupted durable
 * CAS winner may invoke it with its one-use process-local claim capability.
 * This pure check is not that capability and NEVER authorizes recovery/replay.
 * Hold both fences through native call; any loss after claim => UNKNOWN. */
export async function verifyOverridePreSideEffect(input: OverrideTransactionState, nativeInput: OverrideNativeFence | null,
  dispatchInput: OverrideDispatch, compilationInput: OverridePreparedCompilation | null, committedStateSha256: string): Promise<boolean> {
  try {
    const state=copy(input), native=copy(nativeInput), d=copy(dispatchInput), compilation=copy(compilationInput)
    if (!await validState(state) || !keys(d,'operationId,intentSha256,desiredRevision,desiredUserRulesSha256,expectedEffectiveRulesSha256,expectedConfigSha256,expectedSelectorSha256') ||
      !isHash(committedStateSha256) || await hashOverrideState(state)!==committedStateSha256) return false
    const r=state.records.find(x=>x.plan.operationId===d.operationId)
    return !!r && r.status==='CLAIMED' && state.activeOperationId===d.operationId && r.plan.intentSha256===d.intentSha256 &&
      state.settingsRevision===d.desiredRevision && r.desiredRevision===d.desiredRevision &&
      r.plan.afterRulesSha256===d.desiredUserRulesSha256 && await hashOverrideRules(state.rules)===d.desiredUserRulesSha256 &&
      r.expectedEffectiveRulesSha256===d.expectedEffectiveRulesSha256 && r.expectedConfigSha256===d.expectedConfigSha256 &&
      r.expectedSelectorSha256===d.expectedSelectorSha256 &&
      nativeMatches(native,r.plan.expectedSettingsRevision,r.plan.beforeRulesSha256,r.plan.baseStamp) &&
      compilationMatches(compilation,r.plan,r.desiredRevision,r)
  } catch { return false }
}
