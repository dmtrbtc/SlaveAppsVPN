import { create } from 'zustand'
import { subscribeWithSelector } from 'zustand/middleware'
import type { VPNStatus, TrafficStats, VPNMode } from '@slave-vpn/shared'
import { INITIAL_VPN_STATUS, EMPTY_TRAFFIC_STATS } from '@slave-vpn/shared'
import type { ModeAuthority, WindowsVpnStatus, VpnHealthPayload, ProxyEntry, BalancerState, BalancerMode } from '@shared/ipc/types'
import { vpnApi, settingsApi, events } from '../lib/api'
import { IS_MOBILE } from '../lib/platform'
import { CONNECTION_AUTO_GROUP, autoTargetUsesProxyGroup, planManualTarget } from './connection-target'

// Must match SLAVE_AUTO_GROUP in @slave-vpn/config. Selecting it points
// SLAVE-SELECT at the url-test autobalancer instead of a fixed node.
export const AUTO_GROUP = CONNECTION_AUTO_GROUP

interface VpnStore {
  status: WindowsVpnStatus
  traffic: TrafficStats
  health: VpnHealthPayload | null
  engineVersion: string | null
  reconnectAttempts: number
  connectionStartedAt: number | null
  proxyList: ProxyEntry[]
  balancerState: BalancerState | null
  // The user's explicit target: a specific node name, or AUTO_GROUP ("SLAVE-AUTO")
  // when the autobalancer is chosen. Persisted via the bridge.
  selectedProxy: string | null
  // The REAL leaf node currently carrying traffic (resolved through SLAVE-SELECT →
  // SLAVE-AUTO → node). In Auto mode this differs from selectedProxy and drives
  // the Dashboard "Авто → Slave-NL (12ms)" readout.
  activeProxy: string | null
  // Live latency map populated from EVENT_SERVER_LATENCY — shared by
  // ServersPage, ConnectionTargetSelector, and any future UI that needs it.
  serverLatency: Record<string, number | null>
  /** Per-node health from probe telemetry: score, failure streak, quarantine. */
  serverHealth: Record<string, { score: number; consecutiveFailures: number; quarantined: boolean }>
  serverLatencyUpdatedAt: number

  connect: (signal?: AbortSignal) => Promise<void>
  disconnect: () => Promise<void>
  maybeAutoConnect: (signal?: AbortSignal) => Promise<void>
  setMode: (mode: VPNMode) => Promise<void>
  fetchStatus: (signal?: AbortSignal) => Promise<void>
  setHealth: (health: VpnHealthPayload | null) => void
  setEngineVersion: (v: string | null) => void
  fetchProxyList: (signal?: AbortSignal) => Promise<void>
  setProxy: (name: string) => Promise<'saved' | 'applied' | 'superseded' | 'mobile'>
  selectAuto: () => Promise<void>
  setBalancerEnabled: (enabled: boolean) => Promise<void>
  setBalancerMode: (mode: BalancerMode) => Promise<void>
  subscribeToEvents: () => () => void
}

function deriveConnectionMeta(
  prev: Pick<VpnStore, 'status' | 'reconnectAttempts' | 'connectionStartedAt'>,
  next: VPNStatus
): Pick<VpnStore, 'reconnectAttempts' | 'connectionStartedAt'> {
  const prevState = prev.status.state
  const nextState = next.state
  const now = Date.now()

  const connectionStartedAt =
    nextState === 'connecting' && prevState !== 'connecting' && prevState !== 'reconnecting'
      ? now
      : nextState === 'disconnected' || nextState === 'error'
      ? null
      : prev.connectionStartedAt

  const reconnectAttempts =
    nextState === 'reconnecting' && prevState !== 'reconnecting'
      ? prev.reconnectAttempts + 1
      : nextState === 'connected' || nextState === 'disconnected'
      ? 0
      : prev.reconnectAttempts

  return { connectionStartedAt, reconnectAttempts }
}

// Windows reports the observed node in status snapshots. Android reports it separately.
let selectionSequence = 0

function outdated(status: WindowsVpnStatus): boolean {
  if (IS_MOBILE) return false
  if (!status.selection) return selectionSequence > 0
  return status.selection.sequence <= selectionSequence
}

function projectStatus(prev: VpnStore, status: WindowsVpnStatus) {
  const snapshot = { status, ...deriveConnectionMeta(prev, status) }
  if (IS_MOBILE) return snapshot
  if (status.selection) {
    selectionSequence = status.selection.sequence
    if (status.selection.unconfirmed) {
      modeGeneration++
      return { ...snapshot, selectedProxy: null, activeProxy: null }
    }
    const target = status.selection.target
    if (target && target !== prev.selectedProxy) {
      proxyEventGeneration++
      lastProxyEvent = target
    }
  }
  const leaf = status.state === 'connected' ? status.activeProxy : null
  return { ...snapshot, selectedProxy: status.selection?.target ?? prev.selectedProxy, activeProxy: leaf && leaf !== AUTO_GROUP ? leaf : null }
}

// One Windows store per renderer. Later reads and selection events retire older reads.
let statusReadGeneration = 0
let connectGeneration = 0
let selectionGeneration = 0
let modeGeneration = 0
// An attempt stays relevant to older calls even if its own transport has already failed.
// Limit retained UUIDs per call. Overflow only prevents a claim of current success.
type ModeAttempt = { later: Set<string>; overflow: boolean }
const pendingModes = new Map<string, ModeAttempt>()

function trackModeAttempt(requestId: string): ModeAttempt {
  for (const earlier of pendingModes.values()) {
    if (earlier.later.size < 32) earlier.later.add(requestId)
    else earlier.overflow = true
  }
  const attempt = { later: new Set<string>(), overflow: false }
  pendingModes.set(requestId, attempt)
  return attempt
}

function hasUnresolvedAttempt(attempt: ModeAttempt, snapshot: WindowsVpnStatus): boolean {
  if (attempt.overflow) return true
  for (const id of attempt.later) {
    if (!snapshot.modeBusyRequests?.includes(id)) return true
  }
  return false
}

function sameAdmission(a: ModeAuthority | undefined, b: ModeAuthority): boolean {
  return a?.source === b.source && a.epoch === b.epoch && a.revision === b.revision &&
    a.requestId === b.requestId
}

function retireForeignModeRequest(status: WindowsVpnStatus, previous: WindowsVpnStatus): void {
  const owner = status.modeAuthority
  const tag = status.modeRequestId
  if (owner?.requestId && pendingModes.has(owner.requestId) &&
      (tag === owner.requestId || (!tag && status.state === 'connected' &&
        previous.modeRequestId === owner.requestId && sameAdmission(previous.modeAuthority, owner)))) return
  modeGeneration++
}

let proxyEventGeneration = 0
let lastProxyEvent: string | null = null

export const useVpnStore = create<VpnStore>()(
  subscribeWithSelector((set, get) => ({
    status: INITIAL_VPN_STATUS,
    traffic: EMPTY_TRAFFIC_STATS,
    health: null,
    engineVersion: null,
    reconnectAttempts: 0,
    connectionStartedAt: null,
    proxyList: [],
    balancerState: null,
    selectedProxy: null,
    activeProxy: null,
    serverLatency: {},
    serverHealth: {},
    serverLatencyUpdatedAt: 0,

    connect: async (signal) => {
      if (signal?.aborted) return
      const state = get().status.state
      if (state === 'connecting' || state === 'connected') return
      if (!IS_MOBILE) modeGeneration++
      const { status, connectionStartedAt, reconnectAttempts } = get()
      const attempt = ++connectGeneration
      const ownsPending = () => attempt === connectGeneration && get().status.state === 'connecting'
      set({
        status: { ...status, state: 'connecting', lastError: null },
        connectionStartedAt: Date.now(),
        reconnectAttempts: 0,
      })
      // A synchronous subscriber can retire Bootstrap before IPC dispatch.
      if (!ownsPending()) return
      if (signal?.aborted) {
        set({ status, connectionStartedAt, reconnectAttempts })
        return
      }
      try {
        await vpnApi.connect()
      } catch (err) {
        // After dispatch the operation owns its optimistic state independently
        // of Bootstrap. Failed reads do not supersede it, accepted snapshots do.
        if (!ownsPending()) return
        const message = err instanceof Error ? err.message : String(err)
        set(s => ({ status: { ...s.status, state: 'error', lastError: message }, connectionStartedAt: null }))
      }
    },

    disconnect: async () => {
      if (!IS_MOBILE) {
        selectionGeneration++
        modeGeneration++
      }
      const state = get().status.state
      if (state === 'disconnecting' || state === 'disconnected') return
      set(s => ({
        status: { ...s.status, state: 'disconnecting', networkRecovery: null },
        activeProxy: IS_MOBILE ? s.activeProxy : null,
      }))
      try {
        await vpnApi.disconnect()
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        set(s => ({ status: { ...s.status, state: 'error', lastError: message } }))
      }
    },

    // Auto-connect on app launch, when the "Автоподключение" setting is on.
    // Runs once at boot (from App Bootstrap) AFTER fetchStatus/fetchProxyList so
    // we know both the live state and whether a connectable target exists. Guards:
    // only fire when disconnected AND a server is known — otherwise a fresh install
    // with no subscription would throw a "no server" error toast on every launch.
    maybeAutoConnect: async (signal) => {
      if (signal?.aborted) return
      try {
        const settings = await settingsApi.get()
        if (signal?.aborted || !settings.autoConnect) return
        const st = get()
        if (st.status.state !== 'disconnected' && st.status.state !== 'error') return
        const hasTarget = st.proxyList.length > 0 || !!st.selectedProxy
        if (!hasTarget) return
        await get().connect(signal)
      } catch {
        // Non-fatal — a failed auto-connect must never block app startup.
      }
    },

    setMode: async (mode: VPNMode) => {
      if (IS_MOBILE) {
        await vpnApi.setMode(mode)
        set(s => ({ status: { ...s.status, mode } }))
        return
      }
      // A refused overlap must not retire the in-flight restart or its save result.
      const current = get().status
      if (current.modeRequestId && pendingModes.has(current.modeRequestId) && current.state !== 'connected') {
        throw Object.assign(new Error('Режим меняется. Дождитесь завершения переподключения.'), { code: 'MODE_BUSY' })
      }
      const generation = modeGeneration
      const requestId = crypto.randomUUID()
      const attempt = trackModeAttempt(requestId)
      try {
        const response = await vpnApi.requestMode(mode, requestId).catch(() => undefined)
        const receipt = response?.modeReceipt
        const saved = response?.ok && receipt?.requestId === requestId &&
          receipt.outcome === 'saved' && receipt.authority.requestId === requestId
        const historical = (reason: string) => Object.assign(
          new Error('Предыдущий режим сохранён. ' + reason),
          { code: 'MODE_HISTORICAL', savedMode: mode }
        )
        const stale = () => saved
          ? historical('Состояние VPN изменилось. Проверьте текущий режим.')
          : new Error('Состояние VPN изменилось. Проверьте текущий режим.')
        const uncertain = () => saved
          ? historical('Текущее состояние VPN не подтверждено.')
          : new Error('Сохранение режима не подтверждено. Проверьте текущий режим.')
        if (receipt?.requestId === requestId && receipt.outcome === 'MODE_BUSY' &&
            response && !response.ok && response.error.code === 'MODE_BUSY') {
          for (const earlier of pendingModes.values()) earlier.later.delete(requestId)
          throw Object.assign(new Error(response.error.message), { code: response.error.code })
        }
        if (response && !response.ok && response.error.code === 'PROXY_UNCONFIRMED' &&
            get().status.selection?.unconfirmed) {
          throw Object.assign(new Error(response.error.message), { code: response.error.code })
        }
        if (generation !== modeGeneration) throw stale()
        const owner = receipt?.requestId === requestId && receipt.outcome !== 'MODE_BUSY'
          ? receipt.authority : undefined
        const seen = get().status.modeAuthority
        if (!owner && seen && seen.requestId !== requestId &&
            seen.revision !== current.modeAuthority?.revision) throw stale()
        if (owner && seen && (seen.source !== owner.source || seen.epoch !== owner.epoch ||
            seen.revision > owner.revision)) throw stale()

        // Reconcile once, read-only. Neither an equal mode nor a busy sibling proves a save.
        const observed = await vpnApi.getStatus().catch(() => undefined)
        if (generation !== modeGeneration) throw stale()
        if (!observed?.modeAuthority || !observed.selection) throw uncertain()
        if (!outdated(observed)) {
          if (observed.state !== get().status.state) {
            retireForeignModeRequest(observed, get().status)
            selectionGeneration++
          }
          statusReadGeneration++
          connectGeneration++
          set(s => projectStatus(s, observed))
        }
        const latest = get().status
        if (latest.selection?.unconfirmed && response && !response.ok && response.error.code === 'PROXY_UNCONFIRMED') {
          throw Object.assign(new Error(response.error.message), { code: response.error.code })
        }
        if (generation !== modeGeneration || latest.selection?.unconfirmed) throw stale()
        if (!response || !owner || !receipt || owner.requestId !== requestId) {
          if (latest.modeAuthority?.requestId !== requestId && latest.modeAuthority?.revision !== current.modeAuthority?.revision) throw stale()
          throw uncertain()
        }
        if (!sameAdmission(latest.modeAuthority, owner)) throw stale()
        if (!response.ok) throw Object.assign(new Error(response.error.message), { code: response.error.code })
        if (!saved || latest.mode !== mode || latest.state !== current.state) throw stale()
        // Finish synchronously at the observed frontier. Never await a sibling that may
        // itself be waiting for this result, or replay a write to find out what happened.
        if (hasUnresolvedAttempt(attempt, latest)) {
          throw historical('Результат следующего запроса ещё не подтверждён.')
        }
      } finally {
        pendingModes.delete(requestId)
      }
    },

    fetchStatus: async (signal) => {
      if (signal?.aborted) return
      try {
        const previous = get().status
        const generation = IS_MOBILE ? 0 : ++statusReadGeneration
        const status = await vpnApi.getStatus()
        if (signal?.aborted) return
        if (!IS_MOBILE) {
          if (outdated(status) || generation !== statusReadGeneration || get().status !== previous) return
          if (previous.state === 'disconnecting' && status.state === 'connected') return
        }
        if (!IS_MOBILE && status.state !== previous.state) {
          selectionGeneration++
          retireForeignModeRequest(status, get().status)
        }
        connectGeneration++
        set(s => projectStatus(s, status))
      } catch {
        // Keep the last confirmed snapshot. Older pending reads stay retired.
      }
    },

    setHealth: (health) => set({ health }),

    setEngineVersion: (v) => set({ engineVersion: v }),

    fetchProxyList: async (signal) => {
      if (signal?.aborted) return
      try {
        const list = await vpnApi.getProxyList()
        if (signal?.aborted) return
        set({ proxyList: list })
      } catch {
        // Non-fatal
      }
    },

    setProxy: async (name: string) => {
      const plan = planManualTarget(name, IS_MOBILE)
      if (IS_MOBILE) {
        await vpnApi.setProxy({ proxyName: plan.proxyName })
        set({ selectedProxy: plan.proxyName })
        return 'mobile'
      }

      if (get().status.selection?.unconfirmed) throw new Error('Выбор сервера не подтверждён. Переподключите VPN.')
      const state = get().status.state
      if (state !== 'connected' && state !== 'disconnected' && state !== 'error') {
        throw new Error('Дождитесь окончания переключения VPN.')
      }
      const attempt = ++selectionGeneration
      const current = () => attempt === selectionGeneration && state === get().status.state
      statusReadGeneration++
      try {
        if (plan.disableDesktopBalancer) {
          await vpnApi.setBalancerEnabled({ enabled: false })
          if (!current()) return 'superseded'
          const balancerState = await vpnApi.getBalancerState()
          if (!current()) return 'superseded'
          if (balancerState?.enabled !== false) throw new Error('Ручной выбор не подтверждён.')
          set({ balancerState })
        }
        if (!current()) return 'superseded'
        const eventsBefore = proxyEventGeneration
        if (state === 'connected') {
          const receipt = await vpnApi.setProxy({ proxyName: plan.proxyName })
          if (receipt) {
            if (!current() || outdated(receipt) || receipt.state !== 'connected' ||
              receipt.selection?.target !== name) return 'superseded'
            // Delivery of the acknowledgement may precede its push. Accept the whole pair.
            statusReadGeneration++
            set(s => projectStatus(s, receipt))
            return 'applied'
          }
          if (selectionSequence > 0) return 'superseded'
        } else {
          await settingsApi.set({ selectedProxy: plan.proxyName })
        }
        if (!current() || (eventsBefore !== proxyEventGeneration && lastProxyEvent !== name)) return 'superseded'
        statusReadGeneration++
        set({ selectedProxy: plan.proxyName })
        return state === 'connected' ? 'applied' : 'saved'
      } catch (error) {
        if (!current()) return 'superseded'
        if (error instanceof Error && error.message === '[IPC] Request timed out') {
          throw new Error('Время ожидания истекло. Проверьте текущий сервер перед повтором.')
        }
        throw error
      }
    },

    selectAuto: async () => {
      if (autoTargetUsesProxyGroup(IS_MOBILE)) {
        await get().setProxy(AUTO_GROUP)
        return
      }
      selectionGeneration++
      await vpnApi.setBalancerEnabled({ enabled: true })
      const balancerState = await vpnApi.getBalancerState()
      set({ balancerState })
    },

    setBalancerEnabled: async (enabled: boolean) => {
      try {
        await vpnApi.setBalancerEnabled({ enabled })
        const state = await vpnApi.getBalancerState()
        set({ balancerState: state })
      } catch {
        // Non-fatal
      }
    },

    setBalancerMode: async (mode: BalancerMode) => {
      try {
        await vpnApi.setBalancerMode({ mode })
        const state = await vpnApi.getBalancerState()
        set({ balancerState: state })
      } catch {
        // Non-fatal
      }
    },

    subscribeToEvents: () => {
      const unsubStatus = events.onVpnStatus(status => {
        if (outdated(status)) return
        if (!IS_MOBILE) statusReadGeneration++
        if (!IS_MOBILE && status.state !== get().status.state) {
          selectionGeneration++
          retireForeignModeRequest(status, get().status)
        }
        connectGeneration++
        set(s => projectStatus(s, status))
      })
      const unsubTraffic = events.onVpnTraffic(traffic => set({ traffic }))
      const unsubError = events.onVpnError(({ message }) => {
        set(s => ({
          status: { ...s.status, state: 'error', lastError: message },
          connectionStartedAt: null,
        }))
      })
      const unsubHealth = events.onVpnHealth(health => set({ health }))
      const unsubBalancer = events.onBalancerState(balancerState => set({ balancerState }))
      const unsubProxyChanged = events.onProxyChanged(leaf => set(s => {
        // Only the Android bridge and legacy, unversioned startup use leaf events.
        if (!IS_MOBILE && selectionSequence > 0) return s
        if (!IS_MOBILE) {
          statusReadGeneration++
          proxyEventGeneration++
          lastProxyEvent = leaf
        }
        if (leaf === AUTO_GROUP) {
          return IS_MOBILE ? { selectedProxy: AUTO_GROUP } : { selectedProxy: AUTO_GROUP, activeProxy: null }
        }
        // The polled value is the REAL leaf node. In Auto mode keep the explicit
        // SLAVE-AUTO target intact (don't clobber it) and only record the leaf in
        // activeProxy; otherwise mirror it into both.
        if (s.selectedProxy === AUTO_GROUP) return { activeProxy: leaf }
        return { selectedProxy: leaf, activeProxy: leaf }
      }))
      const unsubLatency = events.onServerLatency(payload => {
        set(s => {
          const nextHealth = { ...s.serverHealth }
          const { score, consecutiveFailures, quarantinedUntil } = payload
          if (typeof score === 'number' && Number.isFinite(score) &&
              typeof consecutiveFailures === 'number' && Number.isInteger(consecutiveFailures) && consecutiveFailures >= 0 &&
              (quarantinedUntil === null || (typeof quarantinedUntil === 'number' && Number.isFinite(quarantinedUntil)))) {
            nextHealth[payload.proxyName] = {
              score,
              consecutiveFailures,
              quarantined: quarantinedUntil !== null && quarantinedUntil > Date.now(),
            }
          } else {
            // A latency sample without health metadata is not evidence of healthy/unhealthy state.
            delete nextHealth[payload.proxyName]
          }
          return {
            serverLatency: { ...s.serverLatency, [payload.proxyName]: payload.success ? payload.latencyMs : null },
            serverHealth: nextHealth,
            serverLatencyUpdatedAt: Date.now(),
          }
        })
      })
      return () => {
        unsubStatus()
        unsubTraffic()
        unsubError()
        unsubHealth()
        unsubBalancer()
        unsubProxyChanged()
        unsubLatency()
      }
    },
  }))
)

export const selectVpnStatus = (s: VpnStore) => s.status
export const selectVpnTraffic = (s: VpnStore) => s.traffic
export const selectVpnHealth = (s: VpnStore) => s.health
export const selectConnectionState = (s: VpnStore) => s.status.state
export const selectEngineVersion = (s: VpnStore) => s.engineVersion
export const selectReconnectAttempts = (s: VpnStore) => s.reconnectAttempts
export const selectConnectionStartedAt = (s: VpnStore) => s.connectionStartedAt
export const selectProxyList = (s: VpnStore) => s.proxyList
export const selectBalancerState = (s: VpnStore) => s.balancerState
export const selectSelectedProxy = (s: VpnStore) => s.selectedProxy
export const selectActiveProxy = (s: VpnStore) => s.activeProxy
export const selectServerLatency = (s: VpnStore) => s.serverLatency
export const selectServerHealth = (s: VpnStore) => s.serverHealth
// True when the user picked the autobalancer (SLAVE-AUTO) rather than a fixed node.
export const selectAutoMode = (s: VpnStore) => s.selectedProxy === AUTO_GROUP
