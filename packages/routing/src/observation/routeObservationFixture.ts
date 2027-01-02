import type { AppliedRouteStamp } from '../prediction/predictAcceptedMihomoRoute'

/** P3 first offline contract: only this controlled synthetic fixture. No
 * request, DNS, engine, clock, random generation, filesystem or IO exists here.
 * A future native collector must authenticate its evidence, generate and
 * consume a unique one-use nonce, correlate actual flow/OS identity and seal
 * complete evidence under a lifecycle lock. These types do not prove any of
 * those facts. The fixture OBSERVED result must never be shown as live QA. */
export const OBSERVATION_FIXTURE_HOST = 'route-observation.test'
export const OBSERVATION_FIXTURE_PORT = 443
const MAX_ATTEMPT_MS = 15_000
const MAX_EVENTS = 128
const OPAQUE = /^[a-zA-Z0-9_-]{1,128}$/
const HASH = /^[a-f0-9]{64}$/
const NONCE = /^[a-f0-9]{32,64}$/

export type ObservationRouteAction = 'direct' | 'proxy' | 'reject'
export type ObservationApp =
  | { provenance: 'native-os-admission'; admission: 'engine-admitted'; platform: 'windows'; contextId: string; pid: number; processCreationId: string }
  | { provenance: 'native-os-admission'; admission: 'engine-admitted'; platform: 'android'; contextId: string; uid: number }

export interface ObservationBinding {
  requestId: string
  /** Private ephemeral token: never include in a returned verdict or logs. */
  nonce: string
  flowId: string
  streamId: string
  host: typeof OBSERVATION_FIXTURE_HOST
  port: typeof OBSERVATION_FIXTURE_PORT
  stamp: AppliedRouteStamp
  networkEpoch: number
  app: ObservationApp
}

export interface FreshHttpsTransport {
  protocol: 'https-tcp'
  fresh: true
  redirects: 0
  retries: 0
  reused: false
  multiplexed: false
  quic: false
}
export interface ObservationFixtureAttempt {
  provenance: 'fixture-opened'
  acceptance: 'native-accepted'
  kernel: 'mihomo'
  routingMode: 'rule'
  /** Future trusted one-use registry assertion; this reducer is stateless. */
  nonceUse: 'fresh-single-use'
  binding: ObservationBinding
  openedAt: number
  deadline: number
  transport: FreshHttpsTransport
}
export interface ObservationFixtureCurrent {
  provenance: 'native-current'
  kernel: 'mihomo'
  routingMode: 'rule'
  status: 'running'
  transitioning: false
  desiredMatchesApplied: true
  stamp: AppliedRouteStamp
  networkEpoch: number
  app: ObservationApp
}

type EventBase = {
  eventId: string
  /** Actual event time in the single trusted collector's common monotonic
   * clock domain, NOT arrival/receipt time. Equal ms is allowed. A native
   * producer without comparable event-time cannot seal a positive receipt. */
  at: number
  binding: ObservationBinding
}
export type ObservationEvidence = EventBase & (
  | { kind: 'engine-decision'; source: 'native-engine'; action: ObservationRouteAction; match: 'rule'; ruleIndex: number }
  | { kind: 'engine-decision'; source: 'native-engine'; action: ObservationRouteAction; match: 'explicit-default' }
  | { kind: 'direct-egress'; source: 'native-direct-observer'; positive: true }
  | { kind: 'proxy-forwarded'; source: 'native-proxy-observer'; positive: true }
  | { kind: 'server-accepted'; source: 'fixture-server'; acceptedNonce: string }
  | { kind: 'client-https-response'; source: 'fixture-client'; tlsVerified: true; status: 200; echoNonce: string }
  | { kind: 'native-reject'; source: 'native-engine'; terminal: true; rejectId: string }
  | { kind: 'client-closed'; source: 'fixture-client'; linkedRejectId: string; noHttpsResponse: true }
  | { kind: 'degraded'; source: 'fixture-client'; failure: 'timeout' | 'reset' | 'tls' | 'cancelled' | 'redirect' | 'retry' | 'reuse' | 'quic' | 'multiplex' }
  | { kind: 'invalidated'; source: 'native-lifecycle'; change: 'generation' | 'instance' | 'network' | 'tunnel' | 'app' }
)
export interface ObservationFixtureCompletion {
  provenance: 'fixture-sealed'
  /** Explicit collector terminal completeness, not inferred from silence. */
  complete: true
  binding: ObservationBinding
  current: ObservationFixtureCurrent
  closedAt: number
  now: number
  transport: FreshHttpsTransport
  evidence: readonly ObservationEvidence[]
}
export interface ObservationFixtureInput {
  attempt: ObservationFixtureAttempt
  completion: ObservationFixtureCompletion
}
export type ObservationUnknownReason =
  | 'snapshot-unverified' | 'invalid-attempt' | 'not-applied' | 'invalid-completion' | 'incomplete-evidence'
  | 'expired' | 'stale' | 'app-context' | 'ambiguous-evidence' | 'contradictory-evidence'
  | 'degraded-evidence' | 'invalid-evidence' | 'missing-positive-evidence'
export type ObservationFixtureVerdict =
  | Readonly<{ requestId: string; kind: 'UNKNOWN'; reason: ObservationUnknownReason }>
  | Readonly<{ requestId: string; kind: 'OBSERVED'; basis: 'correlated-fixture-evidence'; action: ObservationRouteAction;
    match: 'rule' | 'explicit-default'; ruleIndex?: number }>

declare const OWNED_SNAPSHOT: unique symbol
/** No evidence or private nonce is exposed on this opaque local handle.
 * Structural lookalikes, copied handles and raw DTOs are not accepted. */
export type ObservationFixtureSnapshot = Readonly<{
  kind: 'owned-fixture-snapshot'
  readonly [OWNED_SNAPSHOT]: true
}>

type FrozenData = null | string | number | boolean | readonly FrozenData[] | { readonly [key: string]: FrozenData }
const OWNED_FIXTURES = new WeakMap<object, FrozenData>()
const MAX_DTO_DEPTH = 10
const MAX_DTO_VALUES = 20_000
const MAX_DTO_STRING = 256
const MAX_DTO_TEXT = 2 * 1024 * 1024
const MAX_DTO_FIELDS = 32
interface DtoBudget { values: number; text: number; ancestors: WeakSet<object> }

function copyFrozenPrimitiveDto(value: unknown, depth: number, budget: DtoBudget): FrozenData {
  if (++budget.values > MAX_DTO_VALUES || depth > MAX_DTO_DEPTH) throw new Error('fixture DTO bound')
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    budget.text += value.length
    if (value.length > MAX_DTO_STRING || budget.text > MAX_DTO_TEXT) throw new Error('fixture DTO text bound')
    return value
  }
  if (!value || typeof value !== 'object' || !Object.isFrozen(value) || budget.ancestors.has(value)) {
    throw new Error('fixture DTO not deeply immutable data')
  }
  budget.ancestors.add(value)
  try {
    const proto = Object.getPrototypeOf(value)
    const keys = Reflect.ownKeys(value)
    const read = (key: string): FrozenData => {
      const field = Object.getOwnPropertyDescriptor(value, key)
      if (!field || !('value' in field) || field.writable !== false || field.configurable !== false) {
        throw new Error('fixture DTO not frozen own data')
      }
      return copyFrozenPrimitiveDto(field.value, depth + 1, budget)
    }
    if (Array.isArray(value)) {
      if (proto !== Array.prototype && proto !== null) throw new Error('fixture DTO array prototype')
      const length = Object.getOwnPropertyDescriptor(value, 'length')
      if (!length || !('value' in length) || length.writable !== false || length.configurable !== false ||
          !Number.isSafeInteger(length.value) || length.value < 0 || length.value > MAX_EVENTS ||
          keys.length !== length.value + 1 || !keys.includes('length')) throw new Error('fixture DTO array bound/shape')
      const array: FrozenData[] = []
      for (let i = 0; i < length.value; i++) array.push(read(String(i)))
      return Object.freeze(array)
    }
    if ((proto !== Object.prototype && proto !== null) || keys.length > MAX_DTO_FIELDS) throw new Error('fixture DTO record bound')
    const copy: Record<string, FrozenData> = Object.create(null)
    for (const key of keys) {
      if (typeof key !== 'string' || key.length > 128) throw new Error('fixture DTO key')
      budget.text += key.length
      if (budget.text > MAX_DTO_TEXT) throw new Error('fixture DTO text bound')
      copy[key] = read(key)
    }
    return Object.freeze(copy)
  } finally { budget.ancestors.delete(value) }
}

/** TRUSTED COLLECTOR STAGE ONLY. Caller must first build a deeply frozen,
 * plain primitive DTO under its lifecycle lock. Never call this on renderer
 * IPC, arbitrary JS objects or untrusted native data. The function refuses
 * mutable records, accessors, extra array hooks, cycles and oversized input;
 * it copies only own primitives into module-owned immutable data. It cannot
 * authenticate a collector or guarantee atomicity of hostile Proxy callbacks.
 * Native acceptance, one-use registration and final publication lock remain
 * independently required. A failed preparation returns null. */
export function createRouteObservationFixtureSnapshot(input: unknown): ObservationFixtureSnapshot | null {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null
    const copy = copyFrozenPrimitiveDto(input, 0, { values: 0, text: 0, ancestors: new WeakSet() })
    const handle = Object.freeze({ kind: 'owned-fixture-snapshot' as const }) as ObservationFixtureSnapshot
    OWNED_FIXTURES.set(handle, copy)
    return handle
  } catch { return null }
}

function unknown(requestId: string, reason: ObservationUnknownReason): ObservationFixtureVerdict {
  return Object.freeze({ requestId, kind: 'UNKNOWN', reason })
}
function opaque(value: unknown): value is string { return typeof value === 'string' && OPAQUE.test(value) }
function nonce(value: unknown): value is string { return typeof value === 'string' && NONCE.test(value) }
function revision(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 }
function time(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 }
function hash(value: unknown): value is string { return typeof value === 'string' && HASH.test(value) }
function routeAction(value: unknown): value is ObservationRouteAction { return value === 'direct' || value === 'proxy' || value === 'reject' }

/** Strict own-data capture. No getters, inherited data, unknown keys, raw
 * URL/header/body/path fields or input serialization hooks are consumed.
 * Privileged synthetic data only; not authentication of arbitrary JS proxies. */
function captureRecord(value: unknown, maxKeys: number): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return null
  const own = Reflect.ownKeys(value)
  if (own.length > maxKeys) return null
  const out: Record<string, unknown> = Object.create(null)
  for (const key of own) {
    if (typeof key !== 'string') return null
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (!field || !('value' in field)) return null
    out[key] = field.value
  }
  return Object.freeze(out)
}
function exactFields(captured: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(captured)
  return actual.length === keys.length && actual.every(key => keys.includes(key))
}
function record(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  const captured = captureRecord(value, keys.length)
  return captured && exactFields(captured, keys) ? captured : null
}

const STAMP_KEYS = ['instanceId', 'generation', 'configSha256', 'rulesSha256', 'selectorSha256',
  'routingRevision', 'dnsRevision', 'providerRevision', 'admissionRevision', 'selectionRevision'] as const
function captureStamp(value: unknown): AppliedRouteStamp | null {
  const s = record(value, STAMP_KEYS)
  if (!s || !opaque(s.instanceId) || !revision(s.generation) || !hash(s.configSha256) ||
      !hash(s.rulesSha256) || !hash(s.selectorSha256) || !revision(s.routingRevision) ||
      !revision(s.dnsRevision) || !revision(s.providerRevision) || !revision(s.admissionRevision) ||
      !revision(s.selectionRevision)) return null
  return Object.freeze({ instanceId: s.instanceId, generation: s.generation, configSha256: s.configSha256,
    rulesSha256: s.rulesSha256, selectorSha256: s.selectorSha256, routingRevision: s.routingRevision,
    dnsRevision: s.dnsRevision, providerRevision: s.providerRevision, admissionRevision: s.admissionRevision,
    selectionRevision: s.selectionRevision })
}
function sameStamp(a: AppliedRouteStamp, b: AppliedRouteStamp): boolean { return STAMP_KEYS.every(key => a[key] === b[key]) }

function captureApp(value: unknown): ObservationApp | null {
  const s = captureRecord(value, 6)
  if (!s) return null
  const platform = s.platform
  const base = ['provenance', 'admission', 'platform', 'contextId']
  if ((platform !== 'windows' && platform !== 'android') ||
      !exactFields(s, platform === 'windows' ? [...base, 'pid', 'processCreationId'] : [...base, 'uid']) ||
      s.provenance !== 'native-os-admission' || s.admission !== 'engine-admitted' || !opaque(s.contextId)) return null
  if (platform === 'windows' && revision(s.pid) && s.pid <= 0xffffffff && opaque(s.processCreationId)) {
    return Object.freeze({ provenance: s.provenance, admission: s.admission, platform, contextId: s.contextId,
      pid: s.pid, processCreationId: s.processCreationId })
  }
  // Android's signed UID encodes userId * 100000 + appId. Only ordinary
  // application appIds 10000..19999 are in this MVP. Isolated/sandbox/
  // secondary-user system UIDs are not app-admission capability.
  if (platform === 'android' && revision(s.uid) && s.uid <= 0x7fffffff &&
      s.uid % 100000 >= 10000 && s.uid % 100000 <= 19999) {
    return Object.freeze({ provenance: s.provenance, admission: s.admission, platform, contextId: s.contextId, uid: s.uid })
  }
  return null
}
function sameApp(a: ObservationApp, b: ObservationApp): boolean {
  if (a.platform !== b.platform || a.contextId !== b.contextId) return false
  return a.platform === 'windows' && b.platform === 'windows'
    ? a.pid === b.pid && a.processCreationId === b.processCreationId
    : a.platform === 'android' && b.platform === 'android' && a.uid === b.uid
}

type BindingCapture = { binding: ObservationBinding; requestId: string } |
  { reason: 'invalid-attempt' | 'not-applied' | 'app-context'; requestId: string }
const BINDING_KEYS = ['requestId', 'nonce', 'flowId', 'streamId', 'host', 'port', 'stamp', 'networkEpoch', 'app']
function captureBinding(value: unknown): BindingCapture {
  return captureBindingRecord(record(value, BINDING_KEYS))
}
function captureBindingRecord(s: Record<string, unknown> | null): BindingCapture {
  // Preserve only public opaque correlation tokens; a malformed caller must
  // not smuggle the private nonce into the echoed request ID.
  const publicId = s && opaque(s.requestId) ? s.requestId : ''
  const requestId = s && typeof s.nonce === 'string' && s.nonce.length > 0 && publicId.toLowerCase().includes(s.nonce.toLowerCase()) ? '' : publicId
  if (!s || !requestId || !nonce(s.nonce) || !opaque(s.flowId) || !opaque(s.streamId) ||
      s.host !== OBSERVATION_FIXTURE_HOST || s.port !== OBSERVATION_FIXTURE_PORT || !revision(s.networkEpoch)) {
    return { reason: 'invalid-attempt', requestId }
  }
  const stamp = captureStamp(s.stamp)
  if (!stamp) return { reason: 'not-applied', requestId }
  const app = captureApp(s.app)
  if (!app) return { reason: 'app-context', requestId }
  return { requestId, binding: Object.freeze({ requestId, nonce: s.nonce, flowId: s.flowId, streamId: s.streamId,
    host: s.host, port: s.port, stamp, networkEpoch: s.networkEpoch, app }) }
}
function compareBinding(expected: ObservationBinding, actual: ObservationBinding): ObservationUnknownReason | null {
  if (actual.requestId !== expected.requestId || actual.nonce !== expected.nonce ||
      actual.flowId !== expected.flowId || actual.streamId !== expected.streamId ||
      actual.host !== expected.host || actual.port !== expected.port) return 'ambiguous-evidence'
  if (!sameApp(expected.app, actual.app)) return 'app-context'
  if (!sameStamp(expected.stamp, actual.stamp) || expected.networkEpoch !== actual.networkEpoch) return 'stale'
  return null
}
function freshTransport(value: unknown): boolean {
  const s = record(value, ['protocol', 'fresh', 'redirects', 'retries', 'reused', 'multiplexed', 'quic'])
  return !!s && s.protocol === 'https-tcp' && s.fresh === true && s.redirects === 0 && s.retries === 0 &&
    s.reused === false && s.multiplexed === false && s.quic === false
}
function compareCurrent(expected: ObservationBinding, value: unknown): ObservationUnknownReason | null {
  const s = record(value, ['provenance', 'kernel', 'routingMode', 'status', 'transitioning', 'desiredMatchesApplied', 'stamp', 'networkEpoch', 'app'])
  if (!s || s.provenance !== 'native-current' || s.kernel !== 'mihomo' || s.routingMode !== 'rule' ||
      s.status !== 'running' || s.transitioning !== false || s.desiredMatchesApplied !== true) return 'stale'
  const stamp = captureStamp(s.stamp)
  if (!stamp || !sameStamp(expected.stamp, stamp) || s.networkEpoch !== expected.networkEpoch) return 'stale'
  const app = captureApp(s.app)
  return !app || !sameApp(expected.app, app) ? 'app-context' : null
}

type CapturedEvidence =
  | { kind: 'engine-decision'; eventId: string; at: number; action: ObservationRouteAction; match: 'rule' | 'explicit-default'; ruleIndex?: number }
  | { kind: 'direct-egress' | 'proxy-forwarded' | 'server-accepted' | 'client-https-response'; eventId: string; at: number }
  | { kind: 'native-reject' | 'client-closed'; eventId: string; at: number; rejectId: string }
type CapturedEvent = { evidence: CapturedEvidence } | { issue: ObservationUnknownReason } | { foreign: true }

const DEGRADATIONS = new Set(['timeout', 'reset', 'tls', 'cancelled', 'redirect', 'retry', 'reuse', 'quic', 'multiplex'])
const INVALIDATIONS = new Set(['generation', 'instance', 'network', 'tunnel', 'app'])
const EVENT_BASE = ['eventId', 'at', 'binding', 'kind', 'source']
type ParsedEvent = { evidence: CapturedEvidence } |
  { issue: ObservationUnknownReason; validNegative?: true }

/** Validate exact source/shape/semantic receipt against ITS OWN binding before
 * deciding it is unrelated. In particular a foreign server/client receipt
 * must echo its own nonce, never this attempt's token. */
function parseEvent(s: Record<string, unknown>, actual: ObservationBinding): ParsedEvent {
  const kind = s.kind
  let extra: string[]
  switch (kind) {
    case 'engine-decision': extra = s.match === 'rule' ? ['action', 'match', 'ruleIndex'] : ['action', 'match']; break
    case 'direct-egress': case 'proxy-forwarded': extra = ['positive']; break
    case 'server-accepted': extra = ['acceptedNonce']; break
    case 'client-https-response': extra = ['tlsVerified', 'status', 'echoNonce']; break
    case 'native-reject': extra = ['terminal', 'rejectId']; break
    case 'client-closed': extra = ['linkedRejectId', 'noHttpsResponse']; break
    case 'degraded': extra = ['failure']; break
    case 'invalidated': extra = ['change']; break
    default: return { issue: 'invalid-evidence' }
  }
  if (!exactFields(s, [...EVENT_BASE, ...extra]) || !opaque(s.eventId) || !time(s.at)) return { issue: 'invalid-evidence' }
  const base = { eventId: s.eventId, at: s.at }
  switch (kind) {
    case 'engine-decision':
      if (s.source !== 'native-engine' || !routeAction(s.action)) return { issue: 'invalid-evidence' }
      if (s.match === 'rule' && time(s.ruleIndex)) return { evidence: { ...base, kind, action: s.action, match: s.match, ruleIndex: s.ruleIndex } }
      if (s.match === 'explicit-default' && extra.length === 2) return { evidence: { ...base, kind, action: s.action, match: s.match } }
      return { issue: 'invalid-evidence' }
    case 'direct-egress':
      return s.source === 'native-direct-observer' && s.positive === true ? { evidence: { ...base, kind } } : { issue: 'invalid-evidence' }
    case 'proxy-forwarded':
      return s.source === 'native-proxy-observer' && s.positive === true ? { evidence: { ...base, kind } } : { issue: 'invalid-evidence' }
    case 'server-accepted':
      if (s.source !== 'fixture-server') return { issue: 'invalid-evidence' }
      return s.acceptedNonce === actual.nonce ? { evidence: { ...base, kind } } : { issue: 'ambiguous-evidence' }
    case 'client-https-response':
      if (s.source !== 'fixture-client') return { issue: 'invalid-evidence' }
      if (s.echoNonce !== actual.nonce) return { issue: 'ambiguous-evidence' }
      // A receipt which claims positive HTTPS response but has invalid TLS/
      // status is degraded, not a fully validated positive/foreign receipt.
      return s.tlsVerified === true && s.status === 200 ? { evidence: { ...base, kind } } : { issue: 'degraded-evidence' }
    case 'native-reject':
      return s.source === 'native-engine' && s.terminal === true && opaque(s.rejectId)
        ? { evidence: { ...base, kind, rejectId: s.rejectId } } : { issue: 'invalid-evidence' }
    case 'client-closed':
      return s.source === 'fixture-client' && s.noHttpsResponse === true && opaque(s.linkedRejectId)
        ? { evidence: { ...base, kind, rejectId: s.linkedRejectId } } : { issue: 'invalid-evidence' }
    case 'degraded':
      return s.source === 'fixture-client' && typeof s.failure === 'string' && DEGRADATIONS.has(s.failure)
        ? { issue: 'degraded-evidence', validNegative: true } : { issue: 'invalid-evidence' }
    case 'invalidated':
      // This invalidation is scoped to its exact attempt; native collector
      // must fan out a global lifecycle invalidation to EVERY affected attempt.
      return s.source === 'native-lifecycle' && typeof s.change === 'string' && INVALIDATIONS.has(s.change)
        ? { issue: 'stale', validNegative: true } : { issue: 'invalid-evidence' }
  }
}

function captureEvent(raw: unknown, expected: ObservationBinding, openedAt: number, closedAt: number): CapturedEvent {
  const s = captureRecord(raw, EVENT_BASE.length + 3)
  if (!s) return { issue: 'invalid-evidence' }
  const rawBinding = captureRecord(s.binding, BINDING_KEYS.length)
  if (!rawBinding || !exactFields(rawBinding, BINDING_KEYS)) return { issue: 'invalid-evidence' }
  const id = rawBinding.requestId
  const token = rawBinding.nonce
  if (!opaque(id) || !nonce(token)) return { issue: 'invalid-evidence' }
  const isForeign = id !== expected.requestId && token !== expected.nonce
  const actual = captureBindingRecord(rawBinding)
  if (!('binding' in actual)) return { issue: isForeign ? 'invalid-evidence'
    : actual.reason === 'app-context' ? 'app-context' : actual.reason === 'not-applied' ? 'stale' : 'ambiguous-evidence' }

  const parsed = parseEvent(s, actual.binding)
  if (isForeign) {
    // ONLY a fully validated, truly unrelated receipt may be ignored. A
    // malformed foreign receipt, or one echoing this attempt's nonce rather
    // than its own, is uncertainty; same native flow is reuse/multiplex.
    if ('issue' in parsed && !parsed.validNegative) return { issue: parsed.issue }
    return actual.binding.flowId === expected.flowId ? { issue: 'ambiguous-evidence' } : { foreign: true }
  }
  if (id !== expected.requestId || token !== expected.nonce) return { issue: 'ambiguous-evidence' }
  const mismatch = compareBinding(expected, actual.binding)
  if (mismatch) return { issue: mismatch }
  if (!time(s.at) || s.at < openedAt || s.at > closedAt) return { issue: 'expired' }
  return 'evidence' in parsed ? parsed : { issue: parsed.issue }
}

// Compare exact copied primitive evidence; no original object or toJSON hooks.
// Same eventId + exact receipt may arrive twice; distinct role receipts are
// ambiguous for this single-flow MVP (collector must deduplicate real events).
function sameEvidence(a: CapturedEvidence, b: CapturedEvidence): boolean {
  if (a.kind !== b.kind || a.eventId !== b.eventId || a.at !== b.at) return false
  if (a.kind === 'engine-decision' && b.kind === 'engine-decision') {
    return a.action === b.action && a.match === b.match && a.ruleIndex === b.ruleIndex
  }
  if ((a.kind === 'native-reject' || a.kind === 'client-closed') &&
      (b.kind === 'native-reject' || b.kind === 'client-closed')) return a.rejectId === b.rejectId
  return true
}
const ISSUE_ORDER: readonly ObservationUnknownReason[] = ['stale', 'app-context', 'contradictory-evidence',
  'ambiguous-evidence', 'expired', 'degraded-evidence', 'invalid-evidence']

function reduceEvidence(requestId: string, expected: ObservationBinding, evidence: unknown, openedAt: number, closedAt: number): ObservationFixtureVerdict {
  if (!Array.isArray(evidence)) return unknown(requestId, 'invalid-evidence')
  const length: unknown = Object.getOwnPropertyDescriptor(evidence, 'length')?.value
  if (!time(length) || length > MAX_EVENTS) return unknown(requestId, 'invalid-evidence')
  const issues = new Set<ObservationUnknownReason>()
  const byId = new Map<string, CapturedEvidence>()
  const byKind = new Map<CapturedEvidence['kind'], CapturedEvidence>()
  const actions = new Set<ObservationRouteAction>()
  // This array belongs to the module-owned immutable DTO, never to the
  // producer. No raw producer callbacks or mutable references exist here.
  for (let i = 0; i < length; i++) {
    const entry = Object.getOwnPropertyDescriptor(evidence, String(i))
    if (!entry || !('value' in entry)) { issues.add('invalid-evidence'); continue }
    let item: CapturedEvent
    try { item = captureEvent(entry.value, expected, openedAt, closedAt) }
    catch { issues.add('invalid-evidence'); continue }
    if ('foreign' in item) continue
    if ('issue' in item) { issues.add(item.issue); continue }
    const e = item.evidence
    if (e.kind === 'engine-decision') actions.add(e.action)
    const previousId = byId.get(e.eventId)
    if (previousId && !sameEvidence(previousId, e)) issues.add('ambiguous-evidence')
    else if (!previousId) byId.set(e.eventId, e)
    const previousKind = byKind.get(e.kind)
    if (previousKind && !sameEvidence(previousKind, e)) issues.add('ambiguous-evidence')
    else if (!previousKind) byKind.set(e.kind, e)
  }
  const has = (kind: CapturedEvidence['kind']) => byKind.has(kind)
  const direct = has('direct-egress'), proxy = has('proxy-forwarded'), rejected = has('native-reject')
  const server = has('server-accepted'), response = has('client-https-response'), closed = has('client-closed')
  if (actions.size > 1 || (direct && proxy) || (direct && actions.has('proxy')) || (proxy && actions.has('direct')) ||
      ((rejected || closed || actions.has('reject')) && (direct || proxy || server || response || actions.has('direct') || actions.has('proxy')))) {
    issues.add('contradictory-evidence')
  }
  const rejectedEvent = byKind.get('native-reject')
  const closedEvent = byKind.get('client-closed')
  if (rejectedEvent?.kind === 'native-reject' && closedEvent?.kind === 'client-closed' &&
      rejectedEvent.rejectId !== closedEvent.rejectId) issues.add('ambiguous-evidence')

  const engine = byKind.get('engine-decision')
  // Arrival order is irrelevant; evidence timestamps are actual comparable
  // event-time on one trusted monotonic collector, not receipt timestamp.
  const forward = byKind.get(direct ? 'direct-egress' : 'proxy-forwarded')
  const accepted = byKind.get('server-accepted')
  const https = byKind.get('client-https-response')
  // Multiple conflicting receipts are already sticky ambiguous. Do not
  // choose an arbitrary first arrival as the event-time witness for a
  // causal verdict; only compare unique role receipts.
  if (!issues.has('ambiguous-evidence') && engine?.kind === 'engine-decision') {
    if ((forward && engine.at > forward.at) || (forward && accepted && forward.at > accepted.at) ||
        (accepted && https && accepted.at > https.at) || (rejectedEvent && engine.at > rejectedEvent.at) ||
        (rejectedEvent && closedEvent && rejectedEvent.at > closedEvent.at)) issues.add('contradictory-evidence')
  }
  for (const issue of ISSUE_ORDER) if (issues.has(issue)) return unknown(requestId, issue)
  if (engine?.kind !== 'engine-decision') return unknown(requestId, 'missing-positive-evidence')
  const ok = engine.action === 'direct' ? direct && server && response
    : engine.action === 'proxy' ? proxy && server && response
    : rejectedEvent?.kind === 'native-reject' && closedEvent?.kind === 'client-closed' &&
      rejectedEvent.rejectId === closedEvent.rejectId && !server && !response
  if (!ok) return unknown(requestId, 'missing-positive-evidence')
  return Object.freeze({ requestId, kind: 'OBSERVED', basis: 'correlated-fixture-evidence',
    action: engine.action, match: engine.match, ...(engine.ruleIndex !== undefined ? { ruleIndex: engine.ruleIndex } : {}) })
}

/** Evaluate an opaque module-owned fixture snapshot, never a raw DTO,
 * mutable source, or intermediate stream. Structural lookalikes and any raw
 * inputs (even frozen DTOs) return snapshot-unverified without inspecting
 * their fields or invoking callbacks. Repeat evaluation of an owned snapshot
 * is deterministic, not a replay registry; its lifetime is the local handle.
 * Native collector and delivery-context validity remain separate obligations. */
export function evaluateRouteObservationFixture(snapshot: unknown): ObservationFixtureVerdict {
  if (!snapshot || typeof snapshot !== 'object') return unknown('', 'snapshot-unverified')
  const input = OWNED_FIXTURES.get(snapshot)
  if (!input) return unknown('', 'snapshot-unverified')
  let requestId = ''
  try {
    const envelope = record(input, ['attempt', 'completion'])
    if (!envelope) return unknown(requestId, 'invalid-attempt')
    const attempt = record(envelope.attempt, ['provenance', 'acceptance', 'kernel', 'routingMode', 'nonceUse', 'binding', 'openedAt', 'deadline', 'transport'])
    if (!attempt) return unknown(requestId, 'invalid-attempt')
    const captured = captureBinding(attempt.binding)
    requestId = captured.requestId
    if (!('binding' in captured)) return unknown(requestId, captured.reason)
    if (attempt.provenance !== 'fixture-opened' || attempt.acceptance !== 'native-accepted' ||
        attempt.kernel !== 'mihomo' || attempt.routingMode !== 'rule') return unknown(requestId, 'not-applied')
    if (attempt.nonceUse !== 'fresh-single-use') return unknown(requestId, 'ambiguous-evidence')
    if (!time(attempt.openedAt) || !time(attempt.deadline) || attempt.deadline <= attempt.openedAt ||
        attempt.deadline - attempt.openedAt > MAX_ATTEMPT_MS) return unknown(requestId, 'invalid-attempt')
    if (!freshTransport(attempt.transport)) return unknown(requestId, 'degraded-evidence')
    const completion = record(envelope.completion, ['provenance', 'complete', 'binding', 'current', 'closedAt', 'now', 'transport', 'evidence'])
    if (!completion || completion.provenance !== 'fixture-sealed') return unknown(requestId, 'invalid-completion')
    if (completion.complete !== true) return unknown(requestId, 'incomplete-evidence')
    if (!time(completion.closedAt) || !time(completion.now) || completion.closedAt < attempt.openedAt ||
        completion.closedAt > completion.now || completion.now > attempt.deadline) return unknown(requestId, 'expired')
    if (!freshTransport(completion.transport)) return unknown(requestId, 'degraded-evidence')
    const end = captureBinding(completion.binding)
    if (!('binding' in end)) return unknown(requestId, end.reason === 'app-context' ? 'app-context' : 'stale')
    const mismatch = compareBinding(captured.binding, end.binding)
    if (mismatch) return unknown(requestId, mismatch)
    const verdict = reduceEvidence(requestId, captured.binding, completion.evidence, attempt.openedAt, completion.closedAt)
    // Both evidence and final witness belong to the same module-owned
    // immutable snapshot. No repeated raw references can race here.
    // Native publication lock must independently check actual latest state.
    const currentMismatch = compareCurrent(captured.binding, completion.current)
    return currentMismatch ? unknown(requestId, currentMismatch) : verdict
  } catch { return unknown(requestId, 'invalid-evidence') }
}
