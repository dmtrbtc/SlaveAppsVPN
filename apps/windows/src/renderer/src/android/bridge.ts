import type { VPNMode, VPNStatus, TrafficStats, Server } from '@slave-vpn/shared'
import type { VpnSetProxyPayload, RuntimeEvent, ServerLatencyPayload } from '@shared/ipc/types'
import { INITIAL_VPN_STATUS, EMPTY_TRAFFIC_STATS } from '@slave-vpn/shared'
import {
  listSubscriptions,
  addSubscription,
  removeSubscription,
  reorderSubscriptions,
  getSubscriptionInput,
  updateSubscriptionMeta,
  type AndroidSubscriptionEntry,
  type AndroidSubscriptionType,
} from './subscription-store'
import { buildAggregatedYaml, buildAggregatedProxies } from './adapters/subscriptions'
import { probeMihomoNodeLatency } from './node-latency'
import { resolveNodeLatency } from '../lib/node-latency'
import { ANDROID_AUTO_GROUP, resolveAvailableAndroidSelection } from './selected-proxy'
import { listAndroidServers, invalidateServerCache } from './servers'
import { detectClipboardLink } from './clipboard-detect'
import { buildDnsProfileConfig, createAndroidEngineConfigProvider, createCore, getDnsPresets, getDnsStrategies, DOH_PROVIDERS, GEO_SOURCES, captureSnapshot, applySnapshot, CabinetClient, CabinetError, classifyProxyFailure } from '@slave-vpn/core'
import type {
  ActiveConnectionsSnapshot,
  AppSettings,
  CabinetSubscription,
  CabinetUser,
  EngineAdapter,
  ProxyEntry,
  ProxyFailureCode,
  UtlsFingerprintName,
} from '@slave-vpn/core'
import {
  loadProfiles, listProfiles, subscribeProfiles, getProfile,
  createProfile, removeProfile, markProfileApplied,
} from './profiles-store'
import { listScenarioMetadata } from '@slave-vpn/routing'
import { initAndroidSettings, androidSettings, patchAndroidSettings } from './settings-store'
import {
  listAndroidRuleProviders,
  getAndroidRuleLists,
  addAndroidRuleProvider,
  removeAndroidRuleProvider,
  updateAndroidRuleProvider,
} from './rule-providers'
import { createAndroidDataAdapters, type AndroidDataAdapters } from './adapters'
import { getCachedGeoSiteCategories, prefetchAndroidGeoSiteCategories } from './geosite-categories'
import { getSlaveVpnPlugin } from './slave-vpn-plugin'
import { isAppVisible } from './app-visibility'

// Build the RoutingScenarioInfo[] the renderer expects from core scenario
// metadata + the currently enabled set (persisted in AppSettings.enabledScenarios).
function buildScenarioInfo(): unknown[] {
  const enabled = new Set(androidSettings().enabledScenarios)
  return listScenarioMetadata().map((m) => ({
    id: m.id,
    name: m.name,
    description: m.description,
    category: m.category,
    icon: m.icon,
    defaultEnabled: m.defaultEnabled,
    composable: m.composable,
    ruleCount: m.ruleCount,
    enabled: enabled.has(m.id),
    isBase: m.isBase,
  }))
}

// ─── Native plugin interface ──────────────────────────────────────────────────

interface NativeSlaveVpn {
  checkPermission(): Promise<{ granted: boolean }>
  requestPermission(): Promise<{ granted: boolean }>
  connect(options: { config: string; subscriptionId?: string; selectedProxy?: string; vpnMode?: VPNMode; splitMode?: string; splitApps?: string[]; killSwitch?: boolean }): Promise<void>
  reconnectCached(): Promise<{ restored: boolean }>
  listApps(): Promise<{ apps: { packageName: string; label: string; system: boolean; icon?: string }[] }>
  disconnect(): Promise<void>
  getStatus(): Promise<{ status: { state?: string; mode?: string; protocol?: string; lastError?: string | null; activeProxy?: string | null; embeddedFinalMask?: boolean; networkRecovery?: VPNStatus['networkRecovery'] | null } }>
  getTraffic(): Promise<{ traffic: TrafficStats }>
  getConnections(): Promise<{ snapshot: string }>
  closeConnection(options: { id: string }): Promise<void>
  getRuleProviders(): Promise<{ providers: string }>
  updateRuleProviders(): Promise<{ providers: string }>
  probeOffline(options: { config: string }): Promise<void>
  testDelay(options: { name: string; url?: string; timeout?: number }): Promise<{ delay: number }>
  setMode(options: { mode: VPNMode }): Promise<void>
  selectProxy(options: { name: string }): Promise<void>
  appendLog(options: { line: string }): Promise<void>
  getLogs(options?: { tail?: number }): Promise<{ lines: string[] }>
  setEngine(options: { engine: 'mihomo' | 'singbox' }): Promise<void>
  setKillSwitch(options: { enabled: boolean }): Promise<void>
  setConnectOnBoot(options: { enabled: boolean }): Promise<void>
  requestIgnoreBatteryOptimizations(): Promise<void>
  openAlwaysOnVpnSettings(): Promise<void>
  addListener(
    eventName: 'offlineServerLatency',
    listener: (result: ServerLatencyPayload) => void,
  ): Promise<{ remove: () => Promise<void> }>
  addListener(
    eventName: 'probeNetworkChanged',
    listener: () => void,
  ): Promise<{ remove: () => Promise<void> }>
  addListener(
    eventName: 'statusChanged',
    listener: () => void,
  ): Promise<{ remove: () => Promise<void> }>
  addListener(
    eventName: 'trafficUpdate',
    listener: (stats: TrafficStats) => void,
  ): Promise<{ remove: () => Promise<void> }>
  removeAllListeners(): Promise<void>
}

const SlaveVpn = getSlaveVpnPlugin<NativeSlaveVpn>()

// ─── IPC envelope helpers ─────────────────────────────────────────────────────

type IpcOk<T> = { ok: true; data: T }
type IpcErr = { ok: false; error: { code: string; message: string } }
type IpcResult<T> = IpcOk<T> | IpcErr

// Mirror of @shared/ipc/types ConfigSourceMeta (the renderer unwrap() expects
// this exact shape; declared locally to keep the bridge dependency-light).
type ConfigSourceMetaShape = {
  type: AndroidSubscriptionType
  displayName: string
  urlDomain?: string
  proxyProtocol?: string
  addedAt: number
}

function ok<T>(data: T): IpcOk<T> { return { ok: true, data } }
function err(code: string, message: string): IpcErr { return { ok: false, error: { code, message } } }

// Push a diagnostic line into the native in-app Logs ring buffer
// (Диагностика→Логи), so the renderer half of the chain is observable on device.
function nativeLog(msg: string): void {
  void SlaveVpn.appendLog({ line: msg }).catch(() => undefined)
}

// Map an aggregated Server → the IPC ProxyEntry shape the renderer's proxy list
// expects (name/type/countryCode/latencyMs are what the UI renders).
function toProxyEntry(s: Server): {
  name: string; type: string; server: string; latencyMs: number | null
  countryCode?: string; transport?: string; security?: string
} {
  return {
    name: s.name,
    type: s.proxyType ?? 'vless',
    server: '',
    latencyMs: s.latencyMs ?? null,
    ...(s.countryCode ? { countryCode: s.countryCode } : {}),
    ...(s.transport ? { transport: s.transport } : {}),
    ...(s.securityType ? { security: s.securityType } : {}),
  }
}

async function wrap<T>(fn: () => Promise<T>): Promise<IpcResult<T>> {
  try {
    return ok(await fn())
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e)
    return err('ANDROID_BRIDGE_ERROR', message)
  }
}

function notImplemented(name: string): () => Promise<IpcErr> {
  return async () => err('NOT_IMPLEMENTED', `${name} not implemented on Android`)
}

// Re-apply a config-affecting setting (mode, fingerprint, …) to the RUNNING
// tunnel: mihomo can't hot-swap its config via the native plugin, so we recompile
// and reconnect. No-op when disconnected (the change lands on the next connect).
async function reconnectIfConnected(connect: () => Promise<void>): Promise<void> {
  const st = await readNativeStatus().catch(() => null)
  if (st && st.state === 'connected') {
    await SlaveVpn.disconnect().catch(() => undefined)
    await new Promise(r => setTimeout(r, 400))
    await connect()
  }
}

// ─── Personal cabinet ─────────────────────────────────────────────────────────
// Same platform-agnostic CabinetClient as Windows, over the Android adapters
// (CapacitorHttp = no CORS/UA loss; Capacitor Preferences for token storage).
let _cabinetClient: CabinetClient | null = null
function cabinetClient(): CabinetClient {
  if (!_cabinetClient) {
    const a = createAndroidDataAdapters()
    _cabinetClient = new CabinetClient(a.network, a.storage)
  }
  return _cabinetClient
}

/** wrap() variant that preserves CabinetError codes (INVALID_CREDENTIALS, …). */
async function wrapCabinet<T>(fn: () => Promise<T>): Promise<IpcResult<T>> {
  try {
    return ok(await fn())
  } catch (e: unknown) {
    if (e instanceof CabinetError) return err(e.code, e.message)
    return err('CABINET_ERROR', e instanceof Error ? e.message : String(e))
  }
}

function cabUserInfo(u: CabinetUser) {
  return {
    id: u.id, telegramId: u.telegramId, username: u.username,
    firstName: u.firstName, lastName: u.lastName, email: u.email,
    emailVerified: u.emailVerified, balanceKopeks: u.balanceKopeks,
    balanceRubles: u.balanceRubles, referralCode: u.referralCode,
    language: u.language, createdAt: u.createdAt, authType: u.authType,
  }
}

// SECURITY: drops subscriptionUrl — never expose the raw URL to the UI.
function cabSubInfo(s: CabinetSubscription) {
  return {
    id: s.id, status: s.status, isTrial: s.isTrial, startDate: s.startDate,
    endDate: s.endDate, daysLeft: s.daysLeft, hoursLeft: s.hoursLeft,
    minutesLeft: s.minutesLeft, timeLeftDisplay: s.timeLeftDisplay,
    trafficLimitGb: s.trafficLimitGb, trafficUsedGb: s.trafficUsedGb,
    trafficUsedPercent: s.trafficUsedPercent, deviceLimit: s.deviceLimit,
    autopayEnabled: s.autopayEnabled, isActive: s.isActive,
    isExpired: s.isExpired, isLimited: s.isLimited, tariffName: s.tariffName,
  }
}

// Parse one raw native/mihomo log line into a {level,time,msg} entry. The ring
// buffer holds lines like `2026-…T…Z INFO [service] …` or mihomo's
// `… level=warning msg="…"`, so derive the level (otherwise the level filter and
// colours in DiagnosticsPage never see anything but "info") and the timestamp.
function parseNativeLogLine(line: string): { level: string; time: number; msg: string } {
  let level = 'info'
  // Prefer mihomo's EXPLICIT level token. The native forwarder prefixes each core
  // line with `[<level>]` (and mihomo also emits `level=<x>`). Scanning the whole
  // message for the word "error" mis-tagged routine `[warning] [TCP] dial … error:
  // … i/o timeout` (a node unreachable) as ERROR. The first `[level]` bracket is
  // the real level; our own lines use non-level tags ([service]/[connect]) so they
  // fall through to the keyword heuristic below.
  const marker = /\[(fatal|panic|error|warning|warn|info|debug)\]|level=(fatal|panic|error|warning|info|debug)/i.exec(line)
  if (marker) {
    const m = (marker[1] || marker[2] || '').toLowerCase()
    level = m === 'panic' ? 'fatal' : m === 'warning' ? 'warn' : m
  } else {
    const lower = line.toLowerCase()
    if (/\b(fatal|panic)\b/.test(lower)) level = 'fatal'
    else if (/\berror\b|ошибка/.test(lower)) level = 'error'
    else if (/\bwarn(ing)?\b/.test(lower)) level = 'warn'
    else if (/\bdebug\b/.test(lower)) level = 'debug'
  }
  // Leading ISO-8601 timestamp, if present.
  const iso = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/.exec(line)
  const time = iso ? Date.parse(iso[1]!) || Date.now() : Date.now()
  return { level, time, msg: line }
}

// ─── Subscription entry mapping ───────────────────────────────────────────────

function toIpcEntry(e: AndroidSubscriptionEntry): AndroidSubscriptionEntry {
  // Structurally compatible with Windows SubscriptionEntry — same field set.
  return e
}

// ─── Currently-selected proxy & mode (persisted in memory) ───────────────────

let currentMode: VPNMode = 'blocked'
let currentSelectedProxy: string | undefined
let currentUtlsFingerprint: string = 'randomized'
// Assigned synchronously during installAndroidBridge(). Config compilation and
// settings IPC await it so auto-connect cannot race the durable settings load
// and silently compile with the in-memory defaults.
let settingsReady: Promise<void> = Promise.resolve()
const SELECTED_PROXY_LS_KEY = 'slave.settings.selectedProxy.v1'
// Timestamp of the most recent transition into "connected", so getStatus can
// report stable uptime instead of resetting connectedAt on every poll.
let connectedSince: number | null = null

// ─── Native lifecycle guard (anti-regression) ───────────────────────────────
// Polling must avoid loading gojni before the foreground VPN service starts.
// The user-triggered server check is an explicit exception. It uses a separate
// probe without applying a tunnel config. getStatus/getRuleProviders/updateRuleProviders/
// testDelay are already guarded natively (isRunning) and DON'T load the core;
// getTraffic + getConnections are NOT — so we gate them here in the renderer.
//
// `currentVpnState` is fed by readNativeStatus() (getStatus is core-safe). Only
// when it reads 'connected' do we let traffic/connections calls through.
let currentVpnState: string = 'disconnected'
function coreReady(): boolean {
  return currentVpnState === 'connected'
}

// Reads the native partial status and normalizes it into a full VPNStatus.
// Native returns only { state, mode, protocol, lastError }; the renderer needs
// every VPNStatus field present and a stable connectedAt.
async function readNativeStatus(): Promise<VPNStatus> {
  try {
    const { status } = await SlaveVpn.getStatus()
    const state = (status?.state ?? 'disconnected') as VPNStatus['state']
    currentVpnState = state
    if (state === 'connected') {
      if (connectedSince === null) connectedSince = Date.now()
    } else {
      connectedSince = null
    }
    return {
      ...INITIAL_VPN_STATUS,
      state,
      mode: currentMode,
      protocol: null,
      connectedAt: connectedSince,
      lastError: status?.lastError ?? null,
      ...(status?.networkRecovery ? { networkRecovery: status.networkRecovery } : {}),
      // Real exit node read from the mihomo SLAVE-SELECT group (null when idle).
      ...(status?.activeProxy ? { activeProxy: status.activeProxy } : {}),
    }
  } catch {
    currentVpnState = 'disconnected'
    return INITIAL_VPN_STATUS
  }
}

const UTLS_LS_KEY = 'slave.settings.utlsFingerprint.v1'

function loadUtlsFromLocalStorage(): void {
  try {
    const v = window.localStorage.getItem(UTLS_LS_KEY)
    if (v) currentUtlsFingerprint = v
  } catch { /* swallow */ }
}

function saveUtlsToLocalStorage(value: string): void {
  try { window.localStorage.setItem(UTLS_LS_KEY, value) } catch { /* swallow */ }
}

// Map mihomo's clash-API connections snapshot JSON → ActiveConnectionsSnapshot.
function parseConnectionsSnapshot(raw: string): ActiveConnectionsSnapshot | null {
  try {
    const s = JSON.parse(raw) as {
      uploadTotal?: number; downloadTotal?: number
      connections?: Array<{
        id?: string; upload?: number; download?: number; start?: string
        rule?: string; rulePayload?: string; chains?: string[]
        metadata?: Record<string, string>
      }>
    }
    const conns = (s.connections ?? []).map((c) => {
      const m = c.metadata ?? {}
      return {
        id: c.id ?? '',
        host: m['host'] || m['destinationIP'] || '',
        network: m['network'] ?? 'tcp',
        type: m['type'] ?? '',
        destinationIP: m['destinationIP'] ?? '',
        destinationPort: m['destinationPort'] ?? '',
        sourceIP: m['sourceIP'] ?? '',
        sourcePort: m['sourcePort'] ?? '',
        chain: Array.isArray(c.chains) && c.chains.length > 0 ? c.chains[0]! : '',
        rule: c.rule ?? '',
        upload: c.upload ?? 0,
        download: c.download ?? 0,
        start: c.start ?? '',
      }
    })
    return {
      uploadTotal: s.uploadTotal ?? 0,
      downloadTotal: s.downloadTotal ?? 0,
      count: conns.length,
      connections: conns,
      fetchedAt: Date.now(),
    }
  } catch {
    return null
  }
}

async function listNativeProxies(): Promise<ProxyEntry[]> {
  // This list deliberately works while disconnected: it comes from the
  // aggregated subscriptions, not from the native core process.
  const servers = await listAndroidServers()
  return servers.map(toProxyEntry)
}

async function selectNativeProxy(name: string): Promise<void> {
  nativeLog(`[bridge] setProxy(${name}) reached the native bridge`)
  if (!name) throw new Error('setProxy: proxyName is empty')
  // Native no-ops gracefully while disconnected. The selection is also sent
  // on the next connect and retained by mihomo's store-selected setting.
  // Do not hide a running-core selector error: the UI must not claim that a
  // server is active when Mihomo rejected or failed to apply the selection.
  try {
    await SlaveVpn.selectProxy({ name })
  } catch (error) {
    if (error instanceof Error && /proxy not (?:exist|exit)\b/i.test(error.message)) {
      throw new Error('Узел отсутствует в текущей конфигурации VPN. Переподключите VPN после обновления подписки.')
    }
    throw error
  }
  currentSelectedProxy = name
  try { window.localStorage.setItem(SELECTED_PROXY_LS_KEY, name) } catch { /* swallow */ }
}

async function loadAndroidProxiesForCompile(): ReturnType<typeof buildAggregatedProxies> {
  const aggregation = await buildAggregatedProxies()
  const resolved = resolveAvailableAndroidSelection(
    currentSelectedProxy,
    aggregation.proxies.map(proxy => proxy.name),
  )
  if (resolved.resetToAuto) {
    currentSelectedProxy = resolved.selectedProxy
    try { window.localStorage.setItem(SELECTED_PROXY_LS_KEY, ANDROID_AUTO_GROUP) } catch { /* best effort */ }
    nativeLog('[selector] сохранённый узел отсутствует в подписках; выбран SLAVE-AUTO')
    return {
      ...aggregation,
      warnings: [
        ...(aggregation.warnings ?? []),
        'сохранённый узел отсутствует; выбор сброшен на SLAVE-AUTO',
      ],
    }
  }
  return aggregation
}

async function readNativeConnections(): Promise<ActiveConnectionsSnapshot | null> {
  // HARD lifecycle guard: this native method loads gojni, so it must never be
  // called before the foreground VPN service has brought the core up.
  if (!coreReady()) return null
  try {
    const { snapshot } = await SlaveVpn.getConnections()
    return parseConnectionsSnapshot(snapshot)
  } catch {
    return null
  }
}

async function closeNativeConnection(id: string): Promise<void> {
  if (!id || !coreReady()) return
  try { await SlaveVpn.closeConnection({ id }) } catch { /* non-fatal */ }
}

// Rule-provider (bypass list) status — shared shape with the DiagnosticsPage
// «Обновить списки» panel. Mirrors clashbox ruleProviderInfo.
export interface AndroidRuleProviderEntry {
  name: string
  behavior: string
  count: number
  ok: boolean
  error?: string
}
export interface AndroidRuleProvidersResult {
  providers: AndroidRuleProviderEntry[]
  updatedAt: number
}

function parseRuleProviders(raw: string): AndroidRuleProviderEntry[] {
  try {
    const arr = JSON.parse(raw) as Array<Partial<AndroidRuleProviderEntry>>
    if (!Array.isArray(arr)) return []
    return arr.map((p) => ({
      name: String(p.name ?? ''),
      behavior: String(p.behavior ?? ''),
      count: typeof p.count === 'number' ? p.count : 0,
      ok: p.ok !== false,
      ...(p.error ? { error: String(p.error) } : {}),
    }))
  } catch {
    return []
  }
}

// ─── Runtime events (T2) — POLLING fallback ─────────────────────────────────
// mihomo Alpha exposes NO connection/state event bus (verified: no EventChan /
// observable in the core), so we cannot subscribe to real push events. Instead
// we POLL getStatus + getConnections every 2s and emit a RuntimeEvent on each
// observed *change* (state transition, error, active-node switch, connection
// open/close). This is explicitly a fallback — the first emitted event says so —
// NOT a faithful event subscription.
type RuntimeEventInput = Pick<RuntimeEvent, 'kind' | 'severity' | 'message'> & { metadata?: Record<string, unknown> }
const runtimeEventSubs = new Set<(e: RuntimeEvent) => void>()
let runtimeEventSeq = 0

function emitRuntimeEvent(input: RuntimeEventInput): void {
  const ev: RuntimeEvent = {
    id: `evt-${Date.now()}-${runtimeEventSeq++}`,
    kind: input.kind,
    severity: input.severity,
    timestamp: Date.now(),
    message: input.message,
    ...(input.metadata ? { metadata: input.metadata } : {}),
  }
  for (const cb of runtimeEventSubs) { try { cb(ev) } catch { /* ignore */ } }
}

function stateToKind(state: string): RuntimeEvent['kind'] {
  if (state === 'connected') return 'vpn.connected'
  if (state === 'disconnected') return 'vpn.disconnected'
  if (state === 'error') return 'vpn.error'
  return 'vpn.state_changed'
}

let runtimePollTimer: ReturnType<typeof setInterval> | null = null
let lastRuntimeState: string | null = null
let lastRuntimeError: string | null = null
let lastRuntimeActive: string | null = null
let lastConnIds = new Set<string>()
let lastNativeFailureCode: ProxyFailureCode | null = null
let lastNativeFailureAt = 0
let lastNativeFailureLine: string | null = null

const ANDROID_FAILURE_EVENT_KIND: Record<ProxyFailureCode, RuntimeEvent['kind']> = {
  encryption: 'proxy.encryption_error',
  reality: 'proxy.reality_error',
  flow: 'proxy.flow_error',
  tls: 'proxy.tls_error',
  dns: 'proxy.dns_error',
  connection_refused: 'proxy.connection_refused',
  network_unreachable: 'proxy.network_unreachable',
  connection_reset: 'proxy.connection_reset',
  timeout: 'proxy.timeout',
  authentication: 'proxy.authentication_error',
  selector: 'proxy.selector_error',
  tun: 'vpn.preflight_failed',
}

function startRuntimePolling(): void {
  if (runtimePollTimer) return
  emitRuntimeEvent({
    kind: 'vpn.state_changed',
    severity: 'debug',
    message: 'Поток runtime-событий: опрос ядра каждые 2с (mihomo Alpha без шины событий — fallback)',
  })
  const tick = async (): Promise<void> => {
    // Skip while the app is backgrounded/screen-off: the WebView keeps running
    // under the VPN foreground service, and this 2s poll (status + logs + a
    // full connections snapshot) would otherwise hammer the core around the
    // clock (battery drain).
    if (!isAppVisible()) return
    // Status diff → state / error / active-node events.
    try {
      const status = await readNativeStatus()
      if (status.state !== lastRuntimeState) {
        const prev = lastRuntimeState
        lastRuntimeState = status.state
        emitRuntimeEvent({
          kind: stateToKind(status.state),
          severity: status.state === 'error' ? 'error' : 'info',
          message: `Состояние: ${prev ?? '—'} → ${status.state}`,
        })
      }
      if (status.lastError && status.lastError !== lastRuntimeError) {
        lastRuntimeError = status.lastError
        emitRuntimeEvent({ kind: 'vpn.error', severity: 'error', message: status.lastError })
      }
      const active = status.activeProxy ?? null
      if (active && active !== lastRuntimeActive) {
        lastRuntimeActive = active
        emitRuntimeEvent({ kind: 'proxy.selected', severity: 'info', message: `Активный узел: ${active}` })
      }
    } catch { /* ignore */ }
    // Convert recent native engine failures into the same privacy-safe event
    // taxonomy used on Windows. Never forward the raw line: it may contain a
    // server address or subscription-derived identifiers.
    try {
      const { lines } = await SlaveVpn.getLogs({ tail: 24 })
      const match = [...lines].reverse()
        .map(line => ({ line, failure: classifyProxyFailure(line) }))
        .find((entry): entry is { line: string; failure: NonNullable<typeof entry.failure> } => entry.failure !== null)
      if (match && match.line !== lastNativeFailureLine) {
        const now = Date.now()
        lastNativeFailureLine = match.line
        if (match.failure.code !== lastNativeFailureCode || now - lastNativeFailureAt >= 10_000) {
          lastNativeFailureCode = match.failure.code
          lastNativeFailureAt = now
          emitRuntimeEvent({
            kind: ANDROID_FAILURE_EVENT_KIND[match.failure.code],
            severity: 'warning',
            message: match.failure.userMessage,
          })
        }
      }
    } catch { /* diagnostics must not affect the tunnel */ }
    // Connections diff → open / close events. GUARDED: getConnections touches the
    // native core (loads gojni), so skip entirely unless actually connected. The
    // status diff above uses getStatus, which is core-safe.
    if (!coreReady()) { lastConnIds = new Set(); return }
    try {
      const { snapshot } = await SlaveVpn.getConnections()
      const snap = parseConnectionsSnapshot(snapshot)
      if (snap) {
        const ids = new Set<string>()
        for (const conn of snap.connections as Array<{ id: string; host: string; destinationIP: string; chain: string; rule: string }>) {
          ids.add(conn.id)
          if (!lastConnIds.has(conn.id)) {
            const target = conn.host || conn.destinationIP || conn.id.slice(0, 8)
            emitRuntimeEvent({
              kind: 'connection.opened',
              severity: 'debug',
              message: `+ ${target} → ${conn.chain || 'DIRECT'}${conn.rule ? ` [${conn.rule}]` : ''}`,
            })
          }
        }
        for (const id of lastConnIds) {
          if (!ids.has(id)) {
            emitRuntimeEvent({ kind: 'connection.closed', severity: 'debug', message: `− соединение ${id.slice(0, 8)} закрыто` })
          }
        }
        lastConnIds = ids
      }
    } catch { /* ignore */ }
  }
  void tick()
  runtimePollTimer = setInterval(() => { void tick() }, 2000)
}

function stopRuntimePolling(): void {
  if (runtimePollTimer) { clearInterval(runtimePollTimer); runtimePollTimer = null }
  lastConnIds = new Set()
  lastRuntimeState = null
  lastRuntimeError = null
  lastRuntimeActive = null
  lastNativeFailureCode = null
  lastNativeFailureAt = 0
  lastNativeFailureLine = null
}

/**
 * Android implementation of the engine boundary consumed by CoreFacade.
 *
 * CoreFacade owns the connect order; this adapter owns Android permission,
 * cached-config recovery and the final native engine start.
 */
async function ensureVpnPermission(): Promise<void> {
  const permission = await SlaveVpn.checkPermission().catch(() => ({ granted: false }))
  if (permission.granted) return
  nativeLog('[connect] запрос разрешения VPN')
  const requested = await SlaveVpn.requestPermission().catch(() => ({ granted: false }))
  if (!requested.granted) throw new Error('Android VPN permission denied')
}

function createAndroidEngineAdapter(adapters: AndroidDataAdapters): EngineAdapter {
  return {
    start: async (config: string) => {
      await ensureVpnPermission()
      const settings = androidSettings()
      await SlaveVpn.connect({
        config,
        ...(currentSelectedProxy ? { selectedProxy: currentSelectedProxy } : {}),
        vpnMode: currentMode,
        splitMode: settings.splitTunnelMode ?? 'off',
        splitApps: settings.splitProcessList ?? [],
        killSwitch: settings.killSwitch ?? false,
      })
    },
    restoreCached: async () => {
      // With Android lockdown enabled a failed core intentionally blackholes the
      // network. Restore the native last-known-good config before the renderer
      // tries to fetch subscriptions for a new compilation.
      await ensureVpnPermission()
      const { restored } = await SlaveVpn.reconnectCached().catch(() => ({ restored: false }))
      if (restored) nativeLog('[connect] kill-switch recovery: cached native config requested')
      return restored
    },
    stop: () => SlaveVpn.disconnect(),
    getStatus: () => readNativeStatus(),
    getTraffic: async () => {
      // Preserve the rc8 anti-regression invariant: returning zeros is safe;
      // touching getTraffic before connected is not.
      if (!coreReady()) return EMPTY_TRAFFIC_STATS
      const { traffic } = await SlaveVpn.getTraffic()
      return traffic
    },
    getProxies: () => listNativeProxies(),
    setProxy: (name: string) => selectNativeProxy(name),
    getConnections: () => readNativeConnections(),
    closeConnection: (id: string) => closeNativeConnection(id),
    probeLatency: async (name: string, testUrl: string, timeoutMs: number) => {
      const { delay } = await SlaveVpn.testDelay({ name, url: testUrl, timeout: timeoutMs })
      return resolveNodeLatency(delay)
    },
    geositeCategories: () => getCachedGeoSiteCategories(adapters.storage),
    onEvent: (handler) => {
      runtimeEventSubs.add(handler)
      startRuntimePolling()
      return () => {
        runtimeEventSubs.delete(handler)
        if (runtimeEventSubs.size === 0) stopRuntimePolling()
      }
    },
  }
}

function createAndroidApiSecret(): string {
  const bytes = new Uint8Array(16)
  if (!globalThis.crypto?.getRandomValues) {
    throw new Error('Secure random generator is unavailable')
  }
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

// ─── Install ──────────────────────────────────────────────────────────────────

let installed = false

export function installAndroidBridge(): void {
  if (installed) return
  installed = true
  if (typeof window === 'undefined') return

  const dataAdapters = createAndroidDataAdapters()
  const configProvider = createAndroidEngineConfigProvider({
    loadProxies: loadAndroidProxiesForCompile,
    loadState: async () => {
      await settingsReady
      const settings = androidSettings()
      const capability = await SlaveVpn.getStatus().catch(() => null)
      return {
        vpnMode: currentMode,
        ...(currentSelectedProxy ? { selectedProxy: currentSelectedProxy } : {}),
        utlsFingerprint: currentUtlsFingerprint,
        ...(settings.nodeFingerprints ? { nodeFingerprints: settings.nodeFingerprints } : {}),
        realityCompatibilityNode: settings.realityCompatibilityNode ?? null,
        embeddedFinalMask: capability?.status.embeddedFinalMask === true,
        dohProvider: settings.dohProvider ?? { id: 'cloudflare' },
        dnsPreset: settings.dnsPreset,
        dnsStrategy: settings.dnsStrategy,
        customDnsProfile: settings.customDnsProfile,
        enabledScenarios: settings.enabledScenarios,
        customRules: settings.customRoutingRules ?? [],
        ruleLists: getAndroidRuleLists(),
      }
    },
    createApiSecret: createAndroidApiSecret,
    // Cache-only: connect must never fetch the ~4 MB geosite.dat.
    loadAvailableGeoSites: () => getCachedGeoSiteCategories(dataAdapters.storage),
  })
  const offlineLatencyListeners = new Set<(result: ServerLatencyPayload) => void>()
  const core = createCore(
    {
      ...dataAdapters,
      engine: createAndroidEngineAdapter(dataAdapters),
      logger: {
        debug: (message) => {
          if (message === 'vpn.connect.start') {
            nativeLog(`[connect] старт · режим=${currentMode}${currentSelectedProxy ? ` · узел=${currentSelectedProxy}` : ''}`)
          } else if (message === 'vpn.config.compiled') {
            nativeLog('[connect] конфиг готов · передаю ядру')
          } else {
            nativeLog(`[core] ${message}`)
          }
        },
        info: (message) => {
          if (message === 'vpn.connect.accepted') nativeLog('[connect] запрос на старт принят ядром')
          else nativeLog(`[core] ${message}`)
        },
        warn: (message, metadata) => {
          if (message === 'vpn.config.warning') {
            nativeLog(`[connect] ⚠ ${String(metadata?.['warning'] ?? 'config warning')}`)
          } else {
            nativeLog(`[core] WARN ${message}`)
          }
        },
        error: (message, metadata) => {
          if (message === 'vpn.connect.failed') {
            nativeLog(`[connect] ОШИБКА: ${String(metadata?.['error'] ?? 'unknown error')}`)
          } else {
            nativeLog(`[core] ERROR ${message}`)
          }
        },
      },
    },
    {
      configProvider,
      modeController: {
        setMode: async (mode: VPNMode) => {
          await settingsReady
          currentMode = mode
          await patchAndroidSettings({ vpnMode: mode })
          await SlaveVpn.setMode({ mode }).catch(() => undefined)
        },
      },
      probeProvider: {
        listTargets: async () => {
          const { proxies } = await buildAggregatedProxies()
          return proxies.map((proxy) => ({
            name: proxy.name,
            server: proxy.server,
            port: proxy.port,
          }))
        },
        // A real proxy URLTest, not an HTTPS request to the raw server port.
        // testDelay is native-lifecycle-safe, but only produces a meaningful
        // result while the foreground VPN core is connected.
        probe: (target) => probeMihomoNodeLatency(
          target.name,
          coreReady(),
          (options) => SlaveVpn.testDelay(options),
        ),
        // Avoid distorting mobile measurements by starting too many TLS proxy
        // handshakes at once. Mihomo still tests a typical subscription quickly.
        concurrency: 4,
      },
    },
  )

  const bridge = {
    vpn: {
      connect: () => wrap(() => core.vpn.connect()),
      disconnect: () => wrap(() => core.vpn.disconnect()),
      getStatus: () => wrap(() => core.vpn.getStatus()),
      // Changing the mode must take effect on the RUNNING tunnel, not just on the
      // next manual reconnect — otherwise picking «Полный» while connected does
      // nothing (the old rule set keeps routing RU direct). Mihomo can't hot-swap
      // the rule list via the native plugin, so recompile + reconnect.
      setMode: (payload: { mode: VPNMode }) => wrap(() => core.vpn.setMode(payload.mode)),
      getConnectivity: notImplemented('vpn.getConnectivity'),
      // ROOT CAUSE of "any choice → traffic via EE": the IPC contract is
      // VpnSetProxyPayload = { proxyName }, but this handler read `payload.proxy`
      // (undefined) — so the chosen name NEVER reached the native selectProxy and
      // SLAVE-SELECT stayed on its SLAVE-AUTO default (url-test → EE). Read
      // `proxyName`. (Instrumentally confirmed: Selector.Set DOES change the
      // route; the bug was the name never arriving.)
      // Param typed against the shared IPC contract (VpnSetProxyPayload) so the
      // proxy-vs-proxyName mismatch that broke switching can't recur — it would
      // now fail typecheck.
      setProxy: (payload: VpnSetProxyPayload) => wrap(() => core.vpn.setProxy(payload.proxyName)),
      getProxyList: () => wrap(() => core.vpn.getProxyList()),
      getConnections: () => wrap(() => core.vpn.getConnections()),
      closeConnection: (payload: { id?: string }) => wrap(async () => {
        // Real per-connection close — the rebuilt clashbox.aar exports
        // Clashbox.closeConnection(id) (DELETE /connections/{id}). No-op if not
        // connected or the id is gone (the row is removed optimistically anyway).
        const id = payload?.id
        if (id) await core.vpn.closeConnection(id)
        return undefined
      }),
      getBalancerState: notImplemented('vpn.getBalancerState'),
      setBalancerEnabled: notImplemented('vpn.setBalancerEnabled'),
      setBalancerMode: notImplemented('vpn.setBalancerMode'),
      // Shared core owns target enumeration, bounded concurrency, failure
      // isolation and live result events. Android supplies only one edge probe.
      probeAll: () => wrap(() => core.vpn.probeAll()),
      // Kill switch (OS-enforced): open the system VPN settings so the user can
      // turn on "Always-on VPN" + "Block connections without VPN" for us — the
      // strongest guarantee, enforced by Android even when our process is dead.
      openAlwaysOnVpnSettings: () => wrap(() => SlaveVpn.openAlwaysOnVpnSettings()),
      // Auto-connect after device restart — persists the flag natively so the
      // BootReceiver can act at boot without the renderer running.
      requestIgnoreBatteryOptimizations: () => wrap(() => SlaveVpn.requestIgnoreBatteryOptimizations()),
      // mihomo url-test of a node through the running tunnel (delay ms). Powers the
      // synthesized connection-health probe (Android has no native health events).
      testDelay: (payload: { name: string; url?: string; timeout?: number }) =>
        wrap(() => SlaveVpn.testDelay(payload)),
      // T1 «Обновить списки»: force-refresh the RKN bypass rule-providers in the
      // running mihomo core and report per-provider count/errors. Rejects (native)
      // when the core isn't running — the lists live in the engine.
      getRuleProviders: () => wrap(async (): Promise<AndroidRuleProvidersResult> => {
        const { providers } = await SlaveVpn.getRuleProviders()
        return { providers: parseRuleProviders(providers), updatedAt: Date.now() }
      }),
      updateRuleProviders: () => wrap(async (): Promise<AndroidRuleProvidersResult> => {
        const { providers } = await SlaveVpn.updateRuleProviders()
        const parsed = parseRuleProviders(providers)
        emitRuntimeEvent({
          kind: 'rules.updated',
          severity: parsed.some(p => !p.ok) ? 'warning' : 'info',
          message: `Списки обхода обновлены: ${parsed.map(p => `${p.name}=${p.count}`).join(', ') || 'нет провайдеров'}`,
        })
        return { providers: parsed, updatedAt: Date.now() }
      }),
    },

    subscriptions: {
      list: () => wrap(async () => (await listSubscriptions()).map(toIpcEntry)),
      add: (payload: { type: AndroidSubscriptionType; input: string; name?: string }) =>
        wrap(async () => {
          const outcome = await addSubscription({
            type: payload.type,
            input: payload.input,
            ...(payload.name ? { name: payload.name } : {}),
          })
          if (outcome.created) invalidateServerCache()
          return { entry: toIpcEntry(outcome.entry), created: outcome.created }
        }),
      remove: (payload: { id: string }) => wrap(async () => {
        await removeSubscription(payload.id)
        invalidateServerCache()
      }),
      reorder: (payload: { ids: string[] }) => wrap(async () => {
        const entries = await reorderSubscriptions(payload.ids)
        invalidateServerCache()
        return entries.map(toIpcEntry)
      }),
      update: (payload: { id: string; name?: string; enabled?: boolean; autoUpdateMinutes?: AndroidSubscriptionEntry['autoUpdateMinutes'] }) => wrap(async () => {
        const patch: Partial<AndroidSubscriptionEntry> = {}
        if (typeof payload.name === 'string') patch.name = payload.name
        if (typeof payload.enabled === 'boolean') patch.enabled = payload.enabled
        if (typeof payload.autoUpdateMinutes === 'number') patch.autoUpdateMinutes = payload.autoUpdateMinutes
        const updated = await updateSubscriptionMeta(payload.id, patch)
        if (!updated) throw new Error('Subscription not found')
        return toIpcEntry(updated)
      }),
      refresh: (payload: { id: string }) => wrap(async () => {
        // Refresh = re-run the aggregator (cheap on one entry); easier than
        // adding a per-entry fetch path right now.
        invalidateServerCache()
        await buildAggregatedYaml().catch(() => undefined)
        const list = await listSubscriptions()
        const entry = list.find(e => e.id === payload.id)
        if (!entry) throw new Error('Subscription not found')
        return toIpcEntry(entry)
      }),
      refreshAll: () => wrap(async () => {
        invalidateServerCache()
        await buildAggregatedYaml().catch(() => undefined)
        return (await listSubscriptions()).map(toIpcEntry)
      }),
      detectClipboard: () => wrap(() => detectClipboardLink()),
    },

    diagnostics: {
      // System info from the WebView (no Node). Memory-free/system-uptime aren't
      // available on Android — the DiagnosticsPage hides those tiles on mobile.
      collect: () => wrap(async () => {
        const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
        const osMatch = /Android\s+([\d.]+)/i.exec(ua)
        const archMatch = /(arm64|aarch64|armv8|armv7|x86_64|x86)/i.exec(ua)
        const arch = (archMatch?.[1] ?? 'arm64').toLowerCase().replace(/aarch64|armv8/, 'arm64')
        const deviceMem = (navigator as unknown as { deviceMemory?: number }).deviceMemory
        let mihomoVersion: string | null = null
        try {
          mihomoVersion = ((await readNativeStatus()) as { engineVersion?: string | null }).engineVersion ?? null
        } catch {
          /* not connected yet */
        }
        return {
          platform: 'android',
          arch,
          osVersion: osMatch ? `Android ${osMatch[1]}` : 'Android',
          appVersion: __APP_VERSION__,
          mihomoVersion,
          totalMemoryMb: typeof deviceMem === 'number' ? Math.round(deviceMem * 1024) : 0,
          freeMemoryMb: 0,
          uptime: Math.floor((typeof performance !== 'undefined' ? performance.now() : 0) / 1000),
        } as never
      }),
      exportLogs: notImplemented('diagnostics.exportLogs'),
      getLogs: () => wrap(async () => {
        const { lines } = await SlaveVpn.getLogs({ tail: 500 })
        return lines.map(parseNativeLogLine)
      }),
      getStartup: async () => ok({ phases: [], totalMs: 0, appStartedAt: Date.now(), completedAt: Date.now() }),
      selfTest: notImplemented('diagnostics.selfTest'),
    },

    events: {
      onVpnStatus: (cb: (s: VPNStatus) => void) => {
        // Poll as a fallback for older native shells and transitions while hidden.
        let lastState: string | null = null
        let lastError: string | null = null
        let lastNetworkRecovery: VPNStatus['networkRecovery']
        let stopped = false
        let request = 0
        const tick = async (): Promise<void> => {
          if (stopped || !isAppVisible()) return
          const revision = ++request
          const status = await core.vpn.getStatus()
          if (stopped || revision !== request) return
          if (status.state !== lastState || status.lastError !== lastError || status.networkRecovery !== lastNetworkRecovery) {
            lastState = status.state
            lastError = status.lastError
            lastNetworkRecovery = status.networkRecovery
            cb(status)
          }
        }
        const listener = SlaveVpn.addListener('statusChanged', () => { void tick() })
        void listener.then(() => tick(), () => undefined)
        void tick()
        const timer = setInterval(() => { void tick() }, 2000)
        return () => {
          stopped = true
          clearInterval(timer)
          void listener.then(handle => handle.remove()).catch(() => undefined)
        }
      },
      onVpnTraffic: (cb: (s: TrafficStats) => void) => {
        // Native emits no trafficUpdate event → poll getTraffic each second
        // (mihomo updates the per-second speed internally). GUARDED: getTraffic
        // loads the native core, so while NOT connected we emit zeros and never
        // touch the core (this is what forced an early gojni load in rc6/rc7).
        let stopped = false
        const tick = async (): Promise<void> => {
          if (stopped || !isAppVisible()) return
          try { cb(await core.vpn.getTraffic()) } catch { /* ignore */ }
        }
        void tick()
        const timer = setInterval(() => { void tick() }, 1000)
        return () => { stopped = true; clearInterval(timer) }
      },
      onVpnError: () => () => undefined,
      onVpnHealth: () => () => undefined,
      // T2: real runtime-event stream via the polling fallback above. The first
      // subscriber starts the 2s poller; the last to unsubscribe stops it.
      onRuntimeEvent: (cb: (e: RuntimeEvent) => void) => core.events.onRuntimeEvent(cb),
      onSubscriptionUpdated: () => () => undefined,
      onAuthExpired: () => () => undefined,
      onUpdateAvailable: () => () => undefined,
      onUpdateDownloaded: () => () => undefined,
      onUpdateProgress: () => () => undefined,
      onNotification: () => () => undefined,
      onServerLatency: (callback: (result: ServerLatencyPayload) => void) => {
        const unsubscribe = core.events.onServerLatency(callback)
        offlineLatencyListeners.add(callback)
        return () => {
          unsubscribe()
          offlineLatencyListeners.delete(callback)
        }
      },
      onServerProbeNetworkChanged: (callback: () => void) => {
        const listener = SlaveVpn.addListener('probeNetworkChanged', callback)
        return () => { void listener.then(handle => handle.remove()).catch(() => undefined) }
      },
      onProxyChanged: (cb: (name: string) => void) => {
        // Drive the store's selectedProxy (active-server indication). Native
        // emits nothing, so we seed the persisted choice and then poll the real
        // active node (SLAVE-SELECT leaf) while running, emitting on change.
        let last: string | null = null
        let stopped = false
        const emit = (name: string | null | undefined): void => {
          if (name && name !== last) { last = name; cb(name) }
        }
        if (currentSelectedProxy) emit(currentSelectedProxy)
        const tick = async (): Promise<void> => {
          if (stopped || !isAppVisible()) return
          try {
            const { status } = await SlaveVpn.getStatus()
            emit(status?.activeProxy ?? null)
          } catch { /* ignore */ }
        }
        void tick()
        const timer = setInterval(() => { void tick() }, 3000)
        return () => { stopped = true; clearInterval(timer) }
      },
      onBalancerState: () => () => undefined,
      onSubscriptionsChanged: () => () => undefined,
      onProfilesChanged: (cb: (s: { profiles: unknown[]; activeProfileId: string | null }) => void) =>
        subscribeProfiles(cb as (s: ReturnType<typeof listProfiles>) => void),
      onGeoUpdaterState: () => () => undefined,
      onDeepLinkImport: () => () => undefined,
    },

    // ─── configSource — wired to the subscription store ──────────────────────
    // The OnboardingPage and SettingsPage save a single source via
    // configSource.set(). On Windows that writes a ConfigSourceMeta; on Android
    // there is no main process, so we MUST persist through the same durable
    // subscription store the Подписки tab uses — otherwise an onboarding-added
    // sub vanishes on relaunch AND hasAccess (= configSourceMeta !== null) stays
    // false, trapping the user in the onboarding loop every launch.
    configSource: {
      // hasAccess gate reads this: return a non-null meta whenever ≥1 sub exists
      // so the app skips onboarding after the first add.
      getMeta: () => wrap(async () => {
        const subs = await listSubscriptions()
        const first = subs[0]
        if (!first) return null
        const meta: ConfigSourceMetaShape = {
          type: first.type,
          displayName: first.name,
          addedAt: first.addedAt,
          ...(first.urlDomain ? { urlDomain: first.urlDomain } : {}),
          ...(first.proxyProtocol ? { proxyProtocol: first.proxyProtocol } : {}),
        }
        return meta
      }),
      // Persist via addSubscription so onboarding/settings adds survive relaunch
      // and feed the aggregator + server list exactly like the Подписки tab.
      set: (payload: { type: AndroidSubscriptionType; input: string }) => wrap(async () => {
        const { entry } = await addSubscription({ type: payload.type, input: payload.input.trim() })
        invalidateServerCache()
        const meta: ConfigSourceMetaShape = {
          type: entry.type,
          displayName: entry.name,
          addedAt: entry.addedAt,
          ...(entry.urlDomain ? { urlDomain: entry.urlDomain } : {}),
          ...(entry.proxyProtocol ? { proxyProtocol: entry.proxyProtocol } : {}),
        }
        return meta
      }),
      validate: (payload: { type: AndroidSubscriptionType; input: string }) => wrap(async () => {
        const { input } = payload
        if (!input || !input.trim()) {
          return { valid: false, error: 'Empty input' }
        }
        if (payload.type === 'subscription-url') {
          try {
            const { fetchSubscriptionPreview } = await import('./validate')
            return await fetchSubscriptionPreview(input.trim())
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err)
            return { valid: false, error: message }
          }
        }
        // Other types accepted as-is on Android (single-proxy parses via add())
        return { valid: true, displayName: payload.type }
      }),
      // SettingsPage "remove source" clears EVERY subscription on Android (the
      // single-source model maps to "all subs" here) so hasAccess flips back to
      // false and the UI returns to onboarding.
      clear: () => wrap(async () => {
        const subs = await listSubscriptions()
        for (const s of subs) await removeSubscription(s.id)
        invalidateServerCache()
      }),
    },

    settings: {
      // Full AppSettings now persists durably via core.SettingsStore; the live
      // cache (currentMode/currentUtlsFingerprint) is overlaid so an in-flight
      // change is reflected even before the async store write resolves.
      get: async () => {
        await settingsReady
        return ok({
          ...androidSettings(),
          vpnMode: currentMode,
          utlsFingerprint: currentUtlsFingerprint as UtlsFingerprintName,
        } as never)
      },
      set: (payload: Record<string, unknown>) => wrap(async () => {
        await settingsReady
        if (typeof payload['vpnMode'] === 'string') {
          const m = payload['vpnMode'] as VPNMode
          if (m === 'full' || m === 'bypass' || m === 'blocked' || m === 'split' || m === 'custom') {
            currentMode = m
          }
        }
        let fingerprintChanged = false
        if (typeof payload['utlsFingerprint'] === 'string') {
          const next = payload['utlsFingerprint'] as string
          fingerprintChanged = next !== currentUtlsFingerprint
          currentUtlsFingerprint = next
          saveUtlsToLocalStorage(currentUtlsFingerprint)
        }
        // Kill switch is read by the running native service at drop time, so a
        // live flip is honoured without a reconnect — push it through immediately.
        if (typeof payload['killSwitch'] === 'boolean') {
          await SlaveVpn.setKillSwitch({ enabled: payload['killSwitch'] }).catch(() => undefined)
        }
        // Boot flag lives in native prefs too (BootReceiver reads it without the
        // WebView) — mirror any change straight through.
        if (typeof payload['connectOnBoot'] === 'boolean') {
          await SlaveVpn.setConnectOnBoot({ enabled: payload['connectOnBoot'] }).catch(() => undefined)
        }
        // Persist the whole patch durably (dnsPreset/dnsStrategy/enabledScenarios/…).
        await patchAndroidSettings(payload as Partial<AppSettings>)
        // The fingerprint is baked into the compiled config — re-apply it to the
        // running tunnel so the change takes effect immediately (like setMode),
        // not only on the next manual reconnect.
        if (fingerprintChanged || payload['nodeFingerprints'] !== undefined) {
          await reconnectIfConnected(() => core.vpn.connect())
        }
      }),
    },
    provider: {
      getManifest: notImplemented('provider.getManifest'),
      getCapabilities: notImplemented('provider.getCapabilities'),
    },
    servers: {
      // Fetch + dedup nodes from every enabled subscription and map to the
      // Server[] shape the ServersPage expects. Returns [] (not an error) when
      // there are no subscriptions / no usable nodes so the UI shows its empty
      // state instead of an error overlay.
      list: () => wrap(async () => {
        try {
          return await listAndroidServers()
        } catch {
          return []
        }
      }),
      probe: () => wrap(async () => {
        const { status } = await SlaveVpn.getStatus()
        if (status.state === 'connected') {
          await core.vpn.probeAll()
          return
        }
        if (status.state === 'connecting' || status.state === 'reconnecting') {
          throw new Error('Дождитесь подключения VPN, чтобы проверить серверы')
        }
        const { config } = await configProvider.compile()
        const listener = await SlaveVpn.addListener('offlineServerLatency', result => {
          offlineLatencyListeners.forEach(callback => callback({ ...result, latencyMs: result.success ? result.latencyMs : null }))
        })
        try {
          await SlaveVpn.probeOffline({ config })
        } finally {
          await listener.remove().catch(() => undefined)
        }
      }),
    },
    safeMode: {
      getStatus: async () => ok({ inSafeMode: false } as never),
      reset: async () => ok(undefined),
    },
    update: {
      check: async () => ok({ available: false } as never),
      download: notImplemented('update.download'),
      install: notImplemented('update.install'),
      getStatus: async () => ok({ state: 'idle' } as never),
      setChannel: notImplemented('update.setChannel'),
    },
    // Android handles deep links via @capacitor/app (App.getLaunchUrl /
    // appUrlOpen) in useDeepLinkImport — this IPC path is unused on mobile.
    deeplink: {
      getPending: async () => ok({ url: null } as never),
    },
    runtime: {
      restart: notImplemented('runtime.restart'),
    },
    cache: {
      clear: async () => ok(undefined),
    },
    dns: {
      getProfile: () => wrap(async () => {
        await settingsReady
        const settings = androidSettings()
        return buildDnsProfileConfig(settings.dnsPreset, settings.customDnsProfile) as never
      }),
      setProfile: (payload: { profile: AppSettings['customDnsProfile'] }) => wrap(async () => {
        await settingsReady
        const profile = payload.profile
        if (!profile) throw new Error('DNS profile is required')
        await patchAndroidSettings({
          dnsPreset: profile.preset,
          customDnsProfile: profile,
        })
        return undefined as never
      }),
      // Preset + strategy catalogues now come from @slave-vpn/core (shared with
      // Windows) instead of empty stubs, so the DNS screen shows real options.
      getPresets: async () => ok(getDnsPresets() as never),
      getStrategies: async () => ok(getDnsStrategies() as never),
      // Unified DoH catalogue (shared with Windows) — drives the cross-platform
      // DnsProviderSelector. The chosen provider persists in settings.dohProvider.
      getDohProviders: async () => ok(DOH_PROVIDERS as never),
      leakTest: notImplemented('dns.leakTest'),
    },
    rules: {
      // Unified with Windows: the shared RoutingPage RuleProvidersSection drives
      // these via rulesApi. AppSettings.ruleProviders is now the durable source
      // consumed by both the UI and Android config compiler.
      list: () => wrap(async () => {
        await settingsReady
        return listAndroidRuleProviders() as never
      }),
      add: (payload: { name: string; url: string; type?: string }) =>
        wrap(async () => {
          await settingsReady
          return (await addAndroidRuleProvider(payload)) as never
        }),
      remove: (payload: { id: string }) => wrap(async () => {
        await settingsReady
        await removeAndroidRuleProvider(payload.id)
        return undefined as never
      }),
      update: (payload: { id: string; enabled?: boolean }) => wrap(async () => {
        await settingsReady
        const patch: { enabled?: boolean } = {}
        if (typeof payload.enabled === 'boolean') patch.enabled = payload.enabled
        return (await updateAndroidRuleProvider(payload.id, patch)) as never
      }),
      // Order is not meaningful for these proxy-action lists — accept + no-op.
      reorder: async () => ok(undefined),
      // mihomo can't hot-swap; reconnect so the new list set takes effect now.
      reload: () => wrap(async () => { await reconnectIfConnected(() => core.vpn.connect()); return undefined as never }),
    },
    split: {
      getProcesses: async () => ok([] as never[]),
      // Android split = per-app VPN. The package list + mode live in AppSettings
      // (splitProcessList / splitTunnelMode), applied natively at connect.
      getProcessList: () => wrap(async () => (androidSettings().splitProcessList ?? []) as never),
      setProcessList: (payload: { processList: string[] }) => wrap(async () => {
        await patchAndroidSettings({ splitProcessList: payload.processList ?? [] })
        return undefined as never
      }),
      listApps: () => wrap(async () => {
        const { apps } = await SlaveVpn.listApps()
        return apps as never
      }),
    },
    routing: {
      // Real scenario catalogue from @slave-vpn/core (shared with Windows). The
      // enabled set persists in AppSettings.enabledScenarios and drives the same
      // routingPolicy compiler used by Windows.
      listScenarios: async () => ok(buildScenarioInfo() as never),
      setEnabledScenarios: (payload: { scenarioIds?: string[] }) =>
        wrap(async () => {
          const valid = new Set<string>(listScenarioMetadata().map((m) => m.id))
          const filtered = (payload.scenarioIds ?? []).filter((id) => valid.has(id))
          await patchAndroidSettings({ enabledScenarios: filtered })
          return buildScenarioInfo() as never
        }),
    },
    profiles: {
      // Quick-switch profiles over the durable Android store + core snapshot
      // transforms. apply() persists the settings slice; it takes effect on the
      // next connect (no live hot-reload of the running tunnel on Android yet).
      list: () => wrap(async () => {
        await loadProfiles()
        return listProfiles() as never
      }),
      saveCurrent: (payload: { name: string; description?: string }) => wrap(async () => {
        await loadProfiles()
        const snapshot = captureSnapshot(androidSettings())
        return (await createProfile(payload, snapshot)) as never
      }),
      remove: (payload: { id: string }) => wrap(async () => {
        await loadProfiles()
        await removeProfile(payload.id)
        return undefined as never
      }),
      apply: (payload: { id: string; hotReload?: boolean }) => wrap(async () => {
        await loadProfiles()
        const profile = getProfile(payload.id)
        if (!profile) throw new Error('Профиль не найден')
        await patchAndroidSettings(applySnapshot(profile.snapshot))
        return ((await markProfileApplied(payload.id)) ?? profile) as never
      }),
    },
    geo: {
      getState: async () =>
        ok({ records: [], lastFullUpdateAt: null, inProgress: false, intervalHours: 24 } as never),
      updateAll: notImplemented('geo.updateAll'),
      updateOne: notImplemented('geo.updateOne'),
      // Geo source catalogue from @slave-vpn/core (shared with Windows).
      listSources: async () =>
        ok(
          GEO_SOURCES.map((s) => ({
            id: s.id,
            label: s.label,
            url: s.url,
            filename: s.filename,
            category: s.category,
          })) as never,
        ),
    },

    auth: {
      loginEmail: notImplemented('auth.loginEmail'),
      loginTelegram: notImplemented('auth.loginTelegram'),
      logout: async () => ok(undefined),
      getMe: notImplemented('auth.getMe'),
      refresh: notImplemented('auth.refresh'),
    },
    cabinet: {
      getAuthState: () => wrapCabinet(async () => ({ authenticated: await cabinetClient().isAuthenticated() })),
      requestDeepLink: () => wrapCabinet(() => cabinetClient().requestDeepLink()),
      pollDeepLink: (payload: { token: string }) => wrapCabinet(async () => {
        const r = await cabinetClient().pollDeepLink(payload.token)
        return r.status === 'confirmed' ? { status: 'confirmed' as const, user: cabUserInfo(r.user) } : r
      }),
      loginEmail: (payload: { email: string; password: string }) =>
        wrapCabinet(async () => cabUserInfo(await cabinetClient().loginEmail(payload.email, payload.password))),
      register: (payload: { email: string; password: string; firstName?: string }) =>
        wrapCabinet(() => cabinetClient().registerStandalone(payload.email, payload.password, payload.firstName)),
      verifyEmail: (payload: { token: string }) =>
        wrapCabinet(async () => cabUserInfo(await cabinetClient().verifyEmail(payload.token))),
      passwordForgot: (payload: { email: string }) =>
        wrapCabinet(() => cabinetClient().passwordForgot(payload.email)),
      passwordReset: (payload: { token: string; password: string }) =>
        wrapCabinet(() => cabinetClient().passwordReset(payload.token, payload.password)),
      getMe: () => wrapCabinet(async () => cabUserInfo(await cabinetClient().getMe())),
      getSubscription: () => wrapCabinet(async () => {
        const st = await cabinetClient().getSubscriptionStatus()
        return { hasSubscription: st.hasSubscription, subscription: st.subscription ? cabSubInfo(st.subscription) : null }
      }),
      // Auto-import: fetch the cabinet's subscription URL and persist it through
      // the same durable subscription store the Подписки tab uses. The URL stays
      // inside the bridge — only a boolean crosses to the UI.
      importSubscription: () => wrapCabinet(async () => {
        const url = await cabinetClient().getSubscriptionUrl()
        if (!url) return { imported: false }
        const outcome = await addSubscription({ type: 'subscription-url', input: url })
        if (outcome.created) invalidateServerCache()
        return { imported: outcome.created, alreadyImported: !outcome.created }
      }),
      getBalance: () => wrapCabinet(() => cabinetClient().getBalance()),
      getTransactions: () => wrapCabinet(() => cabinetClient().getTransactions()),
      getDevices: () => wrapCabinet(() => cabinetClient().getDevices()),
      removeDevice: (payload: { hwid: string }) => wrapCabinet(() => cabinetClient().removeDevice(payload.hwid)),
      getRenewalOptions: () => wrapCabinet(() => cabinetClient().getRenewalOptions()),
      renew: (payload: { periodDays: number }) => wrapCabinet(() => cabinetClient().renewSubscription(payload.periodDays)),
      setAutopay: (payload: { enabled: boolean; daysBefore?: number }) =>
        wrapCabinet(() => cabinetClient().setAutopay(payload.enabled, payload.daysBefore)),
      logout: () => wrapCabinet(() => cabinetClient().logout()),
    },
    controls: {
      minimize: async () => undefined,
      maximize: async () => undefined,
      close: async () => undefined,
    },
  } as const

  // Match Windows bridge shape at runtime (types differ deliberately —
  // Android subset; renderer hides unsupported screens via feature detection).
  ;(window as unknown as { slaveVPN: typeof bridge }).slaveVPN = bridge

  // Restore persisted uTLS fingerprint preference.
  loadUtlsFromLocalStorage()

  // Restore the persisted server choice so a reconnect re-applies it (the
  // connect payload carries selectedProxy; mihomo store-selected also persists).
  try {
    const saved = window.localStorage.getItem(SELECTED_PROXY_LS_KEY)
    if (saved) currentSelectedProxy = saved
  } catch { /* swallow */ }

  // (rc8 guard) Removed the install-time `SlaveVpn.getTraffic()` ping: it forced
  // the native gojni core to load at app launch. The sparkline reads
  // EMPTY_TRAFFIC_STATS until connected, then onVpnTraffic feeds real numbers.

  // Hydrate the durable core settings store, migrating the legacy per-key prefs
  // (old vpnMode cache + uTLS) on first run, then adopt the store as the source
  // of truth for the live cache.
  settingsReady = (async () => {
    const oldMode = await getSubscriptionInput('__pref_vpn_mode__')
    const seedMode =
      oldMode === 'full' || oldMode === 'bypass' || oldMode === 'blocked' || oldMode === 'split' || oldMode === 'custom'
        ? (oldMode as VPNMode)
        : undefined
    const s = await initAndroidSettings({
      ...(seedMode ? { vpnMode: seedMode } : {}),
      utlsFingerprint: currentUtlsFingerprint as UtlsFingerprintName,
    })
    currentMode = s.vpnMode
    currentUtlsFingerprint = s.utlsFingerprint
  })().catch(() => {
    // Keep the bridge usable with in-memory defaults if durable storage is
    // temporarily unavailable; the next settings write can still recover it.
    nativeLog('[settings] WARN не удалось загрузить сохранённые настройки')
  })

  // Warm up the geosite category cache (≈4 MB MetaCubeX dat, fetched at most
  // weekly) so the first scenario-driven connect can drop GEOSITE rules for
  // categories absent from the native engine's dat.
  try {
    prefetchAndroidGeoSiteCategories(dataAdapters.network, dataAdapters.storage)
  } catch {
    /* non-fatal */
  }
}
