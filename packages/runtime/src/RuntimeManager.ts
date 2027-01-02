import { sleep, VPN, EMPTY_TRAFFIC_STATS } from '@slave-vpn/shared'
import type { TrafficStats } from '@slave-vpn/shared'
import { createEngine } from './engine/EngineFactory'
import type { EngineType, EngineInitConfig, ConnectionProfile, VPNEngine } from './engine/VPNEngine.interface'
import type { EngineEventName, EngineEventHandler, Unsubscribe } from './engine/EngineEvents'
import { EMPTY_HEALTH, type RuntimeState, type HealthStatus, type StopReason, type HotReloadType } from './state/RuntimeState'
import { fingerprintConnectionProfile } from './profile/ConnectionProfileFingerprint'

type EngineFactory = (engineType: EngineType) => VPNEngine

export class RuntimeManager {
  private engine: VPNEngine | null = null
  private currentProfile: ConnectionProfile | null = null
  // Engines retain the input and may change its selection during restart.
  // Readers see only the last committed copy.
  private engineProfile: ConnectionProfile | null = null
  private reconnectRevision: number | null = null
  private reconnectAttempts = 0
  private reconnectAborted = false
  private disposed = false
  private appliedProfileHash: string | null = null
  private profileUpdateTail: Promise<void> = Promise.resolve()
  private lifecycleRevision = 0
  private connectionDesired = false

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const operation = this.profileUpdateTail.then(action)
    this.profileUpdateTail = operation.then(() => undefined, () => undefined)
    return operation
  }

  constructor(
    private readonly engineFactory: EngineFactory = createEngine,
    private readonly options: { autoReconnect?: boolean } = {},
  ) {}

  isConnectionDesired(): boolean {
    return this.connectionDesired && !this.disposed
  }

  async initialize(engineType: EngineType, config: EngineInitConfig): Promise<void> {
    if (this.engine) throw new Error('RuntimeManager already initialized')

    this.engine = this.engineFactory(engineType)
    await this.engine.initialize(config)

    this.engine.on('stopped', ({ reason }) => {
      if (reason === 'crashed' && this.options.autoReconnect !== false && this.isConnectionDesired() && !this.reconnectAborted) {
        void this.scheduleReconnect()
      }
    })
  }

  private publishProfile(input: ConnectionProfile): void {
    const accepted = structuredClone(input)
    const hash = fingerprintConnectionProfile(accepted)
    this.engineProfile = input
    this.currentProfile = accepted
    this.appliedProfileHash = hash
  }

  async connect(profile: ConnectionProfile): Promise<void> {
    this.requireEngine()
    this.connectionDesired = true
    this.reconnectAttempts = 0
    this.reconnectAborted = false
    this.engine?.cancelStartup?.('replace')
    const revision = ++this.lifecycleRevision
    const snapshot = structuredClone(profile)
    await this.enqueue(async () => {
      if (revision !== this.lifecycleRevision || this.disposed) return
      if (this.engine!.getState() === 'crashed') {
        // Retire the crashed restart target before cleanup can emit stopped
        // or reject. The published last-known-good snapshot stays intact.
        this.engineProfile = null
        await this.engine!.stop('crashed')
      }
      if (revision !== this.lifecycleRevision || this.disposed) return
      const previousEngineProfile = this.engineProfile
      const wasRunning = this.engine!.getState() === 'running'
      this.engineProfile = null
      try {
        await this.engine!.start(snapshot)
      } catch (error) {
        // A running engine rejects another start before replacing its input.
        // Retain its last known reference only if it is still running.
        if (wasRunning && this.engine!.getState() === 'running') {
          this.engineProfile = previousEngineProfile
        }
        throw error
      }
      // The serialized engine has accepted this input even if its caller was
      // retired. Keep the physical reference separate from public ownership.
      this.engineProfile = snapshot
      // start may finish after another connect, disconnect or dispose has
      // already retired its lifecycle. Only the current owner may publish.
      if (revision !== this.lifecycleRevision || this.disposed) return
      this.publishProfile(snapshot)
    })
  }

  async disconnect(reason: StopReason = 'intentional'): Promise<void> {
    this.connectionDesired = false
    this.reconnectAborted = true
    this.reconnectAttempts = 0
    ++this.lifecycleRevision
    this.engine?.cancelStartup?.('stop')
    await this.enqueue(async () => {
      await this.engine?.stop(reason)
      this.engineProfile = null
      this.currentProfile = null
      this.appliedProfileHash = null
    })
  }

  async updateProfile(profile: ConnectionProfile): Promise<HotReloadType> {
    this.requireEngine()
    const snapshot = structuredClone(profile)
    const nextHash = fingerprintConnectionProfile(snapshot)
    const revision = this.lifecycleRevision
    return this.enqueue(async () => {
      if (revision !== this.lifecycleRevision || this.disposed) return 'none' as const
      if (this.isSelectionUnconfirmed()) throw new Error('Selection unconfirmed')
      const retained = this.engineProfile
      const retainedMatches = retained !== null && fingerprintConnectionProfile(retained) === nextHash
      if (this.appliedProfileHash === nextHash && retainedMatches) return 'none' as const
      const result = await this.engine!.updateProfile(snapshot)
      // Both implemented engines return 'none' before replacing a semantically
      // identical input. Otherwise they retain the accepted update input.
      const acceptedInput = result === 'none' && retainedMatches ? retained! : snapshot
      this.engineProfile = acceptedInput
      // The engine may have completed a reload, but a retired lifecycle must
      // not publish that result as the current profile or a current reload.
      // Use the existing stale-operation sentinel, not a native ACK.
      if (revision !== this.lifecycleRevision || this.disposed) {
        if (result === 'hot') this.engine!.markSelectionUnconfirmed?.()
        return 'none' as const
      }
      // Only advance the last-known-good profile after the engine accepted it.
      this.publishProfile(acceptedInput)
      return result
    })
  }

  supportsSelectionConfirmation(): boolean {
    return typeof this.engine?.isSelectionUnconfirmed === 'function'
  }

  isSelectionUnconfirmed(): boolean {
    return this.engine?.isSelectionUnconfirmed?.() === true
  }

  getCurrentProfile(): ConnectionProfile | null {
    return this.currentProfile ? structuredClone(this.currentProfile) : null
  }

  getCurrentProfileHash(): string | null {
    return this.appliedProfileHash
  }

  getState(): RuntimeState {
    return this.engine?.getState() ?? 'idle'
  }

  getHealth(): HealthStatus {
    return this.engine?.getHealth() ?? { ...EMPTY_HEALTH }
  }

  getTraffic(): TrafficStats {
    return this.engine?.getTraffic() ?? { ...EMPTY_TRAFFIC_STATS }
  }

  getEngineVersion(): string | null {
    return this.engine?.engineVersion ?? null
  }

  async probeLatency(tag: string, testUrl: string, timeoutMs: number): Promise<number | null> {
    return this.engine?.probeLatency?.(tag, testUrl, timeoutMs) ?? null
  }

  async getConnections(): Promise<import('./mihomo/MihomoApiClient').MihomoConnectionsInfo | null> {
    return this.engine?.getConnections?.() ?? null
  }

  async closeConnection(id: string): Promise<void> {
    await this.engine?.closeConnection?.(id)
  }

  on<K extends EngineEventName>(event: K, handler: EngineEventHandler<K>): Unsubscribe {
    this.requireEngine()
    return this.engine!.on(event, handler)
  }

  async dispose(): Promise<void> {
    this.connectionDesired = false
    this.disposed = true
    this.reconnectAborted = true
    ++this.lifecycleRevision
    this.engine?.cancelStartup?.('stop')
    await this.enqueue(async () => {
      await this.engine?.dispose()
      this.engine = null
      this.engineProfile = null
      this.currentProfile = null
      this.appliedProfileHash = null
    })
  }

  private async scheduleReconnect(): Promise<void> {
    const revision = this.lifecycleRevision
    const maxAttempts = VPN.RECONNECT_ATTEMPTS

    if (this.reconnectRevision === revision) return
    this.reconnectRevision = revision
    const ownsRestart = () => revision === this.lifecycleRevision && !this.disposed && !this.reconnectAborted
    try {
      while (ownsRestart() && this.reconnectAttempts < maxAttempts) {
        this.reconnectAttempts++
        const delayMs = Math.min(1_000 * Math.pow(2, this.reconnectAttempts - 1), 30_000)
        await sleep(delayMs)
        if (!ownsRestart()) return

        try {
          await this.enqueue(async () => {
            if (!ownsRestart() || !this.engineProfile) return
            // Manual recovery may have completed while a stop signal was queued.
            if (this.engine!.getState() === 'running') {
              this.reconnectAttempts = 0
              return
            }
            const input = this.engineProfile
            await this.engine!.restart('crashed')
            if (!ownsRestart()) return
            if (this.engine!.getState() !== 'running') throw new Error('Restart did not reach running')
            this.publishProfile(input)
            this.reconnectAttempts = 0
          })
          return
        } catch {
          // A failed attempt keeps the published snapshot and consumes its slot.
        }
      }
    } finally {
      if (this.reconnectRevision === revision) this.reconnectRevision = null
    }
  }

  private requireEngine(): void {
    if (!this.engine) throw new Error('RuntimeManager not initialized — call initialize() first')
  }
}
