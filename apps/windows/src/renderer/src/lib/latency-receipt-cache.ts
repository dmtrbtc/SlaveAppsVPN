/**
 * Internal, unwired URLTest freshness gate. This is not route observation or
 * native authenticity. A future trusted collector must produce frozen plain
 * receipts and a fresh current witness from accepted runtime authority, under
 * its lifecycle synchronization. Arrival time, display name, or connectedAt
 * alone cannot mint a witness. No legacy payload is accepted as current.
 */
export interface LatencyProbeContext {
  readonly engineInstance: string
  readonly connectionEpoch: number
  readonly acceptedConfigGeneration: number
  readonly sourceRevision: number
  readonly selectionRevision: number
  readonly networkEpoch: number
}

export interface LatencyProbeTarget {
  readonly nodeId: string
  readonly sourceId: string
  readonly proxyName: string
}

export interface LatencyProbeRequest {
  readonly cacheIncarnation: string
  readonly requestId: number
  readonly context: LatencyProbeContext
  readonly targets: readonly LatencyProbeTarget[]
  readonly deadlineMs: number
}

export interface LatencyProbeReceipt {
  readonly cacheIncarnation: string
  readonly requestId: number
  readonly context: LatencyProbeContext
  readonly target: LatencyProbeTarget
  readonly modality: 'NATIVE_URLTEST'
  readonly outcome: 'MEASURED' | 'NO_RESULT' | 'UNKNOWN'
  readonly latencyMs: number | null
}

export type LatencyCacheValue =
  | Readonly<{ status: 'NOT_TESTED' }>
  | Readonly<{ status: 'MEASURED'; latencyMs: number; ageMs: number }>
  | Readonly<{ status: 'NO_RESULT'; ageMs: number }>

const NOT_TESTED: LatencyCacheValue = Object.freeze({ status: 'NOT_TESTED' as const })
const MAX_TARGETS = 512
const MAX_REQUEST_MS = 60_000
const MAX_AGE_MS = 60_000
const contextKeys = ['engineInstance', 'connectionEpoch', 'acceptedConfigGeneration', 'sourceRevision', 'selectionRevision', 'networkEpoch'] as const
const targetKeys = ['nodeId', 'sourceId', 'proxyName'] as const
const bindingKeys = ['cacheIncarnation', 'requestId', 'context', 'target', 'modality'] as const
const receiptKeys = [...bindingKeys, 'outcome', 'latencyMs'] as const
const resultKeys = ['outcome', 'latencyMs'] as const

// The contract deliberately accepts only trusted, frozen plain DTOs. Exact
// own data descriptors avoid accessor/coercion/extra-field interpretation.
// This validates shape, not cryptographic or native authenticity.
function dataRecord(value: unknown, keys: readonly string[], exact = true): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || !Object.isFrozen(value)) return null
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return null
  if (exact && Reflect.ownKeys(value).length !== keys.length) return null
  const result: Record<string, unknown> = Object.create(null)
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !('value' in descriptor) || descriptor.writable || descriptor.configurable) return null
    result[key] = descriptor.value
  }
  return result
}

function integer(value: unknown, minimum = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum
}
function opaqueId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value)
}
function displayName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    value.trim() === value && !/[^\x20-\x7e\x80-\uffff]/.test(value)
}
function captureContext(input: unknown): LatencyProbeContext | null {
  const v = dataRecord(input, contextKeys)
  if (!v || !opaqueId(v.engineInstance) || !integer(v.connectionEpoch, 1) ||
    !integer(v.acceptedConfigGeneration, 1) || !integer(v.sourceRevision) ||
    !integer(v.selectionRevision) || !integer(v.networkEpoch)) return null
  return Object.freeze({ engineInstance: v.engineInstance, connectionEpoch: v.connectionEpoch,
    acceptedConfigGeneration: v.acceptedConfigGeneration, sourceRevision: v.sourceRevision,
    selectionRevision: v.selectionRevision, networkEpoch: v.networkEpoch })
}
function captureTarget(input: unknown): LatencyProbeTarget | null {
  const v = dataRecord(input, targetKeys)
  if (!v || !opaqueId(v.nodeId) || !opaqueId(v.sourceId) || !displayName(v.proxyName)) return null
  return Object.freeze({ nodeId: v.nodeId, sourceId: v.sourceId, proxyName: v.proxyName })
}
function sameContext(a: LatencyProbeContext, b: LatencyProbeContext): boolean {
  return contextKeys.every(key => a[key] === b[key])
}
function sameTarget(a: LatencyProbeTarget, b: LatencyProbeTarget): boolean {
  return targetKeys.every(key => a[key] === b[key])
}
function captureTargets(input: unknown): readonly LatencyProbeTarget[] | null {
  if (!Array.isArray(input) || !Object.isFrozen(input) || Object.getPrototypeOf(input) !== Array.prototype) return null
  const length = Object.getOwnPropertyDescriptor(input, 'length')?.value
  if (!integer(length, 1) || length > MAX_TARGETS || Reflect.ownKeys(input).length !== length + 1) return null
  const targets: LatencyProbeTarget[] = []
  const ids = new Set<string>(), names = new Set<string>()
  for (let i = 0; i < length; i++) {
    const entry = Object.getOwnPropertyDescriptor(input, String(i))
    if (!entry || !('value' in entry) || entry.writable || entry.configurable) return null
    const target = captureTarget(entry.value)
    // Existing UI is keyed by name, so ambiguous duplicates must not enter
    // this batch until display mapping uses a proven unique target identity.
    if (!target || ids.has(target.nodeId) || names.has(target.proxyName)) return null
    ids.add(target.nodeId); names.add(target.proxyName); targets.push(target)
  }
  return Object.freeze(targets)
}
type ReceiptBinding = Pick<LatencyProbeReceipt, 'cacheIncarnation' | 'requestId' | 'context' | 'target' | 'modality'>

function isIncarnation(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}
function createIncarnation(): string | null {
  // Random per-owner identity prevents a new cache with round 1 accepting an
  // old cache's round 1. This is a local correlation nonce, not native proof.
  // No predictable counter/time fallback when secure randomness unavailable.
  try {
    const value = globalThis.crypto?.randomUUID()
    return isIncarnation(value) ? value : null
  } catch { return null }
}
function captureReceiptBinding(input: unknown): ReceiptBinding | null {
  const v = dataRecord(input, bindingKeys, false)
  if (!v || !isIncarnation(v.cacheIncarnation) || !integer(v.requestId, 1) || v.modality !== 'NATIVE_URLTEST') return null
  const context = captureContext(v.context), target = captureTarget(v.target)
  if (!context || !target) return null
  return Object.freeze({ cacheIncarnation: v.cacheIncarnation, requestId: v.requestId, context, target, modality: v.modality })
}
function captureReceiptResult(input: unknown): Pick<LatencyProbeReceipt, 'outcome' | 'latencyMs'> | null {
  // Binding fields were already captured from this immutable DTO. Check the
  // complete shape without reading binding fields again, then inspect result.
  if (typeof input !== 'object' || input === null || Reflect.ownKeys(input).length !== receiptKeys.length) return null
  const v = dataRecord(input, resultKeys, false)
  if (!v) return null
  if (v.outcome === 'MEASURED') {
    if (typeof v.latencyMs !== 'number' || !Number.isFinite(v.latencyMs) || v.latencyMs < 0 || v.latencyMs >= 65535) return null
    return Object.freeze({ outcome: v.outcome, latencyMs: v.latencyMs })
  }
  if ((v.outcome !== 'UNKNOWN' && v.outcome !== 'NO_RESULT') || v.latencyMs !== null) return null
  return Object.freeze({ outcome: v.outcome, latencyMs: null })
}

interface Stored {
  readonly outcome: LatencyProbeReceipt['outcome']
  readonly latencyMs: number | null
  readonly conflict: boolean
}
interface Round {
  readonly request: LatencyProbeRequest
  readonly startedMs: number
  readonly results: Map<string, Stored>
}

/**
 * All `nowMs` values are the gate's *same local monotonic clock* in integer ms,
 * never native wall timestamps. A deadline bounds transport delay; age is
 * conservatively measured from request start, not receipt arrival. One batch
 * supersedes older batches. A lifecycle change must call invalidate(); the
 * current witness is independently required again at every accept/read.
 */
export function createLatencyReceiptCache() {
  const cacheIncarnation = createIncarnation()
  let round: Round | null = null
  let sequence = 0
  let operation = Symbol()
  let lastNow = 0

  function invalidate(): void {
    operation = Symbol()
    round = null
  }
  function validClock(nowMs: number): boolean {
    if (!integer(nowMs) || nowMs < lastNow || nowMs > Number.MAX_SAFE_INTEGER - MAX_REQUEST_MS) {
      round = null
      return false
    }
    lastNow = nowMs
    return true
  }

  function begin(contextInput: unknown, targetsInput: unknown, nowMs: number, timeoutMs: number): LatencyProbeRequest | null {
    const ticket = operation = Symbol()
    round = null
    if (!validClock(nowMs) || !cacheIncarnation) return null
    try {
      const context = captureContext(contextInput), targets = captureTargets(targetsInput)
      if (ticket !== operation || !context || !targets || !integer(timeoutMs, 1) || timeoutMs > MAX_REQUEST_MS ||
        sequence >= Number.MAX_SAFE_INTEGER) return null
      const request = Object.freeze({ cacheIncarnation, requestId: ++sequence, context, targets, deadlineMs: nowMs + timeoutMs })
      round = { request, startedMs: nowMs, results: new Map() }
      return request
    } catch { return null }
  }

  function accept(input: unknown, currentInput: unknown, nowMs: number): boolean {
    const ticket = operation = Symbol()
    if (!validClock(nowMs) || !round) return false
    let current: LatencyProbeContext | null
    try { current = captureContext(currentInput) } catch { current = null }
    if (ticket !== operation || !round) return false
    if (!current || !sameContext(round.request.context, current)) { round = null; return false }

    let binding: ReceiptBinding | null
    try { binding = captureReceiptBinding(input) } catch { binding = null }
    if (ticket !== operation || !round || !binding || binding.cacheIncarnation !== round.request.cacheIncarnation ||
      binding.requestId !== round.request.requestId || !sameContext(binding.context, current) || nowMs > round.request.deadlineMs) return false
    const expected = round.request.targets.find(target => target.nodeId === binding.target.nodeId)
    if (!expected || !sameTarget(expected, binding.target)) return false

    // Only a fully correlated malformed receipt can invalidate that target.
    // Foreign/missing binding is ignored, never used to erase unrelated data.
    let result: Pick<LatencyProbeReceipt, 'outcome' | 'latencyMs'> | null
    try { result = captureReceiptResult(input) } catch { result = null }
    if (ticket !== operation || !round) return false
    const previous = round.results.get(expected.nodeId)
    if (!result || previous?.conflict || (previous &&
      (previous.outcome !== result.outcome || previous.latencyMs !== result.latencyMs))) {
      round.results.set(expected.nodeId, { outcome: 'UNKNOWN', latencyMs: null, conflict: true })
      return false
    }
    if (previous) return true // exact repeat cannot extend freshness
    round.results.set(expected.nodeId, { outcome: result.outcome, latencyMs: result.latencyMs, conflict: false })
    return true
  }

  function read(targetInput: unknown, currentInput: unknown, nowMs: number): LatencyCacheValue {
    const ticket = operation = Symbol()
    if (!validClock(nowMs) || !round) return NOT_TESTED
    let current: LatencyProbeContext | null
    try { current = captureContext(currentInput) } catch { current = null }
    if (ticket !== operation || !round) return NOT_TESTED
    if (!current || !sameContext(round.request.context, current)) { round = null; return NOT_TESTED }
    let target: LatencyProbeTarget | null
    try { target = captureTarget(targetInput) } catch { target = null }
    if (ticket !== operation || !round || !target || nowMs - round.startedMs >= MAX_AGE_MS) return NOT_TESTED
    const expected = round.request.targets.find(candidate => candidate.nodeId === target.nodeId)
    if (!expected || !sameTarget(expected, target)) return NOT_TESTED
    const value = round.results.get(target.nodeId)
    if (!value || value.conflict || value.outcome === 'UNKNOWN') return NOT_TESTED
    const ageMs = nowMs - round.startedMs
    if (value.outcome === 'NO_RESULT') return Object.freeze({ status: 'NO_RESULT', ageMs })
    if (value.latencyMs === null) return NOT_TESTED
    return Object.freeze({ status: 'MEASURED', latencyMs: value.latencyMs, ageMs })
  }

  return Object.freeze({ begin, accept, read, invalidate })
}