import type { DnsProfile, DnsResolver, DnsRule } from './DnsProfile'

/**
 * The hardened Android DNS profile, expressed in the shared DnsProfile model so
 * BOTH platforms compile their DNS through one MihomoDnsCompiler (issue #9 + the
 * R0.2 РФ-direct fix). Produces a config functionally equivalent to the former
 * inline `buildAndroidDnsSection`:
 *
 *   - enhanced-mode fake-ip, with `+.ru`/`+.рф`/`geosite:category-ru` and every
 *     proxy NODE domain excluded so they resolve to REAL IPs (GEOIP,RU,DIRECT can
 *     then catch the .ru long-tail; node domains avoid the fake-ip loop).
 *   - DoH-only `nameserver` pool (the chosen provider + Google), carried through
 *     the tunnel (respect-rules); `proxy-server-nameserver` = the same DoH pool.
 *   - plaintext `default-nameserver` bootstrap (Yandex + Google) for residual
 *     direct lookups; `prefer-h3: false` to keep DoH on TCP/443. (IP-literal DoH
 *     means the DoH endpoints themselves need no bootstrap resolution.)
 *   - nameserver-policy: RU TLDs/geosite → Yandex+Google direct; geosite:private
 *     → system; each node domain → system+Google so it resolves before the tunnel.
 */

// RU domains resolve via Yandex DoH carried DIRECTLY (the `#DIRECT` fragment
// bypasses respect-rules proxying, exactly like the old plaintext IPs did),
// so they stay encrypted end-to-end yet still get RU-localised CDN IPs and
// route DIRECT (the DoH host resolves to RU IPs → GeoIP(ru)→DIRECT).
// Plaintext remains ONLY in default-nameserver, where it bootstraps this
// DoH hostname (and serves as the last-resort resolver) — every actual
// lookup is DoH-encrypted. Yandex DoH is the single provider on purpose:
// the old list mixed in Google 8.8.8.8, a NON-RU endpoint that
// respect-rules sent through the tunnel → a parallel DNS dial the Yandex
// winner cancelled ("operation was canceled" log spam + leak).
const RU_DIRECT_RESOLVERS = [
  'https://common.dot.dns.yandex.net/dns-query#DIRECT',
] as const

// Private/corporate names resolve via encrypted direct DoH (Google) — never
// `system`, which under the VpnService TUN loops back into the hijacked DNS.
const PRIVATE_DIRECT_RESOLVERS = [
  'https://dns.google/dns-query#DIRECT',
] as const

// Local/captive-portal entries that must never get a fake-ip. The RU entries
// (+.ru/+.рф/category-ru) are appended only when ruDirectDns is on (bypass/custom)
// — in full/split EVERYTHING (incl. RU) tunnels, so RU domains should fake-ip and
// resolve via DoH like the rest (no plaintext RU leak).
const ANDROID_FAKE_IP_FILTER_BASE = [
  '*.lan', '*.local', '*.localdomain', '*.localhost', 'localhost',
  'time.*.com', 'ntp.*.com', '*.msftncsi.com', '*.msftconnecttest.com',
  'connectivitycheck.gstatic.com', 'captive.apple.com',
] as const

const ANDROID_FAKE_IP_FILTER_RU = ['+.ru', '+.рф', 'geosite:category-ru'] as const

export interface AndroidDnsProfileOptions {
  /** Chosen DoH endpoint (from the user's provider selector). */
  dohUrl: string
  /** Proxy node domains — excluded from fake-ip and resolved directly. */
  nodeDomainSuffixes: readonly string[]
  /**
   * Resolve RU domains via a Russian resolver and keep them on real IPs so they
   * route DIRECT. On for «Обход»/«Свой»; OFF for «Полный»/«Раздельный», where RU
   * also tunnels and must resolve via DoH (no plaintext RU DNS leak). Default on.
   */
  ruDirectDns?: boolean
  /**
   * Extra fake-ip-filter entries (e.g. domains of user DIRECT rules — they must
   * resolve to REAL IPs or the app gets a synthetic 198.18.x despite routing
   * DIRECT). `+.domain` for suffix matches, bare domain for exact.
   */
  extraFakeIpFilter?: readonly string[]
}

export interface AndroidDnsPolicyOptions {
  /** Alternate endpoint of the same provider for proxy hostnames only. */
  nodeDohAlternate?: string
  /** Proxy node domains — excluded from fake-ip and resolved without system DNS. */
  nodeDomainSuffixes: readonly string[]
  /** Whether RU destinations are resolved directly in bypass-style modes. */
  ruDirectDns?: boolean
  /** Domains from user DIRECT routing rules that need real addresses. */
  extraFakeIpFilter?: readonly string[]
  /** Keep preset DoH on TCP/443 unless the user explicitly configured resolvers. */
  disablePreferH3?: boolean
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function disableResolverH3(resolvers: readonly DnsResolver[]): DnsResolver[] {
  return resolvers.map((resolver) => resolver.type === 'doh'
    ? { ...resolver, preferH3: false }
    : resolver)
}

/**
 * Add Android/VpnService safety rules to any shared DNS profile.
 *
 * The selected preset, strategy and advanced user settings remain owned by the
 * shared profile. This decorator only adds the platform constraints that cannot
 * be expressed by a generic desktop profile: node anti-loop resolution, RU
 * direct resolution for bypass-style modes and fake-ip exclusions for DIRECT
 * routing rules.
 */
export function applyAndroidDnsPolicy(
  profile: DnsProfile,
  opts: AndroidDnsPolicyOptions,
): DnsProfile {
  const ruDirectDns = opts.ruDirectDns ?? true
  const primaryResolvers = opts.disablePreferH3
    ? disableResolverH3(profile.nameservers)
    : [...profile.nameservers]
  const fallbackResolvers = profile.fallbackNameservers
    ? opts.disablePreferH3
      ? disableResolverH3(profile.fallbackNameservers)
      : [...profile.fallbackNameservers]
    : undefined
  const bootstrapResolvers = profile.bootstrapNameservers
    ? opts.disablePreferH3
      ? disableResolverH3(profile.bootstrapNameservers)
      : [...profile.bootstrapNameservers]
    : undefined
  const defaultResolvers = profile.defaultNameservers
    ? opts.disablePreferH3
      ? disableResolverH3(profile.defaultNameservers)
      : [...profile.defaultNameservers]
    : undefined

  const ruRules: DnsRule[] = ruDirectDns
    ? [
        { id: 'android-ru-tld', matchType: 'domain_suffix', value: 'ru', resolverTag: [...RU_DIRECT_RESOLVERS] },
        { id: 'android-rf-tld', matchType: 'domain_suffix', value: 'рф', resolverTag: [...RU_DIRECT_RESOLVERS] },
        { id: 'android-ru-geosite', matchType: 'geosite', value: 'category-ru', resolverTag: [...RU_DIRECT_RESOLVERS] },
      ]
    : []
  const nodeResolvers = [...primaryResolvers]
  if (opts.nodeDohAlternate && !nodeResolvers.some(r => r.url === opts.nodeDohAlternate)) {
    nodeResolvers.push({ type: 'doh', url: opts.nodeDohAlternate, preferH3: false })
  }
  const nodeResolverTags = nodeResolvers.map((resolver) => resolver.url)
  const nodeRules: DnsRule[] = opts.nodeDomainSuffixes.map((suffix, index) => ({
    id: `android-node-${index}`,
    matchType: 'domain_suffix',
    value: suffix,
    resolverTag: nodeResolverTags,
  }))

  const fakeIpFilter = profile.fakeIp.enabled
    ? dedupe([
        ...(profile.fakeIp.filter ?? []),
        ...(ruDirectDns ? ANDROID_FAKE_IP_FILTER_RU : []),
        ...opts.nodeDomainSuffixes.map((suffix) => `+.${suffix}`),
        ...(opts.extraFakeIpFilter ?? []),
      ])
    : profile.fakeIp.filter

  return {
    ...profile,
    nameservers: primaryResolvers,
    ...(fallbackResolvers ? { fallbackNameservers: fallbackResolvers } : {}),
    ...(bootstrapResolvers ? { bootstrapNameservers: bootstrapResolvers } : {}),
    ...(defaultResolvers ? { defaultNameservers: defaultResolvers } : {}),
    proxyServerNameservers: nodeResolvers,
    ...(opts.disablePreferH3
      ? { preferH3: false }
      : profile.preferH3 !== undefined
        ? { preferH3: profile.preferH3 }
        : {}),
    fakeIp: {
      ...profile.fakeIp,
      ...(fakeIpFilter ? { filter: fakeIpFilter } : {}),
    },
    rules: [
      ...ruRules,
      // Private/corporate names must NOT use `system` here: under the
      // VpnService TUN the system resolver loops back through the hijacked
      // DNS and always fails (the same loop the node-domain rules below
      // avoid). Resolve them via the direct encrypted bootstrap pool instead.
      {
        id: 'android-private-geosite',
        matchType: 'geosite',
        value: 'private',
        resolverTag: [...PRIVATE_DIRECT_RESOLVERS],
      },
      ...(profile.rules ?? []),
      // Node anti-loop rules are deliberately last so user rules cannot make a
      // proxy endpoint depend on the tunnel that is still being established.
      ...nodeRules,
    ],
  }
}

export function buildAndroidDnsProfile(opts: AndroidDnsProfileOptions): DnsProfile {
  const primaryDoh = opts.dohUrl || 'https://1.1.1.1/dns-query'
  // DoH pool: the chosen provider + Cloudflare + Google IP-literal fallbacks, deduped
  // (so the pool keeps ≥2 distinct providers even if the primary equals one of them).
  // IP-literal endpoints need no plaintext bootstrap a hostile ISP could poison.
  // preferH3:false → DoH on TCP/443 (QUIC/UDP is the first thing RU ISPs throttle),
  // no `#h3=true` suffix.
  const dohUrls = Array.from(new Set([
    primaryDoh,
    'https://1.1.1.1/dns-query',
    'https://8.8.8.8/dns-query',
  ]))
  const dohPool: DnsResolver[] = dohUrls.map((url) => ({ url, type: 'doh', preferH3: false }))

  // Plaintext bootstrap (default-nameserver). With IP-literal DoH (see dohProviders)
  // the DoH endpoints no longer need resolving, so this is only used for the rare
  // direct lookup / last-resort fallback. AliDNS 223.5.5.5 (China) was DROPPED — it
  // is frequently slow/unreachable from RU and only added a wasted query leg; RU-
  // reachable Yandex + Google plaintext are enough for the residual cases.
  const bootstrap: DnsResolver[] = [
    { url: '77.88.8.8', type: 'udp' },
    { url: '8.8.8.8', type: 'udp' },
  ]

  const ruDirectDns = opts.ruDirectDns ?? true

  const ruRules: DnsRule[] = ruDirectDns
    ? [
        { id: 'ru-tld', matchType: 'domain_suffix', value: 'ru', resolverTag: [...RU_DIRECT_RESOLVERS] },
        { id: 'rf-tld', matchType: 'domain_suffix', value: 'рф', resolverTag: [...RU_DIRECT_RESOLVERS] },
        { id: 'ru-geosite', matchType: 'geosite', value: 'category-ru', resolverTag: [...RU_DIRECT_RESOLVERS] },
      ]
    : []

  // Proxy node domains resolve via the DoH pool, NOT `system`. Under the Android
  // VpnService TUN the `system` resolver loops its query back through the tun
  // (hijacked to fake-ip) and ALWAYS fails — «resolve … from system() … all DNS
  // requests failed» — before mihomo retries on the DoH pool. Pointing node
  // domains straight at DoH removes the failed first attempt (log spam + a
  // first-connect stall) and keeps resolution encrypted/poison-resistant. mihomo
  // bootstraps the DoH host IPs via default-nameserver (plaintext), then queries
  // DoH directly (not through the not-yet-up tunnel), exactly as the fallback did.
  const nodeResolverTags = dohUrls

  const rules: DnsRule[] = [
    ...ruRules,
    { id: 'private-geosite', matchType: 'geosite', value: 'private', resolverTag: [...PRIVATE_DIRECT_RESOLVERS] },
    ...opts.nodeDomainSuffixes.map((s, i) => ({
      id: `node-${i}`,
      matchType: 'domain_suffix' as const,
      value: s,
      resolverTag: nodeResolverTags,
    })),
  ]

  // Fallback pool (v0.2.34): IP-literal DoT — a DIFFERENT transport (TCP/853)
  // from the primary DoH pool (TCP/443), so a targeted DoH block/outage doesn't
  // kill DNS entirely. Previously there was NO fallback: the DoH pool dying
  // meant total DNS failure on Android. IP-literal → no poisonable bootstrap.
  const fallbackPool: DnsResolver[] = [
    { url: 'tls://1.1.1.1', type: 'dot' },
    { url: 'tls://8.8.8.8', type: 'dot' },
  ]

  const profile: DnsProfile = {
    mode: 'fake-ip',
    nameservers: dohPool,
    fallbackNameservers: fallbackPool,
    bootstrapNameservers: bootstrap,
    defaultNameservers: bootstrap,
    proxyServerNameservers: dohPool,
    preferH3: false,
    fakeIp: {
      enabled: true,
      range: '198.18.0.1/16',
      filter: [
        ...ANDROID_FAKE_IP_FILTER_BASE,
        ...(ruDirectDns ? ANDROID_FAKE_IP_FILTER_RU : []),
        ...opts.nodeDomainSuffixes.map((s) => `+.${s}`),
        ...(opts.extraFakeIpFilter ?? []),
      ],
    },
    // respect-rules on (useSystemDns:false); fallback-filter gates when the DoT
    // fallback result replaces the primary: a foreign domain resolving to an RU
    // IP via DoH smells like poisoning → prefer the fallback answer. RU domains
    // themselves resolve via nameserver-policy (Yandex) which bypasses fallback.
    leakPrevention: {
      enabled: true,
      useSystemDns: false,
      fallbackFilter: {
        geoipEnabled: true,
        geoipCode: 'RU',
        ipCidrs: ['240.0.0.0/4', '0.0.0.0/32'],
      },
    },
    ipv6: { enabled: false },
    // The sniffer section is emitted separately by the generator; keep this off so
    // the compiler doesn't add a `use-hosts` key the inline builder never had.
    sniffing: { enabled: false, overrideDestination: false, protocols: [] },
    strategy: 'prefer_ipv4',
    rules,
  }

  return profile
}
