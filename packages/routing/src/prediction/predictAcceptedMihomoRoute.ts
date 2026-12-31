import { predictMihomoRoute, type MihomoRoutePrediction, type RouteUnknownReason } from './predictMihomoRoute'

/** P2 offline contract only. These values must be captured in privileged native
 * code from accepted/current kernel state, never deserialized from renderer
 * IPC, settings, a profile fingerprint, or a compiled-but-unaccepted file.
 * Matching stamps are correlation, not cryptographic or native attestation. */
export interface AppliedRouteStamp {
  instanceId: string
  generation: number
  configSha256: string
  rulesSha256: string
  selectorSha256: string
  routingRevision: number
  dnsRevision: number
  providerRevision: number
  admissionRevision: number
  selectionRevision: number
}

type Platform = 'windows' | 'android'
type GroupType = 'select' | 'url-test' | 'fallback' | 'load-balance'

export type EffectiveSelectorNode =
  | { kind: 'group'; name: string; type: GroupType; members: readonly string[]; membershipComplete: true }
  | { kind: 'leaf'; name: string; protocol: string; egress: 'verified-vpn'; alternateEgressExcluded: true }

/** An adapter may only populate this from exact accepted native rules and
 * effective native rooted topology (reachable nodes only; adapter must also
 * detect duplicate/ambiguous name definitions before projection); provider expansion and any implicit group
 * fallback/defaults must already be accounted for. No source YAML inference. */
export interface AcceptedRouteSnapshot {
  provenance: 'native-accepted'
  platform: Platform
  kernel: 'mihomo'
  routingMode: 'rule'
  stamp: AppliedRouteStamp
  rules: readonly string[]
  selectorGraph: readonly EffectiveSelectorNode[]
  selectorGraphComplete: true
}

/** Read from native event-driven state; no extra kernel call on route input.
 * A consumer must capture current state and snapshot atomically under its
 * lifecycle lock, or compare independent before/after state as below. */
export interface CurrentRouteState {
  provenance: 'native-current'
  platform: Platform
  kernel: string
  routingMode: string
  stamp: AppliedRouteStamp
  status: 'running' | 'not-running'
  transitioning: boolean
  desiredMatchesApplied: boolean
}

export interface RouteAdmission {
  provenance: 'native-app-admission'
  platform: Platform
  stamp: AppliedRouteStamp
  /** Opaque native context identifier, bound to the check subject; no paths. */
  contextId: string
  scope: 'engine-admitted' | 'excluded' | 'unknown'
  windowsProcessName?: string
}

export interface RouteCheckIdentity {
  readonly requestId: string
  readonly hostname: string
  readonly contextId: string
}

export interface AcceptedRouteCheck {
  requestId: string
  hostname: string
  contextId: string
  snapshot?: AcceptedRouteSnapshot
  before?: CurrentRouteState
  after?: CurrentRouteState
  admission?: RouteAdmission
}

export type AcceptedRoutePrediction =
  | Readonly<{ kind: 'PREDICTED'; basis: 'native-accepted-snapshot'; generation: number; /** Internal only: never send native stamp or context over IPC. */ stamp: Readonly<AppliedRouteStamp>; platform: Platform; identity: RouteCheckIdentity; action: 'proxy' | 'direct' | 'reject'; ruleIndex: number; ruleType: 'DOMAIN' | 'DOMAIN-SUFFIX' | 'PROCESS-NAME' | 'MATCH' }>
  | { kind: 'UNKNOWN'; reason: RouteUnknownReason | 'selector-unverified' | 'payload-unverified'; blockedAt?: number }

function unknown(reason: RouteUnknownReason | 'selector-unverified' | 'payload-unverified'): AcceptedRoutePrediction {
  return { kind: 'UNKNOWN', reason }
}

const HEX256 = /^[a-f0-9]{64}$/
const OPAQUE = /^[a-zA-Z0-9_-]{1,128}$/
function opaque(value: unknown): value is string {
  return typeof value === 'string' && OPAQUE.test(value)
}
function revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}
function validStamp(value: AppliedRouteStamp | undefined): value is AppliedRouteStamp {
  return !!value && opaque(value.instanceId) && revision(value.generation) &&
    [value.configSha256, value.rulesSha256, value.selectorSha256].every(hash => typeof hash === 'string' && HEX256.test(hash)) &&
    revision(value.routingRevision) && revision(value.dnsRevision) &&
    revision(value.providerRevision) && revision(value.admissionRevision) &&
    revision(value.selectionRevision)
}
/** Snapshot each primitive field exactly once, dropping any extra fields,
 * accessors on the returned object and serialization hooks. */
function captureStamp(value: AppliedRouteStamp | undefined): Readonly<AppliedRouteStamp> | undefined {
  if (!value) return undefined
  const stamp = {
    instanceId: value.instanceId, generation: value.generation, configSha256: value.configSha256,
    rulesSha256: value.rulesSha256, selectorSha256: value.selectorSha256,
    routingRevision: value.routingRevision, dnsRevision: value.dnsRevision,
    providerRevision: value.providerRevision, admissionRevision: value.admissionRevision,
    selectionRevision: value.selectionRevision,
  }
  return validStamp(stamp) ? Object.freeze(stamp) : undefined
}
function sameStamp(a: AppliedRouteStamp | undefined, b: AppliedRouteStamp | undefined): boolean {
  return validStamp(a) && validStamp(b) && a.instanceId === b.instanceId &&
    a.generation === b.generation && a.configSha256 === b.configSha256 &&
    a.rulesSha256 === b.rulesSha256 && a.selectorSha256 === b.selectorSha256 &&
    a.routingRevision === b.routingRevision && a.dnsRevision === b.dnsRevision &&
    a.providerRevision === b.providerRevision && a.admissionRevision === b.admissionRevision &&
    a.selectionRevision === b.selectionRevision
}

const GROUP_TYPES = new Set(['select', 'url-test', 'fallback', 'load-balance'])
// Conservative initial capability list. Native adapter must independently
// exclude alternate/dialer/sidecar/direct egress. Protocol alone is no proof.
const LEAF_TYPES = new Set(['ss', 'vmess', 'vless', 'trojan', 'hysteria2', 'wireguard', 'tuic'])
const RESERVED = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE', 'GLOBAL'])
const MAX_NODES = 4096
const MAX_EDGES = 32768
function nameValid(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    value.trim() === value && !/[\x00-\x1f\x7f-\x9f]/.test(value)
}

/** Copy bounded primitive data by index, once. Never call input array
 * map/iterator/toJSON, and never verify one object then hash another reading
 * of it. Capture rejects holes/invalid fields and ignores unrelated hooks. */
function captureSelectorGraph(nodes: readonly EffectiveSelectorNode[]): readonly EffectiveSelectorNode[] | null {
  if (!Array.isArray(nodes)) return null
  const length = nodes.length
  if (!Number.isSafeInteger(length) || length < 1 || length > MAX_NODES) return null
  const graph: EffectiveSelectorNode[] = []
  let edges = 0
  for (let i = 0; i < length; i++) {
    const node: EffectiveSelectorNode | undefined = nodes[i]
    if (!node) return null
    const name = node.name
    const kind = node.kind
    if (!nameValid(name)) return null
    if (kind === 'group') {
      const type = node.type
      const membershipComplete = node.membershipComplete
      const rawMembers = node.members
      if (!GROUP_TYPES.has(type) || membershipComplete !== true || !Array.isArray(rawMembers)) return null
      const count = rawMembers.length
      if (!Number.isSafeInteger(count) || count < 1 || (edges += count) > MAX_EDGES) return null
      const members: string[] = []
      for (let j = 0; j < count; j++) {
        const member: unknown = rawMembers[j]
        if (!nameValid(member)) return null
        members.push(member)
      }
      graph.push(Object.freeze({ kind, name, type, membershipComplete, members: Object.freeze(members) }))
    } else if (kind === 'leaf') {
      const protocol = node.protocol
      const egress = node.egress
      const alternateEgressExcluded = node.alternateEgressExcluded
      if (!LEAF_TYPES.has(protocol) || egress !== 'verified-vpn' || alternateEgressExcluded !== true) return null
      graph.push(Object.freeze({ kind, name, protocol, egress, alternateEgressExcluded }))
    } else return null
  }
  return Object.freeze(graph)
}

/** Verify every structurally reachable leaf of the captured graph, not just
 * selected/current/best. Iterative bounded traversal avoids stack overflow. */
function verifyCapturedSelectorGraph(nodes: readonly EffectiveSelectorNode[]): boolean {
  const byName = new Map<string, EffectiveSelectorNode>()
  const foldedNames = new Set<string>()
  for (const node of nodes) {
    if (foldedNames.has(node.name.toUpperCase()) || RESERVED.has(node.name.toUpperCase())) return false
    byName.set(node.name, node)
    foldedNames.add(node.name.toUpperCase())
  }
  if (byName.get('SLAVE-SELECT')?.kind !== 'group') return false
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const pending: Array<{ name: string; leaving: boolean }> = [{ name: 'SLAVE-SELECT', leaving: false }]
  while (pending.length) {
    const { name, leaving } = pending.pop()!
    if (leaving) { visiting.delete(name); visited.add(name); continue }
    if (visiting.has(name)) return false
    if (visited.has(name)) continue
    const node = byName.get(name)
    if (!node) return false
    if (node.kind === 'leaf') {
      if (!LEAF_TYPES.has(node.protocol) || node.egress !== 'verified-vpn' || node.alternateEgressExcluded !== true) return false
      visited.add(name)
      continue
    }
    if (!GROUP_TYPES.has(node.type) || node.membershipComplete !== true || node.members.length === 0 ||
        node.members.some(member => !nameValid(member)) || new Set(node.members).size !== node.members.length) return false
    visiting.add(name)
    pending.push({ name, leaving: true })
    for (const member of node.members) pending.push({ name: member, leaving: false })
  }
  return visited.size === nodes.length
}

export function verifyEffectiveSelectorGraph(nodes: readonly EffectiveSelectorNode[]): boolean {
  try {
    const graph = captureSelectorGraph(nodes)
    return graph !== null && verifyCapturedSelectorGraph(graph)
  } catch { return false }
}

/** Canonical protocol encoding: UTF-8 JSON string arrays, ordered rules,
 * graph nodes in captured order, group member order preserved. Object field
 * order / unrelated extras do not affect the canonical digest. Native
 * adapters must use this exact encoding for independently accepted evidence.
 * This only verifies payload consistency, not native acceptance. */
// JSON serialization of primitive values only. Even a toJSON inherited from
// an array prototype cannot change the captured ordered payload.
function encodePrimitiveArray(values: readonly (string | boolean | readonly string[])[]): string {
  return '[' + values.map(value => typeof value === 'string' || typeof value === 'boolean'
    ? JSON.stringify(value) : encodePrimitiveArray(value)).join(',') + ']'
}
function encodeCapturedSelectorGraph(nodes: readonly EffectiveSelectorNode[]): string {
  return '[' + nodes.map(node => encodePrimitiveArray(node.kind === 'group'
    ? [node.kind, node.name, node.type, node.members, node.membershipComplete]
    : [node.kind, node.name, node.protocol, node.egress, node.alternateEgressExcluded])).join(',') + ']'
}
export function encodeSelectorGraph(nodes: readonly EffectiveSelectorNode[]): string {
  const graph = captureSelectorGraph(nodes)
  if (!graph || !verifyCapturedSelectorGraph(graph)) throw new Error('Unverified selector graph')
  return encodeCapturedSelectorGraph(graph)
}
async function sha256(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value)
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}
const MAX_RULES = 100000
const MAX_RULE_BYTES_APPROX = 8 * 1024 * 1024
function captureRules(rules: readonly string[]): readonly string[] | null {
  if (!Array.isArray(rules)) return null
  const length = rules.length
  if (!Number.isSafeInteger(length) || length < 1 || length > MAX_RULES) return null
  let size = 0
  const copy: string[] = []
  for (let i = 0; i < length; i++) {
    const rule: unknown = rules[i]
    if (typeof rule !== 'string' || rule.length > 4096) return null
    size += rule.length
    if (size > MAX_RULE_BYTES_APPROX) return null
    copy.push(rule)
  }
  return Object.freeze(copy)
}

function captureCurrent(state: CurrentRouteState | undefined) {
  if (!state) return undefined
  return {
    provenance: state.provenance, platform: state.platform, kernel: state.kernel,
    routingMode: state.routingMode, stamp: captureStamp(state.stamp),
    status: state.status, transitioning: state.transitioning,
    desiredMatchesApplied: state.desiredMatchesApplied,
  }
}

/** Pure preflight and static interpretation, never OBSERVED. Missing native
 * data returns UNKNOWN. No native adapters are implemented by this slice. */
export async function predictAcceptedMihomoRoute(input: AcceptedRouteCheck): Promise<AcceptedRoutePrediction> {
  try { return await predictCaptured(input) } catch { return unknown('payload-unverified') }
}
async function predictCaptured(input: AcceptedRouteCheck): Promise<AcceptedRoutePrediction> {
  const { snapshot, admission, hostname, requestId, contextId } = input
  const before = captureCurrent(input.before)
  const after = captureCurrent(input.after)
  if (!snapshot) return unknown('not-applied')
  const { provenance, kernel, routingMode, platform, selectorGraphComplete } = snapshot
  const stamp = captureStamp(snapshot.stamp)
  if (provenance !== 'native-accepted' ||
      !before || before.provenance !== 'native-current' || !after || after.provenance !== 'native-current' ||
      !stamp || !before.stamp || !after.stamp) return unknown('not-applied')
  if (kernel !== 'mihomo' || before.kernel !== 'mihomo' || after.kernel !== 'mihomo') return unknown('unsupported-kernel')
  if (routingMode !== 'rule' || before.routingMode !== 'rule' || after.routingMode !== 'rule') return unknown('unsupported-mode')
  if (before.status !== 'running' || after.status !== 'running') return unknown('not-applied')
  if ((platform !== 'windows' && platform !== 'android') ||
      before.platform !== platform || after.platform !== platform ||
      before.transitioning !== false || after.transitioning !== false ||
      before.desiredMatchesApplied !== true || after.desiredMatchesApplied !== true ||
      !sameStamp(stamp, before.stamp) || !sameStamp(stamp, after.stamp)) return unknown('stale')
  if (!opaque(contextId) || !opaque(requestId) || !admission ||
      admission.provenance !== 'native-app-admission' || admission.platform !== platform ||
      !sameStamp(stamp, captureStamp(admission.stamp)) ||
      contextId !== admission.contextId || admission.scope !== 'engine-admitted') return unknown('app-context')
  const windowsProcessName = platform === 'windows' ? admission.windowsProcessName : undefined
  const graph = captureSelectorGraph(snapshot.selectorGraph)
  if (selectorGraphComplete !== true || !graph || !verifyCapturedSelectorGraph(graph)) return unknown('selector-unverified')
  const rules = captureRules(snapshot.rules)
  if (!rules) return unknown('payload-unverified')
  // Only copied primitives are read after validation; the exact same captured
  // graph/rules are hashed, interpreted and bound to the returned receipt.
  const identity = Object.freeze({ requestId, hostname, contextId })
  try {
    const encodedRules = encodePrimitiveArray(rules)
    const encodedGraph = encodeCapturedSelectorGraph(graph)
    const [rulesHash, graphHash] = await Promise.all([sha256(encodedRules), sha256(encodedGraph)])
    if (rulesHash !== stamp.rulesSha256 || graphHash !== stamp.selectorSha256) return unknown('payload-unverified')
  } catch { return unknown('payload-unverified') }
  const result: MihomoRoutePrediction = predictMihomoRoute({
    hostname,
    orderedRules: rules,
    context: {
      kernel: 'mihomo', routingMode: 'rule', rulesStatus: 'available',
      trafficScope: 'engine-admitted', proxyGroupVerified: true,
      ...(windowsProcessName !== undefined ? { windowsProcessName } : {}),
    },
  })
  if (result.kind === 'UNKNOWN') return result
  return Object.freeze({ ...result, basis: 'native-accepted-snapshot', generation: stamp.generation, stamp, platform, identity })
}

/** Mandatory final native cache check before delivery; generation number alone
 * can repeat after restart. The caller must atomically validate this and its
 * latest request/context identity before publishing a sanitized IPC response.
 * After delivery the renderer must invalidate on native lifecycle events. */
export function isAcceptedPredictionCurrent(
  result: AcceptedRoutePrediction,
  current: CurrentRouteState | undefined,
  latestIdentity: RouteCheckIdentity | undefined,
): boolean {
  try {
    const state = captureCurrent(current)
    return result.kind === 'PREDICTED' && Object.isFrozen(result) && Object.isFrozen(result.stamp) && Object.isFrozen(result.identity) &&
      result.generation === result.stamp.generation && !!latestIdentity &&
      latestIdentity.requestId === result.identity.requestId && latestIdentity.hostname === result.identity.hostname &&
      latestIdentity.contextId === result.identity.contextId && !!state && state.provenance === 'native-current' &&
      state.platform === result.platform && state.kernel === 'mihomo' && state.routingMode === 'rule' &&
      state.status === 'running' && state.transitioning === false && state.desiredMatchesApplied === true &&
      sameStamp(result.stamp, state.stamp)
  } catch { return false }
}
