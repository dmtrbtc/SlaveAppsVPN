import { Startup, StartupCancelled } from '../engine/Startup'
import fs from 'fs/promises'
import path from 'path'
import { VPN, EMPTY_TRAFFIC_STATS } from '@slave-vpn/shared'
import { buildXrayFinalMaskSidecar, generateMihomoConfig, getSelectGroupName, parseProxiesFromYaml,
  XRAY_FINALMASK_OUTBOUND, type ParsedProxy } from '@slave-vpn/config'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { FinalMaskSidecarProcess } from '../xray/FinalMaskSidecarProcess'
import { RuntimeStateMachine } from '../state/RuntimeStateMachine'
import { EngineEventBus } from '../engine/EngineEvents'
import type { EngineEventName, EngineEventHandler, Unsubscribe } from '../engine/EngineEvents'
import type { VPNEngine, EngineInitConfig, ConnectionProfile } from '../engine/VPNEngine.interface'
import { EMPTY_HEALTH, type RuntimeState, type HealthStatus, type StopReason, type HotReloadType } from '../state/RuntimeState'
import type { TrafficStats } from '@slave-vpn/shared'
import { ProcessManager } from './ProcessManager'
import { isGeoSiteDatValid, readGeoSiteCategories, mergeGeoSiteDat } from './geositeCategories'
import { MihomoApiClient } from './MihomoApiClient'
import { HealthMonitor } from './HealthMonitor'
import { TrafficMonitor } from './TrafficMonitor'
import { connectionProfilesEqual } from '../profile/ConnectionProfileFingerprint'

const API_READY_TIMEOUT_MS = 15_000

export class MihomoEngine implements VPNEngine {
  readonly engineType = 'mihomo' as const

  private startup: Startup | null = null
  private processGeneration = 0
  private cancellationRevision = 0
  private _engineVersion: string | null = null
  private readonly fsm = new RuntimeStateMachine()
  private readonly events = new EngineEventBus()
  private readonly processManager = new ProcessManager(this.events)
  private sidecarStart: Promise<void> | null = null
  private sidecarDrain: Promise<void> | null = null
  private shutdowns = 0
  private readonly finalMaskSidecars: FinalMaskSidecarProcess[] = []
  private readonly finalMaskProxies = new Map<string, ParsedProxy>()

  private initConfig: EngineInitConfig | null = null
  private currentProfile: ConnectionProfile | null = null
  private api: MihomoApiClient | null = null
  private healthMonitor: HealthMonitor | null = null
  private trafficMonitor: TrafficMonitor | null = null

  get engineVersion(): string | null {
    return this._engineVersion
  }

  async initialize(config: EngineInitConfig): Promise<void> {
    if (this.initConfig) throw new Error('MihomoEngine already initialized')
    this.initConfig = config
    this.api = new MihomoApiClient(config.apiPort, config.apiSecret)
    this.healthMonitor = new HealthMonitor(
      () => this.processManager.isRunning(),
      this.api,
      this.events,
      VPN.HEALTH_CHECK_INTERVAL_MS
    )
    this.trafficMonitor = new TrafficMonitor(this.api, this.events)
  }

  async start(profile: ConnectionProfile, allowUnavailableSelection = true): Promise<void> {
    this.requireInitialized()
    const state = this.fsm.state
    if (state !== 'idle' && state !== 'error' && state !== 'reconnecting') {
      throw new Error(`Cannot start engine in state: ${state}`)
    }

    if (this.shutdowns) throw new Error('Engine shutdown in progress')
    if (this.startup) throw new Error('Connection already in progress')
    const startup = new Startup('Mihomo API did not become ready within timeout')
    this.startup = startup
    try {
      await this.startOwned(profile, startup, allowUnavailableSelection)
    } finally {
      startup.finish()
      if (this.startup === startup) this.startup = null
    }
  }

  cancelStartup(reason: 'stop' | 'replace'): void {
    ++this.cancellationRevision
    this.startup?.cancel()
    // A queued or direct stop owns cleanup. A replacement needs the old
    // startup to finish its own cleanup before the next start can run.
    if (reason === 'stop') this.startup = null
  }

  private async startOwned(profile: ConnectionProfile, startup: Startup, allowUnavailableSelection: boolean): Promise<void> {
    const state = this.fsm.state
    // A failed termination can leave the old process alive even in error state.
    // Confirm its exit before touching its config or starting a replacement.
    if (this.processManager.getPid() !== null) {
      await this.processManager.kill('intentional')
      startup.check()
    }
    await this.stopFinalMaskSidecars()
    startup.check()

    // Error is a terminal state — reset to idle before transitioning to starting
    if (state === 'error') {
      this.fsm.transition('idle', 'error_reset')
      this.events.emit('stateChanged', { state: 'idle' })
    }

    this.fsm.transition('starting')
    this.events.emit('stateChanged', { state: 'starting' })
    this.currentProfile = profile

    try {
      // Publish the acquisition before it can yield a child to a concurrent stop.
      const pending = Promise.resolve().then(() => {
        startup.check()
        return this.startFinalMaskSidecars(profile, startup)
      })
      this.sidecarStart = pending
      try {
        await pending
      } finally {
        if (this.sidecarStart === pending) this.sidecarStart = null
      }
      startup.check()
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
        try {
          await startup.request(signal => this.api!.selectProxy(getSelectGroupName(), target, signal))
        } catch (error) {
          startup.check()
          if (!allowUnavailableSelection) throw error
          // A persisted manual target can disappear after a subscription refresh.
          // Fall back only with positive API evidence, never on a transport error
          // or a failed selection of a target which still exists.
          const group = await startup.request(signal => this.api!.getProxyGroup(getSelectGroupName(), signal)).catch(() => null)
          startup.check()
          if (!group || !Array.isArray(group.all) || group.all.includes(target) ||
              !group.all.includes('SLAVE-AUTO')) throw error
          await startup.request(signal => this.api!.selectProxy(getSelectGroupName(), 'SLAVE-AUTO', signal))
          // start() owns this RuntimeManager snapshot. Record what Mihomo
          // actually accepted so later refresh/rollback decisions use the
          // applied profile rather than the unavailable persisted target.
          profile.selectedProxy = 'SLAVE-AUTO'
          this.events.emit('logLine', { level: 'warn',
            message: 'runtime.saved_proxy_unavailable: saved server is absent; connected using AUTO' })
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
      this.healthMonitor?.stop()
      this.trafficMonitor?.stop()
      await this.processManager.kill('intentional').catch(() => undefined)
      await this.stopFinalMaskSidecars().catch(() => undefined)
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
    if (this.fsm.state === 'idle') return

    this.healthMonitor?.stop()
    this.trafficMonitor?.stop()

    this.fsm.tryTransition('stopping', reason)
    this.events.emit('stateChanged', { state: this.fsm.state })
    this.processManager.setNextStopReason(reason)
    try {
      await this.processManager.kill(reason)
      await this.stopFinalMaskSidecars()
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
      // Process already dead — transition through reconnecting before starting
      this.healthMonitor?.stop()
      this.trafficMonitor?.stop()
      this.fsm.transition('reconnecting', reason)
      this.events.emit('stateChanged', { state: 'reconnecting' })
    } else if (state === 'error') {
      // Error is a terminal state; reset to idle so start() can proceed
      this.fsm.transition('idle', 'restart')
      this.events.emit('stateChanged', { state: 'idle' })
    } else if (state !== 'idle') {
      await this.stopProcess(reason)
    }

    if (revision !== this.cancellationRevision) throw new StartupCancelled()
    await this.start(profile, reason !== 'config_reload')
  }

  async probeLatency(tag: string, testUrl: string, timeoutMs: number): Promise<number | null> {
    if (this.fsm.state !== 'running' || !this.api) return null
    return this.api.getProxyDelay(tag, testUrl, timeoutMs)
  }

  async getConnections(): Promise<import('./MihomoApiClient').MihomoConnectionsInfo | null> {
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
    } catch {
      // non-fatal
    }
  }

  async updateProfile(profile: ConnectionProfile): Promise<HotReloadType> {
    this.requireInitialized()
    if (!this.currentProfile) throw new Error('Engine not started')
    if (this.fsm.state !== 'running') throw new Error(`Cannot update profile in state: ${this.fsm.state}`)

    const previousProfile = this.currentProfile
    if (connectionProfilesEqual(previousProfile, profile)) return 'none'
    const reloadType = this.classifyProfileChange(previousProfile, profile)

    try {
      switch (reloadType) {
        case 'none':
          break
        case 'hot':
          if (profile.selectedProxy) {
            try {
              await this.api!.selectProxy(getSelectGroupName(), profile.selectedProxy)
              // Selector changes affect only new sockets. Close the old node's
              // long-lived HTTP/2, QUIC and push sessions after the new target
              // is active so the visible selection and actual egress converge.
              await this.api!.closeAllConnections()
            } catch (error) {
              await this.recoverProfile(previousProfile)
              throw error
            }
          }
          break

        case 'reconnect': {
          // Refuse to mutate when the recovery artifact cannot be read.
          const previousConfig = await fs.readFile(this.configPath(), 'utf-8')
          try {
            await this.writeConfig(profile)
            await this.api!.reloadConfig(this.configPath())
            if (profile.selectedProxy) {
              await this.api!.selectProxy(getSelectGroupName(), profile.selectedProxy)
            }
            // Select first, close second. Closing before selection creates a
            // race where applications reopen through the config's default.
            await this.api!.closeAllConnections()
          } catch (error) {
            await this.recoverProfile(previousProfile, previousConfig)
            throw error
          }
          break
        }

        case 'full_restart': {
          const revision = this.cancellationRevision
          this.currentProfile = profile
          try {
            await this.restart('config_reload')
          } catch (error) {
            if (revision !== this.cancellationRevision) throw new StartupCancelled()
            try {
              await this.stopProcess('config_reload')
              if (revision !== this.cancellationRevision) throw new StartupCancelled()
              await this.start(previousProfile, false)
            } catch (recoveryError) {
              if (recoveryError instanceof StartupCancelled) throw recoveryError
              await this.failRecovery()
              throw new Error('Profile update and restart recovery failed')
            }
            throw error
          }
          break
        }
      }
      this.currentProfile = profile
    } catch (error) {
      this.currentProfile = previousProfile
      throw error
    }

    this.events.emit('reloadCompleted', { type: reloadType })
    return reloadType
  }

  getState(): RuntimeState {
    return this.fsm.state
  }

  private async recoverProfile(profile: ConnectionProfile, config?: string): Promise<void> {
    try {
      if (config !== undefined) {
        await fs.writeFile(this.configPath(), config, 'utf-8')
        await this.api!.reloadConfig(this.configPath())
      }
      // With no explicit previous target, only reloading its config restores
      // the default selection after an ambiguous API failure.
      if (profile.selectedProxy) {
        await this.api!.selectProxy(getSelectGroupName(), profile.selectedProxy)
      } else if (config === undefined) {
        await this.api!.reloadConfig(this.configPath())
      }
      // Recovery is not complete while sockets opened through the rejected
      // candidate remain alive. Reconnect them through the restored target.
      await this.api!.closeAllConnections()
    } catch {
      await this.failRecovery()
      throw new Error('Profile update and rollback failed')
    }
  }

  private async failRecovery(): Promise<void> {
    this.healthMonitor?.stop()
    this.trafficMonitor?.stop()
    this.fsm.tryTransition('stopping', 'rollback_failed')
    try {
      await this.processManager.kill('intentional')
      await this.stopFinalMaskSidecars()
    } finally {
      this.fsm.tryTransition('error', 'rollback_failed')
      this.events.emit('stateChanged', { state: this.fsm.state })
    }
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
      await this.processManager.kill('intentional').catch(() => undefined)
      await this.stopFinalMaskSidecars()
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
    return path.join(this.initConfig!.workingDir, 'config.yaml')
  }

  // mihomo reads geoip.dat/geosite.dat from its working dir (`-d`). It CANNOT
  // load them from a `file://` geox-url (its downloader only speaks http/https),
  // so we physically copy the geo databases from the bundled/overlay rules dir
  // into the working dir before launch. Without this, a GEOIP/GEOSITE rule makes
  // mihomo try to "download" the dat from the file:// URL and fatal at parse.
  // Copy only when the destination is missing or older than the source, so an
  // auto-updated overlay propagates but we don't re-copy ~20 MB every connect.
  private async syncGeoFiles(): Promise<void> {
    const rulesDir = this.initConfig!.rulesDir
    if (!rulesDir) return
    const workingDir = this.initConfig!.workingDir

    // geoip.dat — plain copy (size + mtime guard).
    await this.copyGeoFileIfStale(
      this.initConfig!.geoIpPath ?? path.join(rulesDir, 'geoip.dat'),
      path.join(workingDir, 'geoip.dat'),
    )

    // geosite.dat — merge any extra dats (e.g. geosite-runetfreedom.dat carrying
    // `ru-blocked`) into the single geosite.dat mihomo loads. Without the merge,
    // the runetfreedom-bypass scenario's GEOSITE rules reference categories that
    // aren't in the base MetaCubeX geosite.dat, so the safety-net filter drops
    // them and RKN-blocked sites stop being routed through the proxy.
    await this.syncGeoSiteWithMerge(
      this.initConfig!.geoSitePath ?? path.join(rulesDir, 'geosite.dat'),
      workingDir,
    )
  }

  private async copyGeoFileIfStale(src: string, dst: string): Promise<void> {
    try {
      const [srcStat, dstStat] = await Promise.all([
        fs.stat(src),
        fs.stat(dst).catch(() => null),
      ])
      if (dstStat && dstStat.size === srcStat.size && dstStat.mtimeMs >= srcStat.mtimeMs) {
        return // up to date
      }
      await fs.copyFile(src, dst)
      console.log(`[MihomoEngine] geo synced: ${path.basename(src)} (${srcStat.size} bytes) -> ${dst}`)
    } catch (err) {
      // Source missing or copy failed — log and continue; mihomo will fall back
      // to its built-in geox-url if the rule genuinely needs the file.
      console.warn(`[MihomoEngine] geo sync skipped for ${path.basename(src)}:`, err instanceof Error ? err.message : err)
    }
  }

  private async syncGeoSiteWithMerge(src: string, workingDir: string): Promise<void> {
    const dst = path.join(workingDir, 'geosite.dat')
    const extraPaths = this.initConfig!.mergeGeoSiteDats ?? []
    try {
      const baseBuf = await fs.readFile(src)
      if (!isGeoSiteDatValid(baseBuf)) {
        throw new Error(`invalid or truncated base geosite.dat: ${src}`)
      }
      const extraBufs: Buffer[] = []
      for (const p of extraPaths) {
        try {
          extraBufs.push(await fs.readFile(p))
        } catch {
          // Missing/partial overlay — skip this extra dat (merge stays a superset
          // of the base, never less).
        }
      }
      const merged = extraBufs.length > 0 ? mergeGeoSiteDat(baseBuf, extraBufs) : baseBuf
      // Equal size does not imply equal content: an upstream rebuild can replace
      // domains without changing the byte count. Compare bytes before skipping.
      const current = await fs.readFile(dst).catch(() => null)
      if (current?.equals(merged)) return

      // Write beside the destination and rename only after the complete buffer
      // has been written, so a crash cannot leave mihomo with a truncated file.
      const tmp = `${dst}.${process.pid}.${Date.now()}.tmp`
      try {
        await fs.writeFile(tmp, merged)
        await fs.rename(tmp, dst)
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => undefined)
      }
      console.log(`[MihomoEngine] geosite synced: ${merged.length} bytes (base ${baseBuf.length} + ${extraBufs.length} extra) -> ${dst}`)
    } catch (err) {
      console.warn(`[MihomoEngine] geosite sync skipped:`, err instanceof Error ? err.message : err)
    }
  }

  private async writeConfig(profile: ConnectionProfile): Promise<void> {
    // Geo files must be in place BEFORE we read available categories and BEFORE
    // mihomo launches, so sync them first.
    await fs.mkdir(this.initConfig!.workingDir, { recursive: true })
    await this.syncGeoFiles()

    // Read the geosite categories actually present so the generator can drop
    // rules for unknown ones (mihomo fatals on an unknown GEOSITE category).
    const geositePath = path.join(this.initConfig!.workingDir, 'geosite.dat')
    const availableGeoSites = [...readGeoSiteCategories(geositePath)]
    if (availableGeoSites.length > 0) {
      console.log(`[MihomoEngine] geosite categories available: ${availableGeoSites.length}`)
    }

    const mldsa65Sanitized: Array<{ name: string; length: number }> = []
    const yaml = generateMihomoConfig({
      subscriptionYaml: profile.subscriptionYaml,
      ...(profile.selectedProxy !== undefined ? { selectedProxy: profile.selectedProxy } : {}),
      vpnMode: profile.vpnMode,
      settings: profile.generatorSettings,
      apiPort: this.initConfig!.apiPort,
      apiSecret: this.initConfig!.apiSecret,
      finalMaskProxies: this.finalMaskProxies,
      ...(this.initConfig!.xraySidecarBinaryPath ? { xraySidecarProcessPath: this.initConfig!.xraySidecarBinaryPath } : {}),
      ...(profile.dnsProfile !== undefined ? { dnsProfile: profile.dnsProfile } : {}),
      ...(profile.routingPolicy !== undefined ? { routingPolicy: profile.routingPolicy } : {}),
      ...(this.initConfig!.rulesDir ? { rulesDir: this.initConfig!.rulesDir } : {}),
      ...(availableGeoSites.length > 0 ? { availableGeoSites } : {}),
      ...(profile.utlsFingerprint !== undefined ? { utlsFingerprint: profile.utlsFingerprint } : {}),
      ...(profile.nodeFingerprints ? { nodeFingerprints: profile.nodeFingerprints } : {}),
      onMldsa65Sanitized: (nodes) => { mldsa65Sanitized.push(...nodes) },
    })
    await fs.writeFile(this.configPath(), yaml, 'utf-8')
    if (mldsa65Sanitized.length > 0) {
      this.events.emit('mldsa65Sanitized', { nodes: mldsa65Sanitized })
    }

    // Do not log config contents: subscription credentials and proxy identities
    // can be present even when the API secret itself is obfuscated.
    console.log(`[MihomoEngine] config written to: ${this.configPath()}`)
  }

  private onProcessExit(reason: StopReason, code: number | null): void {
    const state = this.fsm.state

    this.events.emit('stopped', { reason, exitCode: code })

    if (state === 'stopping') {
      // stop() is in control and will handle the state transition
      return
    }

    // Unexpected exit — clean up monitors and transition to crashed
    this.healthMonitor?.stop()
    this.trafficMonitor?.stop()
    void this.stopFinalMaskSidecars().catch(() => undefined)

    if (this.fsm.tryTransition('crashed', reason)) {
      this.events.emit('stateChanged', { state: 'crashed' })
    }
  }

  private classifyProfileChange(prev: ConnectionProfile, next: ConnectionProfile): HotReloadType {
    const ps = prev.generatorSettings
    const ns = next.generatorSettings

    if (ps.tunEnabled !== ns.tunEnabled || ps.mixedPort !== ns.mixedPort) {
      return 'full_restart'
    }

    // tun stack swap requires full restart — driver-level reinit
    if (ps.tunStack !== ns.tunStack) {
      return 'full_restart'
    }

    if (next.selectedProxy && connectionProfilesEqual({ ...prev, selectedProxy: next.selectedProxy }, next)) {
      return 'hot'
    }
    if (this.finalMaskSidecars.length > 0 || (this.initConfig?.xraySidecarBinaryPath &&
        parseProxiesFromYaml(next.subscriptionYaml).some(proxy => XRAY_FINALMASK_OUTBOUND in proxy.extra))) {
      return 'full_restart'
    }

    return 'reconnect'
  }

  private async startFinalMaskSidecars(profile: ConnectionProfile, startup: Startup): Promise<void> {
    const binaryPath = this.initConfig?.xraySidecarBinaryPath
    if (!binaryPath) return
    for (const proxy of parseProxiesFromYaml(profile.subscriptionYaml)) {
      const outbound = proxy.extra[XRAY_FINALMASK_OUTBOUND]
      if (!outbound || typeof outbound !== 'object' || Array.isArray(outbound)) continue
      const listener = { port: await allocateLoopbackPort(), username: 'slave',
        password: randomBytes(24).toString('base64url') }
      startup.check()
      const { xrayConfig, mihomoProxy } = buildXrayFinalMaskSidecar({
        name: proxy.name, server: proxy.server, port: proxy.port,
        userId: String(proxy.extra.uuid ?? ''), transport: 'tcp',
        outbound: outbound as Record<string, unknown>,
      }, listener)
      const child = new FinalMaskSidecarProcess()
      // Keep ownership even if a partial start cannot confirm its own cleanup.
      this.finalMaskSidecars.push(child)
      await child.start(binaryPath, xrayConfig, listener)
      startup.check()
      this.finalMaskProxies.set(proxy.name, { ...mihomoProxy, name: proxy.name, type: 'socks5' })
    }
  }

  private stopFinalMaskSidecars(): Promise<void> {
    if (this.sidecarDrain) return this.sidecarDrain
    const drain = this.drainFinalMaskSidecars().finally(() => {
      if (this.sidecarDrain === drain) this.sidecarDrain = null
    })
    this.sidecarDrain = drain
    return drain
  }

  private async drainFinalMaskSidecars(): Promise<void> {
    // startOwned reports the acquisition error. Shutdown must still join and
    // terminate every acquired child before another generation can start.
    if (this.sidecarStart) await this.sidecarStart.catch(() => undefined)
    const children = [...this.finalMaskSidecars]
    this.finalMaskProxies.clear()
    const results = await Promise.allSettled(children.map(async child => {
      await child.stop()
      const index = this.finalMaskSidecars.indexOf(child)
      if (index >= 0) this.finalMaskSidecars.splice(index, 1)
    }))
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }

  private requireInitialized(): void {
    if (!this.initConfig || !this.api) throw new Error('MihomoEngine not initialized — call initialize() first')
  }
}

function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(error => {
        if (error || !address || typeof address === 'string') reject(error ?? new Error('No loopback port'))
        else resolve(address.port)
      })
    })
  })
}
