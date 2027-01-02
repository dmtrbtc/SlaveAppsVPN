import type { VPNMode } from '@slave-vpn/shared'
import type { ModeAuthority, WindowsVpnStatus, VPNConnectivityInfo, ProxyEntry, ActiveConnectionsSnapshot } from '../../shared/ipc/types'
import type { ConfigUpdateReason } from './impl/RuntimeServiceImpl'

export type ProxySelectionOutcome = 'applied' | 'auto' | 'superseded'

export interface RuntimeService {
  connect(): Promise<void>
  disconnect(): Promise<void>
  getStatus(): WindowsVpnStatus
  getState(): string
  setMode(mode: VPNMode, requestId?: string, onAdmit?: (owner: ModeAuthority) => void): Promise<void>
  getEngineVersion(): string | null
  getConnectivity(): Promise<VPNConnectivityInfo | null>
  probeProxyLatency(tag: string, testUrl: string, timeoutMs: number): Promise<number | null>
  setSelectedProxy(proxyName: string): Promise<ProxySelectionOutcome>
  getProxyList(): Promise<ProxyEntry[]>
  getConnections(): Promise<ActiveConnectionsSnapshot | null>
  closeConnection(id: string): Promise<void>
  notifySubscriptionsChanged(reason?: ConfigUpdateReason): Promise<void>
  dispose(): Promise<void>
}
