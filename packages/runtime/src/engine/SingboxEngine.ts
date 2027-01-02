import { Startup, StartupCancelled } from '../engine/Startup'
import fs from 'fs/promises'
import path from 'path'
import { VPN, EMPTY_TRAFFIC_STATS } from '@slave-vpn/shared'
import { generateSingboxConfig, getSingboxSelectGroup } from '@slave-vpn/config'
import { RuntimeStateMachine } from '../state/RuntimeStateMachine'
import { EngineEventBus } from './EngineEvents'
import type { EngineEventName, EngineEventHandler, Unsubscribe } from './EngineEvents'
import type { VPNEngine, EngineInitConfig, ConnectionProfile } from './VPNEngine.interface'
import { EMPTY_HEALTH, type RuntimeState, type HealthStatus, type StopReason, type HotReloadType } from '../state/RuntimeState'
import type { TrafficStats } from '@slave-vpn/shared'
import { SingboxProcessManager } from '../singbox/SingboxProcessManager'
import { MihomoApiClient } from '../mihomo/MihomoApiClient'  // Clash API is compatible
import { HealthMonitor } from '../mihomo/HealthMonitor'
import { TrafficMonitor } from '../mihomo/TrafficMonitor'
import { connectionProfilesEqual } from '../profile/ConnectionProfileFingerprint'

const API_READY_TIMEOUT_MS = 20_000  // sing-box can be slower on first start (cert generation etc.)
const CONFIG_FILENAME = 'config.json'

export class SingboxEngine implements VPNEngine {
  readonly engineType = 'singbox' as const

  private startup: Startup | null = null
  private processGeneration = 0
  private hotSelection: Startup | null = null
  private unconfirmedGeneration: number | null = null
  private cancellationRevision = 0
  private shutdowns = 0
  private _engineVersion: string | null = null
  private readonly fsm = new RuntimeStateMachine()
  private readonly events = new EngineEventBus()
  private readonly processManager = new SingboxProcessManager(this.events)

  private initConfig: EngineInitConfig | null = null
  private currentProfile: ConnectionProfile | null = null
  private api: MihomoApiClient | null = null  // Clash-compat
  private healthMonitor: HealthMonitor | null = null
  private trafficMonitor: TrafficMonitor | null = null

  get engineVersion(): string | null {
    return this._engineVersion
  }

  async initialize(config: EngineInitConfig): Promise<void> {
    if (this.initConfig) throw new Error('SingboxEngine already initialized')
    this.initConfig = config
    this.api = new MihomoApiClient(config.apiPort, config.apiSecret)
    this.healthMonitor = new HealthMonitor(
      () => this.processManager.isRunning(),
      this.api,
      this.events,
      VPN.HEALTH_CHECK_INTERVAL_MS,
    )
    this.trafficMonitor = new TrafficMonitor(this.api, this.events)
  }

  async start(profile: ConnectionProfile): Promise<void> {
    this.requireInitialized()
    const state = this.fsm.state
    if (state !== 'idle' && state !== 'error' && state !== 'reconnecting') {
      throw new Error(`Cannot start engine in state: ${state}`)
    }

    if (this.shutdowns > 0) throw new Error('Engine shutdown in progress')
    if (this.startup) throw new Error('Connection already in progress')
    const startup = new Startup('Sing-box clash_api did not become ready within timeout')
    this.startup = startup
    try {
      await this.startOwned(profile, startup)
    } finally {
      startup.finish()
      if (this.startup === startup) this.startup = null
    }
  }

  cancelStartup(reason: 'stop' | 'replace'): void {
    ++this.cancellationRevision
    this.hotSelection?.cancel()
    this.startup?.cancel()
    // A queued or direct stop owns cleanup. A replacement needs the old
    // startup to finish its own cleanup before the next start can run.
    if (reason === 'stop') this.startup = null
  }

  private async startOwned(profile: ConnectionProfile, startup: Startup): Promise<void> {
    const state = this.fsm.state
    // Never overwrite the config of a process whose exit has not been proved.
    if (this.processManager.getPid() !== null) {
      await this.processManager.kill('intentional')
      startup.check()
    }
    if (state === 'error') {
      this.fsm.transition('idle', 'error_reset')
      this.events.emit('stateChanged', { state: 'idle' })
    }

    this.fsm.transition('starting')
    this.events.emit('stateChanged', { state: 'starting' })
    this.currentProfile = profile

    try {
      await this.writeConfig(profile)
      startup.check()

      this.processManager.configure({
        binaryPath: this.initConfig!.binaryPath,
        workingDir: this.initConfig!.workingDir,
        configPath: this.configPath(),
        apiPort: this.initConfig!.apiPort,
        apiSecret: this.initConfig!.apiSecret,
      })

      const generation = ++this.processGeneration
      await this.processManager.spawn((reason, code) => {
        if (generation !== this.processGeneration) return
        this.hotSelection?.cancel()
        startup.cancel(new Error('Engine exited during startup'))
        this.onProcessExit(reason, code)
      })

      await startup.waitForApi(this.api!, API_READY_TIMEOUT_MS)

      try {
        const info = await startup.request(signal => this.api!.getVersion(signal))
        this._engineVersion = info.version
      } catch { /* non-critical */ }

      startup.check()
      const target = profile.selectedProxy
      if (target) {
        const group = getSingboxSelectGroup()
        try {
          await startup.request(signal => this.api!.selectProxy(group, target, signal))
        } catch {
          startup.check()
          // A lost acknowledgement or an already configured default can still be valid.
          let confirmed = false
          try {
            const state = await startup.request(signal => this.api!.getProxyGroup(group, signal, true))
            confirmed = state?.now === target && Array.isArray(state.all) &&
              state.all.every(name => typeof name === 'string' && name.length > 0) &&
              state.all.includes(target)
          } catch {
            // The controller error may include its raw response. Preserve cancellation only.
            startup.check()
          }
          if (!confirmed) throw new Error('Sing-box initial proxy selection unconfirmed')
        }
      }

      startup.check()
      this.healthMonitor!.configure({
        tunEnabled: profile.generatorSettings.tunEnabled,
        mixedPort: profile.generatorSettings.mixedPort,
        ...(this.initConfig!.tunHooks !== undefined ? { tunHooks: this.initConfig!.tunHooks } : {}),
      })
      this.healthMonitor!.start()
      this.trafficMonitor!.start(() => this.healthMonitor!.notifyTrafficSeen())

      this.fsm.transition('running')
      this.events.emit('stateChanged', { state: 'running' })
    } catch (err) {
      if (this.startup !== startup) throw err
      await this.processManager.kill('intentional').catch(() => undefined)
      if (this.startup !== startup) throw err
      this.fsm.tryTransition('error', String(err))
      this.events.emit('stateChanged', { state: this.fsm.state })
      throw err
    }
  }

  async stop(reason: StopReason = 'intentional'): Promise<void> {
    this.shutdowns++
    try {
      this.cancelStartup('stop')
      await this.stopProcess(reason)
    } finally {
      this.shutdowns--
    }
  }

  private async stopProcess(reason: StopReason): Promise<void> {
    if (this.fsm.state === 'idle' && this.processManager.getPid() === null) return

    this.hotSelection?.cancel()
    this.healthMonitor?.stop()
    this.trafficMonitor?.stop()

    this.fsm.tryTransition('stopping', reason)
    this.processManager.setNextStopReason(reason)
    try {
      await this.processManager.kill(reason)
    } catch (error) {
      this.fsm.tryTransition('error', 'termination_unconfirmed')
      this.events.emit('stateChanged', { state: this.fsm.state, reason: 'termination_unconfirmed' })
      throw error
    }

    ++this.processGeneration
    this.fsm.tryTransition('idle')
    this.events.emit('stateChanged', { state: 'idle' })
  }

  async restart(reason: StopReason): Promise<void> {
    const revision = this.cancellationRevision
    const profile = this.currentProfile
    if (!profile) throw new Error('No profile to restart with')

    const state = this.fsm.state

    if (state === 'crashed') {
      this.healthMonitor?.stop()
      this.trafficMonitor?.stop()
      this.fsm.transition('reconnecting', reason)
      this.events.emit('stateChanged', { state: 'reconnecting' })
    } else if (state === 'error') {
      this.fsm.transition('idle', 'restart')
      this.events.emit('stateChanged', { state: 'idle' })
    } else if (state !== 'idle') {
      await this.stopProcess(reason)
    }

    if (revision !== this.cancellationRevision) throw new StartupCancelled()
    await this.start(profile)
  }

  async probeLatency(tag: string, testUrl: string, timeoutMs: number): Promise<number | null> {
    if (this.fsm.state !== 'running' || !this.api) return null
    return this.api.getProxyDelay(tag, testUrl, timeoutMs)
  }

  async getConnections(): Promise<import('../mihomo/MihomoApiClient').MihomoConnectionsInfo | null> {
    if (this.fsm.state !== 'running' || !this.api) return null
    try {
      return await this.api.getConnections()
    } catch {
      return null
    }
  }

  async closeConnection(id: string): Promise<void> {
    if (this.fsm.state !== 'running' || !this.api) return
    try {
      await this.api.closeConnection(id)
    } catch { /* non-fatal */ }
  }

  isSelectionUnconfirmed(): boolean {
    return this.unconfirmedGeneration === this.processGeneration
  }

  markSelectionUnconfirmed(): void {
    this.unconfirmedGeneration = this.processGeneration
  }

  private async selectHot(target: string): Promise<void> {
    const group = getSingboxSelectGroup()
    const generation = this.processGeneration
    const operation = new Startup('Selection unconfirmed')
    const write = new Startup('Selection timed out')
    this.hotSelection = operation
    // Reserve the final two seconds for readback inside the five-second IPC operation budget.
    operation.begin(5000)
    write.begin(3000)
    try {
      try {
        await operation.request(() => write.request(signal => this.api!.selectProxy(group, target, signal, true)))
      } catch {
        operation.check()
        // A snapshot of the old member cannot rule out a late write.
        const state = await operation.request(signal => this.api!.getProxyGroup(group, signal, true))
        if (state?.now !== target || !Array.isArray(state.all) ||
          !state.all.every(name => typeof name === 'string' && name.length > 0) ||
          !state.all.includes(target)) throw new Error('Selection unconfirmed')
      }
      operation.check()
      if (generation !== this.processGeneration || this.fsm.state !== 'running') throw new StartupCancelled()
    } catch {
      if (generation === this.processGeneration) this.markSelectionUnconfirmed()
      throw new Error('Selection unconfirmed')
    } finally {
      write.cancel()
      operation.finish()
      if (this.hotSelection === operation) this.hotSelection = null
    }
  }

  async updateProfile(profile: ConnectionProfile): Promise<HotReloadType> {
    this.requireInitialized()
    if (!this.currentProfile) throw new Error('Engine not started')
    if (this.fsm.state !== 'running') throw new Error(`Cannot update profile in state: ${this.fsm.state}`)

    if (this.isSelectionUnconfirmed() || this.hotSelection) throw new Error('Selection unconfirmed')
    const previousProfile = this.currentProfile
    if (connectionProfilesEqual(previousProfile, profile)) return 'none'
    const reloadType = this.classifyProfileChange(previousProfile, profile)

    try {
      switch (reloadType) {
        case 'none':
          break
        case 'hot':
          if (profile.selectedProxy) {
            const revision = this.cancellationRevision
            const generation = this.processGeneration
            await this.selectHot(profile.selectedProxy)
            if (generation !== this.processGeneration || revision !== this.cancellationRevision || this.fsm.state !== 'running') {
              if (generation === this.processGeneration) this.markSelectionUnconfirmed()
              throw new Error('Selection unconfirmed')
            }
          }
          break

        case 'reconnect':
        case 'full_restart':
          // sing-box's clash-api does not expose a clean live config swap in the
          // same way Mihomo does — easiest reliable path is full process restart.
          this.currentProfile = profile
          await this.restart('config_reload')
          break
      }
      this.currentProfile = profile
    } catch (error) {
      if (reloadType !== 'hot') this.currentProfile = previousProfile
      throw error
    }

    this.events.emit('reloadCompleted', { type: reloadType })
    return reloadType
  }

  getState(): RuntimeState {
    return this.fsm.state
  }

  getHealth(): HealthStatus {
    return this.healthMonitor?.getHealth() ?? { ...EMPTY_HEALTH }
  }

  getTraffic(): TrafficStats {
    return this.trafficMonitor?.getStats() ?? { ...EMPTY_TRAFFIC_STATS }
  }

  on<K extends EngineEventName>(event: K, handler: EngineEventHandler<K>): Unsubscribe {
    return this.events.on(event, handler)
  }

  async dispose(): Promise<void> {
    this.shutdowns++
    try {
      this.cancelStartup('stop')
      this.healthMonitor?.stop()
      this.trafficMonitor?.stop()
      await this.stopProcess('intentional')
      ++this.processGeneration
      this.events.removeAll()
      this.fsm.forceReset()
      this._engineVersion = null
      this.currentProfile = null
    } finally {
      this.shutdowns--
    }
  }

  private configPath(): string {
    return path.join(this.initConfig!.workingDir, CONFIG_FILENAME)
  }

  private async writeConfig(profile: ConnectionProfile): Promise<void> {
    const json = generateSingboxConfig({
      subscriptionYaml: profile.subscriptionYaml,
      ...(profile.selectedProxy !== undefined ? { selectedProxy: profile.selectedProxy } : {}),
      vpnMode: profile.vpnMode,
      settings: profile.generatorSettings,
      apiPort: this.initConfig!.apiPort,
      apiSecret: this.initConfig!.apiSecret,
      ...(profile.dnsProfile !== undefined ? { dnsProfile: profile.dnsProfile } : {}),
      ...(profile.routingPolicy !== undefined ? { routingPolicy: profile.routingPolicy } : {}),
      ...(this.initConfig!.rulesDir ? { rulesDir: this.initConfig!.rulesDir } : {}),
      ...(profile.utlsFingerprint !== undefined ? { utlsFingerprint: profile.utlsFingerprint } : {}),
    })
    await fs.mkdir(this.initConfig!.workingDir, { recursive: true })
    await fs.writeFile(this.configPath(), json, 'utf-8')

    console.log(`[SingboxEngine] config written to: ${this.configPath()}`)
  }

  private onProcessExit(reason: StopReason, code: number | null): void {
    const state = this.fsm.state

    this.events.emit('stopped', { reason, exitCode: code })

    if (state === 'stopping') return

    this.healthMonitor?.stop()
    this.trafficMonitor?.stop()

    if (this.fsm.tryTransition('crashed', reason)) {
      this.events.emit('stateChanged', { state: 'crashed' })
    }
  }

  private classifyProfileChange(prev: ConnectionProfile, next: ConnectionProfile): HotReloadType {
    const ps = prev.generatorSettings
    const ns = next.generatorSettings

    if (ps.tunEnabled !== ns.tunEnabled || ps.mixedPort !== ns.mixedPort || ps.tunStack !== ns.tunStack) {
      return 'full_restart'
    }

    if (
      prev.vpnMode === next.vpnMode &&
      prev.subscriptionYaml === next.subscriptionYaml &&
      JSON.stringify(prev.dnsProfile) === JSON.stringify(next.dnsProfile) &&
      JSON.stringify(prev.routingPolicy) === JSON.stringify(next.routingPolicy) &&
      JSON.stringify(ps.splitTunnelProcesses) === JSON.stringify(ns.splitTunnelProcesses)
    ) {
      return 'hot'
    }

    return 'reconnect'
  }

  private requireInitialized(): void {
    if (!this.initConfig || !this.api) throw new Error('SingboxEngine not initialized — call initialize() first')
  }
}
