import type { SettingsStore } from '@slave-vpn/core'
import { NodeBalancer } from '@slave-vpn/runtime'
import type { BalancerMode, LatencyProber } from '@slave-vpn/runtime'
import type { BalancerState } from '../../shared/ipc/types'
import { IpcChannel } from '../../shared/ipc/channels'
import { sendToRenderer } from '../window'
import { getLogger } from '../logger'

// Minimal NodeProber shim — uses MihomoApiClient via HTTP
class ApiProber {
  constructor(private apiPort: number, private apiSecret: string) {}

  async probe(proxyName: string, _url: string, timeoutMs: number, signal?: AbortSignal): Promise<number | null> {
    const timeout = AbortSignal.timeout(timeoutMs + 1000)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      const url = `http://127.0.0.1:${this.apiPort}/proxies/${encodeURIComponent(proxyName)}/delay?url=http%3A%2F%2Fwww.gstatic.com%2Fgenerate_204&timeout=${timeoutMs}`
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${this.apiSecret}` },
        signal: combined,
      })
      if (!res.ok) return null
      const data = await res.json() as { delay?: number }
      combined.throwIfAborted()
      return data.delay ?? null
    } catch {
      return null
    }
  }
}

type Snapshot = { names: string[]; revision: string; applied: boolean }
type Source = Snapshot | string[] | null
type Request = {
  deadline: number
  resolve: (accepted: boolean) => void
  timer: ReturnType<typeof setTimeout>
}

export class NodeBalancerService {
  private generation = 0
  private membership = 0
  private balancer: NodeBalancer | null = null
  private snapshot: Snapshot | null = null
  private provider: (() => Promise<Source>) | null = null
  private cached: (() => Source) | null = null
  private active = false
  private request: Request | null = null
  private running = false

  constructor(
    private readonly apiPort: number,
    private readonly apiSecret: string,
  ) {}

  configure(proxyNames: string[]): void {
    this.provider = null
    this.cached = null
    this.invalidateMembership()
    this.accept(proxyNames)
    if (this.running) void this.measure()
  }

  setProxyNamesProvider(provider: () => Promise<Source>, cached?: () => Source): void {
    this.provider = provider
    this.cached = cached ?? null
    this.invalidateMembership()
  }

  invalidateMembership(): void {
    this.finish(false)
    this.replace(null)
  }

  private replace(snapshot: Snapshot | null): void {
    this.membership++
    this.snapshot = snapshot
    if (this.running) this.arm()
    else this.balancer?.stop()
    if (this.balancer) this.emitState()
  }

  private accept(source: Source): void {
    const next = Array.isArray(source) ? { names: source, revision: 'explicit', applied: true } : source
    if (!next || !Array.isArray(next.names) || !next.names.every(n => typeof n === 'string' && n.trim()) ||
        typeof next.revision !== 'string' || !next.revision || typeof next.applied !== 'boolean') {
      if (this.snapshot) this.replace(null)
      return
    }
    const names = [...new Set(next.names)]
    const old = this.snapshot
    if (old && old.revision === next.revision && old.applied === next.applied &&
        names.length === old.names.length && names.every((n, i) => n === old.names[i])) return
    this.replace({ ...next, names })
  }

  refreshCached(): void {
    if (!this.running || !this.cached || this.request) return
    try { this.accept(this.cached()) } catch { this.accept(null) }
    void this.measure()
  }

  private arm(): void {
    this.balancer!.start([], () => {
      if (this.request) return
      if (this.cached) this.refreshCached()
      else void this.measure()
    })
  }

  private finish(accepted: boolean): void {
    const request = this.request
    if (!request) return
    this.request = null
    clearTimeout(request.timer)
    request.resolve(accepted)
  }

  private refresh(): Promise<boolean> {
    if (!this.provider) return Promise.resolve(true)
    this.finish(false)
    return new Promise(resolve => {
      const request: Request = {
        resolve, deadline: performance.now() + 15_000,
        timer: setTimeout(() => {
          if (this.request === request) this.invalidateMembership()
        }, 15_000),
      }
      this.request = request
      void this.drain()
    })
  }

  private async drain(): Promise<void> {
    if (this.active) return
    this.active = true
    try {
      while (this.request && this.provider) {
        const request = this.request
        if (performance.now() >= request.deadline) {
          this.invalidateMembership()
          continue
        }
        let source: Source = null
        try { source = await this.provider() } catch {
          if (request === this.request && performance.now() < request.deadline) {
            getLogger().warn('Balancer membership unavailable')
          }
        }
        if (request !== this.request) continue
        if (performance.now() >= request.deadline) {
          this.invalidateMembership()
          continue
        }
        this.accept(source)
        if (request === this.request) this.finish(true)
      }
    } finally {
      this.active = false
    }
  }

  private async measure(): Promise<void> {
    const snapshot = this.snapshot
    if (!snapshot?.applied || !snapshot.names.length) return
    await this.balancer!.probeAll(snapshot.names)
  }

  async setEnabled(
    enabled: boolean,
    settings?: Pick<SettingsStore, 'patch'>,
  ): Promise<{ isCurrent: () => boolean }> {
    if (!this.balancer) this.initBalancer()
    this.stop()
    const generation = this.generation
    const operation = { isCurrent: () => generation === this.generation }
    this.balancer!.configure({ enabled })
    if (enabled) {
      this.running = true
      this.arm()
      if (this.provider) this.emitState()
      if (!operation.isCurrent()) return operation
      const accepted = await this.refresh()
      if (!operation.isCurrent()) return operation
      if (accepted) void this.measure()
    }
    this.emitState()
    // patch publishes synchronously and queues snapshots in order. Check ownership
    // before submitting, then let the caller check again at acknowledgement.
    if (settings && operation.isCurrent()) {
      try {
        await settings.patch({ balancerEnabled: enabled })
      } catch (error) {
        if (operation.isCurrent()) throw error
      }
    }
    return operation
  }

  async setMode(mode: BalancerMode): Promise<void> {
    if (!this.balancer) this.initBalancer()
    this.balancer!.configure({ mode })
    this.emitState()
  }

  async probeAll(): Promise<void> {
    if (!this.balancer) this.initBalancer()
    const generation = this.generation
    if (!await this.refresh() || generation !== this.generation) return
    const membership = this.membership
    await this.measure()
    if (generation === this.generation && membership === this.membership) this.emitState()
  }

  getMembership() {
    return {
      revision: this.membership,
      desired: !this.snapshot ? 'unknown' : this.snapshot.names.length ? 'known' : 'empty',
      profile: this.snapshot?.applied ? 'matched' : 'unknown',
      native: 'unknown',
    } as const
  }

  getState(): BalancerState {
    if (!this.balancer) {
      return {
        enabled: false,
        mode: 'balanced',
        currentBest: null,
        lastRebalanceAt: null,
        probeIntervalMs: 60_000,
        nodes: [],
      }
    }
    return this.balancer.getState()
  }

  private initBalancer(): void {
    const proberShim: LatencyProber = new ApiProber(this.apiPort, this.apiSecret)
    this.balancer = new NodeBalancer(proberShim, null)
    this.balancer.onSelect(() => {
      // Ranking does not change the runtime selector.
      getLogger().info('Balancer recommendation updated')
      this.emitState()
    }, () => this.emitState())
  }

  private emitState(): void {
    sendToRenderer(IpcChannel.EVENT_BALANCER_STATE, this.getState())
  }

  stop(): void {
    ++this.generation
    this.running = false
    this.finish(false)
    if (this.provider) this.snapshot = null
    this.balancer?.stop()
  }
}

let _instance: NodeBalancerService | null = null

export function getNodeBalancerService(apiPort: number, apiSecret: string): NodeBalancerService {
  if (!_instance) {
    _instance = new NodeBalancerService(apiPort, apiSecret)
  }
  return _instance
}
