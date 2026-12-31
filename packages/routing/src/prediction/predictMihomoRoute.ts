/** Static interpretation of a deliberately small subset of the final Mihomo
 * rules list. No IO, lookup, network, settings, or engine calls. The caller
 * still has to establish a current accepted generation and app/OS admission;
 * this result is never a real connection observation. */
export type PredictedRouteAction = 'proxy' | 'direct' | 'reject'

export type RouteUnknownReason =
  | 'unsupported-kernel' | 'unsupported-mode' | 'not-applied' | 'stale' | 'invalid-host'
  | 'app-context' | 'process-context' | 'provider-membership' | 'geosite-membership'
  | 'unresolved-dns' | 'unknown-rule' | 'invalid-rule' | 'unknown-target' | 'no-match'

export type MihomoRoutePrediction =
  | { kind: 'PREDICTED'; basis: 'provided-rules'; action: PredictedRouteAction; ruleIndex: number; ruleType: 'DOMAIN' | 'DOMAIN-SUFFIX' | 'PROCESS-NAME' | 'MATCH' }
  | { kind: 'UNKNOWN'; reason: RouteUnknownReason; blockedAt?: number }

export interface MihomoRoutePredictionInput {
  /** Strictly canonical, lowercase ASCII DNS hostname. The UI parser is separate. */
  hostname: string
  /** The actual ordered, emitted list, including guards and provider rules. */
  orderedRules: readonly string[]
  /** Snapshot and admission metadata must be verified by a later runtime adapter.
   * 'available' just says a rule list was supplied; not that it is live. */
  context: {
    kernel: string
    /** Actual Mihomo mode, verified independently of saved preferences. */
    routingMode: string
    rulesStatus: 'available' | 'stale' | 'unavailable'
    trafficScope: 'engine-admitted' | 'unknown' | 'excluded'
    /** True only when ALL reachable effective SLAVE-SELECT leaves are proven
     * VPN proxy exits for the current accepted generation. DIRECT, REJECT,
     * PASS, direct-typed/disguised leaves, empty/fallback groups, duplicate
     * names, cycles and unknown leaves invalidate that proof. The runtime
     * adapter must establish this, actual rule mode and app/OS admission
     * independently; this pure evaluator cannot attest topology/generation. */
    proxyGroupVerified: boolean
    /** Verified Windows process basename, not inferred from hostname/app UI. */
    windowsProcessName?: string
  }
}

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const PROCESS = /^[a-zA-Z0-9._ -]+$/
const RAW_CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/

// Validate rather than normalize: reject URLs, userinfo, addresses, noncanonical
// IDNs, case changes, trailing dots, and invalid DNS label lengths. URL parsing
// here checks canonical ASCII/IDNA validity only; it performs no lookup/IO.
function isCanonicalHostname(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 253 || value.length === 0) return false
  const labels = value.split('.')
  if (labels.length < 2 || labels.some(label => !LABEL.test(label)) || !/[a-z]/.test(labels.at(-1)!)) return false
  try {
    return new URL(`http://${value}`).hostname === value
  } catch {
    return false
  }
}

function isSafeProcessName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 &&
    value.trim() === value && !RAW_CONTROL.test(value) && PROCESS.test(value)
}

function unknown(reason: RouteUnknownReason, blockedAt?: number): MihomoRoutePrediction {
  return blockedAt === undefined ? { kind: 'UNKNOWN', reason } : { kind: 'UNKNOWN', reason, blockedAt }
}

// These are syntax checks, not membership or target-action inference. An
// unrelated but syntactically valid alias may be skipped; a malformed token
// anywhere in an emitted list makes the input untrustworthy.
function isToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value && !RAW_CONTROL.test(value)
}

function isCidr(value: string, ipv6Only: boolean): boolean {
  const [address, prefix, extra] = value.split('/')
  if (!address || !prefix || extra !== undefined || !/^(?:0|[1-9][0-9]{0,2})$/.test(prefix)) return false
  const n = Number(prefix)
  if (!ipv6Only && n <= 32 && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) {
    return address.split('.').every(part => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)
  }
  if (n > 128 || !address.includes(':') || !/^[0-9a-fA-F:.]+$/.test(address)) return false
  try {
    // Syntactic IPv6 validation only (no lookup or network).
    return new URL(`http://[${address}]/`).hostname.startsWith('[')
  } catch {
    return false
  }
}

// The compiler emits decimal ports; tolerate syntactically valid range/list
// forms without evaluating them. Port selection itself stays unsupported.
function isPortExpression(value: string): boolean {
  const port = (token: string): boolean => /^(?:[1-9]\d{0,4})$/.test(token) && Number(token) <= 65535
  return value.split('/').every(part => {
    const [first, last, extra] = part.split('-')
    return !!first && extra === undefined && port(first) &&
      (last === undefined || (port(last) && Number(first) <= Number(last)))
  })
}

function invalidStructure(orderedRules: readonly string[]): MihomoRoutePrediction | null {
  if (!Array.isArray(orderedRules) || orderedRules.length === 0) return unknown('no-match')
  for (let i = 0; i < orderedRules.length; i++) {
    const rule = orderedRules[i]
    if (!isToken(rule)) return unknown('invalid-rule', i)
    const fields = rule.split(',')
    const type = fields[0]
    if (!isToken(type) || fields.length < 2 || !isToken(fields.at(-1))) return unknown('invalid-rule', i)
    const upper = type.toUpperCase()
    const value = fields[1]
    const target = fields[2]
    const three = fields.length === 3 && isToken(value) && isToken(target)
    const allowNoResolve = three || (fields.length === 4 && isToken(value) && isToken(target) && fields[3] === 'no-resolve')
    switch (upper) {
      case 'MATCH':
        if (type !== upper || i !== orderedRules.length - 1 || fields.length !== 2 || !isToken(value)) return unknown('invalid-rule', i)
        break
      case 'DOMAIN': case 'DOMAIN-SUFFIX':
        if (type !== upper || !three || !isCanonicalHostname(value)) return unknown('invalid-rule', i)
        break
      case 'PROCESS-NAME': case 'PROCESS-PATH': case 'DOMAIN-KEYWORD':
      case 'GEOSITE':
        if (type !== upper || !three) return unknown('invalid-rule', i)
        break
      case 'DST-PORT':
        if (type !== upper || !three || !isToken(value) || !isPortExpression(value)) return unknown('invalid-rule', i)
        break
      case 'GEOIP': case 'RULE-SET':
        if (type !== upper || !allowNoResolve) return unknown('invalid-rule', i)
        break
      case 'IP-CIDR': case 'IP-CIDR6':
        if (type !== upper || !allowNoResolve || !isToken(value) || !isCidr(value, type === 'IP-CIDR6')) return unknown('invalid-rule', i)
        break
      // Other rule languages (e.g. logical matchers) are not parsed here.
      // Their presence is not a structural error by itself; the ordered
      // evaluation will return UNKNOWN if one is reached before a decision.
    }
  }
  if (!orderedRules.at(-1)!.startsWith('MATCH,')) return unknown('no-match')
  return null
}

function targetAction(target: string, proxyGroupVerified: boolean): PredictedRouteAction | null {
  switch (target) {
    case 'DIRECT': return 'direct'
    case 'REJECT': return 'reject'
    case 'SLAVE-SELECT': return proxyGroupVerified === true ? 'proxy' : null
    default: return null
  }
}

export function predictMihomoRoute(input: MihomoRoutePredictionInput): MihomoRoutePrediction {
  const { hostname, orderedRules, context } = input
  if (context.kernel !== 'mihomo') return unknown('unsupported-kernel')
  if (context.routingMode !== 'rule') return unknown('unsupported-mode')
  if (context.rulesStatus === 'stale') return unknown('stale')
  if (context.rulesStatus !== 'available') return unknown('not-applied')
  if (!isCanonicalHostname(hostname)) return unknown('invalid-host')
  if (context.trafficScope !== 'engine-admitted') return unknown('app-context')
  // Validate the entire provided rule list before any early match return.
  const malformed = invalidStructure(orderedRules)
  if (malformed) return malformed

  for (let ruleIndex = 0; ruleIndex < orderedRules.length; ruleIndex++) {
    const rule = orderedRules[ruleIndex]
    if (typeof rule !== 'string' || !rule.length || /[\x00-\x1f\x7f]/.test(rule)) return unknown('invalid-rule', ruleIndex)
    const fields = rule.split(',')
    const type = fields[0]
    let target: string
    if (type === 'MATCH') {
      if (ruleIndex !== orderedRules.length - 1 || fields.length !== 2 || !fields[1]) return unknown('invalid-rule', ruleIndex)
      target = fields[1]
    } else if (type === 'DOMAIN' || type === 'DOMAIN-SUFFIX') {
      if (fields.length !== 3 || !isCanonicalHostname(fields[1]) || !fields[2]) return unknown('invalid-rule', ruleIndex)
      const value = fields[1]
      target = fields[2]
      const matches = hostname === value || (type === 'DOMAIN-SUFFIX' && hostname.endsWith(`.${value}`))
      if (!matches) continue
    } else if (type === 'PROCESS-NAME') {
      if (fields.length !== 3 || !fields[1] || !fields[2]) return unknown('invalid-rule', ruleIndex)
      const expected = fields[1]
      const process = context.windowsProcessName
      if (!isSafeProcessName(process) || !isSafeProcessName(expected)) return unknown('process-context', ruleIndex)
      // Actual Windows semantics may fold case. An exact literal match is safe;
      // a case-only disagreement remains UNKNOWN rather than skipped.
      if (process !== expected) {
        if (process.toLowerCase() === expected.toLowerCase()) return unknown('process-context', ruleIndex)
        continue
      }
      target = fields[2]
    } else {
      // The first unresolved possibly-matching rule blocks a later prediction.
      // No category membership, DNS resolution, path, port or keyword assumptions.
      switch (type) {
        case 'RULE-SET': return unknown('provider-membership', ruleIndex)
        case 'GEOSITE': return unknown('geosite-membership', ruleIndex)
        case 'IP-CIDR': case 'IP-CIDR6': case 'GEOIP': return unknown('unresolved-dns', ruleIndex)
        case 'PROCESS-PATH': return unknown('process-context', ruleIndex)
        default: return unknown('unknown-rule', ruleIndex)
      }
    }
    const action = targetAction(target, context.proxyGroupVerified)
    if (!action) return unknown('unknown-target', ruleIndex)
    return { kind: 'PREDICTED', basis: 'provided-rules', action, ruleIndex, ruleType: type }
  }
  return unknown('no-match')
}
