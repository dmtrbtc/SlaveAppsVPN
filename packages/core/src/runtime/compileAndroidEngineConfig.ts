import {
  buildClashYaml,
  type GeneratorSettings,
  type ProxyEntry,
} from '@slave-vpn/config'
import { applyAndroidDnsPolicy } from '@slave-vpn/dns'
import type { VPNMode } from '@slave-vpn/shared'
import { DOH_PROVIDERS, resolveDohUrl, type DohProviderSetting } from '../dns/dohProviders.js'
import { resolveDnsProfile } from '../dns/resolveDnsProfile.js'
import type { DnsPresetName, DnsProfileConfig, DnsStrategyName } from '../dns/types.js'
import { resolveRoutingPolicyForMode } from '../routing/composeRoutingPolicy.js'
import type { CustomRoutingRule } from '../settings/types.js'
import { buildEngineConfig } from './buildEngineConfig.js'
import type { CompiledEngineConfig, CoreConfigProvider } from './EngineConfigProvider.js'

const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/

/** Persisted Android rule-list shape consumed by the shared config compiler. */
export interface AndroidRuleListInput {
  id: string
  url: string
  behavior: 'domain' | 'ipcidr'
  enabled: boolean
  intervalHours: number
}

/**
 * Platform data required to compile the Android mihomo config. Fetching and
 * persistence stay behind the Android adapters; all routing, DNS and generator
 * orchestration lives here in core.
 */
export interface CompileAndroidEngineConfigInput {
  proxies: readonly ProxyEntry[]
  aggregationWarnings?: readonly string[]
  vpnMode: VPNMode
  selectedProxy?: string
  embeddedFinalMask?: boolean
  utlsFingerprint?: string
  nodeFingerprints?: Record<string, string>
  realityCompatibilityNode?: string | null
  dohProvider: DohProviderSetting
  dnsPreset?: DnsPresetName
  dnsStrategy?: DnsStrategyName
  customDnsProfile?: DnsProfileConfig | null
  enabledScenarios: readonly string[]
  customRules: readonly CustomRoutingRule[]
  ruleLists: readonly AndroidRuleListInput[]
  apiSecret: string
  /** Cache-only platform reader. Called only when a routing policy needs it. */
  loadAvailableGeoSites?: () => Promise<readonly string[]>
}

export interface CompiledAndroidEngineConfig extends CompiledEngineConfig {
  /** Clash YAML for mihomo. Native side appends `tun.file-descriptor`. */
  config: string
  proxyCount: number
  warnings: string[]
}

export type AndroidEngineConfigState = Omit<
  CompileAndroidEngineConfigInput,
  'proxies' | 'aggregationWarnings' | 'apiSecret' | 'loadAvailableGeoSites'
>

/** Android-only data access kept outside Core's routing/DNS compiler. */
export interface AndroidEngineConfigSource {
  loadProxies(): Promise<{
    proxies: readonly ProxyEntry[]
    warnings?: readonly string[]
  }>
  loadState(): Promise<AndroidEngineConfigState>
  createApiSecret(): string
  /** Cache-only reader; the connect path must not download geosite.dat. */
  loadAvailableGeoSites?: () => Promise<readonly string[]>
}

/**
 * Build the CoreFacade config provider from typed Android platform sources.
 * Data access remains platform-owned; compilation order and domain assembly
 * live in Core, so Android no longer needs its own compile-config wrapper.
 */
export function createAndroidEngineConfigProvider(
  source: AndroidEngineConfigSource,
): CoreConfigProvider<CompiledAndroidEngineConfig> {
  return {
    compile: async () => {
      const state = await source.loadState()
      const aggregation = await source.loadProxies()
      return compileAndroidEngineConfig({
        ...state,
        proxies: aggregation.proxies,
        aggregationWarnings: aggregation.warnings ?? [],
        apiSecret: source.createApiSecret(),
        ...(source.loadAvailableGeoSites
          ? { loadAvailableGeoSites: source.loadAvailableGeoSites }
          : {}),
      })
    },
  }
}

/** Compile a ready-to-use Android mihomo YAML from platform-provided data. */
export async function compileAndroidEngineConfig(
  input: CompileAndroidEngineConfigInput,
): Promise<CompiledAndroidEngineConfig> {
  const proxies = [...input.proxies]
  const subscriptionYaml = buildClashYaml(proxies)

  // Node domains must resolve directly from the node DNS pool to avoid routing
  // the proxy's own connection back through itself. Preserve the legacy Android
  // treatment of IPv4 literals, which do not need a domain rule.
  const nodeDomainSuffixes = [...new Set(
    proxies.map((proxy) => proxy.server).filter((server) => !!server && !IPV4_RE.test(server)),
  )]

  const composed = resolveRoutingPolicyForMode(input.vpnMode, input.enabledScenarios, {
    customRules: input.customRules,
  })
  const availableGeoSites = composed.policy && input.loadAvailableGeoSites
    ? await input.loadAvailableGeoSites()
    : []
  const dohUrl = resolveDohUrl(input.dohProvider)
  const enabledLists = input.ruleLists.filter((list) => list.enabled)
  const sharedDnsProfile = resolveDnsProfile(
    input.dnsPreset ?? 'secure',
    input.customDnsProfile ?? null,
    input.dnsStrategy ?? 'prefer_ipv4',
    dohUrl,
  )
  const hasCustomResolvers = (input.customDnsProfile?.customResolvers?.length ?? 0) > 0

  const nodeDohAlternate = !hasCustomResolvers && input.dnsPreset !== 'custom' && input.dohProvider?.id !== 'custom'
    ? DOH_PROVIDERS.find(provider => provider.doh === dohUrl)?.alternateDoh
    : undefined

  const generatorSettings: GeneratorSettings = {
    // SlaveVpnService injects the Android TUN fd block natively.
    tunEnabled: false,
    tunStack: 'gvisor',
    fakeIpEnabled: true,
    dnsOverHttps: dohUrl,
    fallbackDns: ['8.8.8.8', '1.1.1.1'],
    mixedPort: 7890,
    // Battery: a 15s TCP keep-alive on every proxied socket keeps the cellular
    // modem from ever idling — 30s halves the wakeups at a minor reconnect-latency
    // cost (network hand-offs still trigger an instant full reconnect natively).
    keepAliveIntervalSeconds: 30,
    mobileAutoRecovery: true,
    // Battery: 'info' logs every connection open/close across the JNI boundary;
    // 'warning' keeps the diagnostics ring buffer for real problems only.
    logLevel: 'warning',
  }

  // Damaged pqv values are stripped by the shared generator so one bad link
  // can't kill the whole config; surface the affected nodes as warnings.
  const mldsa65Warnings: string[] = []

  const generated = buildEngineConfig({
    subscriptionYaml,
    embeddedFinalMask: input.embeddedFinalMask === true,
    vpnMode: input.vpnMode,
    ...(input.selectedProxy ? { selectedProxy: input.selectedProxy } : {}),
    settings: generatorSettings,
    utlsFingerprint: input.utlsFingerprint ?? 'randomized',
    ...(input.nodeFingerprints ? { nodeFingerprints: input.nodeFingerprints } : {}),
    realityCompatibilityNode: input.realityCompatibilityNode ?? null,
    onMldsa65Sanitized: (nodes) => {
      for (const node of nodes) {
        mldsa65Warnings.push(
          `узел ${node.name}: ключ проверки ML-DSA (pqv) повреждён (${node.length} символов вместо 2603) — ` +
            'верификация отключена, классическая REALITY-аутентификация сохранена; запросите новую ссылку',
        )
      }
    },
    apiPort: 9090,
    apiSecret: input.apiSecret,
    dnsProfile: applyAndroidDnsPolicy(sharedDnsProfile, {
      ...(nodeDohAlternate ? { nodeDohAlternate } : {}),
      nodeDomainSuffixes,
      ruDirectDns:
        input.vpnMode === 'bypass' ||
        input.vpnMode === 'blocked' ||
        input.vpnMode === 'custom',
      // Direct destinations need real addresses rather than fake-ip values.
      extraFakeIpFilter: input.customRules
        .filter((rule) => rule.action === 'direct')
        .map((rule) => (rule.matchType === 'suffix' ? `+.${rule.domain}` : rule.domain)),
      // Preserve the stable TCP/443 behavior for built-in profiles. An explicit
      // advanced resolver with preferH3 remains an opt-in and is not rewritten.
      disablePreferH3: !hasCustomResolvers,
    }),
    ...(composed.policy ? { routingPolicy: composed.policy } : {}),
    ...(composed.policy && availableGeoSites.length > 0 ? { availableGeoSites } : {}),
    routingExtras: {
      nodeDomainSuffixes,
      geoAutoUpdate: true,
      enableSniffer: true,
      bypassProviders: enabledLists.map((list) => ({
        name: list.id,
        behavior: list.behavior,
        url: list.url,
        path: `./rules/${list.id}.list`,
        intervalSeconds: Math.max(3600, Math.round(list.intervalHours * 3600)),
      })),
    },
  })

  // Surface geosite rules the generator drops because the installed database
  // does not contain their categories.
  const geositeWarnings: string[] = []
  if (composed.policy && availableGeoSites.length > 0) {
    const available = new Set(availableGeoSites.map((category) => category.toLowerCase()))
    const missing = [...new Set(
      composed.policy.rules
        .filter((rule) => rule.target.type === 'geosite' && !available.has(rule.target.value.toLowerCase()))
        .map((rule) => rule.target.value),
    )]
    if (missing.length > 0) {
      geositeWarnings.push(`маршрутизация: пропущены geosite-правила без данных: ${missing.join(', ')}`)
    }
  }

  return {
    config: generated.config,
    proxyCount: proxies.length,
    warnings: [
      ...(input.aggregationWarnings ?? []),
      ...generated.warnings,
      ...mldsa65Warnings,
      ...composed.warnings,
      ...geositeWarnings,
      ...(composed.valid ? [] : composed.errors.map((error) => `routing: ${error}`)),
    ],
  }
}
