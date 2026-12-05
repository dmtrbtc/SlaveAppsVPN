import { useEffect } from 'react'
import type { VpnHealthPayload } from '@shared/ipc/types'
import { vpnApi } from '../lib/api'
import { IS_MOBILE } from '../lib/platform'
import { isAppVisible } from '../android/app-visibility'
import {
  useVpnStore,
  selectConnectionState,
  selectSelectedProxy,
  AUTO_GROUP,
} from '../stores/vpn.store'

const PROBE_INTERVAL_MS = 15000
const PROBE_TARGETS = ['https://www.gstatic.com/generate_204', 'https://www.cloudflare.com/cdn-cgi/trace']
// Require this many consecutive url-test failures before reporting "no internet",
// so a single transient blip doesn't flip the badge to red.
const FAIL_THRESHOLD = 2

function makeHealth(ok: boolean, trafficActive: boolean): VpnHealthPayload {
  return {
    processAlive: true,      // the foreground service is up (we're "connected")
    apiResponding: ok,       // the url-test round-tripped through the mihomo core
    connectivityOk: ok,      // the proxy reached the test URL through the tunnel
    dnsOk: ok,               // a successful url-test implies name resolution worked
    tunAvailable: true,      // the TUN interface is established while connected
    trafficActive,           // real bytes are flowing (from the traffic stats)
    checkedAt: Date.now(),
  }
}

/**
 * Android has no native health events (onVpnHealth is a no-op there), so the
 * connection-quality badge would otherwise show a fabricated "good". This hook
 * synthesizes REAL health while connected on Android by periodically url-testing
 * the active node THROUGH the tunnel (mihomo testDelay) — a genuine end-to-end
 * liveness probe. It's read-only: it drives the badge, it never reconnects.
 *
 * No-op on Windows (real native health is used) and while disconnected.
 */
export function useAndroidConnectionHealth(): void {
  const state = useVpnStore(selectConnectionState)
  const activeProxy = useVpnStore(s => s.activeProxy)
  const selectedProxy = useVpnStore(selectSelectedProxy)
  const setHealth = useVpnStore(s => s.setHealth)
  const revision = useVpnStore(s => s.healthCheckRevision)
  const connectedAt = useVpnStore(s => s.status.connectedAt)

  useEffect(() => {
    if (!IS_MOBILE) return
    if (state !== 'connected') {
      setHealth(null)
      return
    }

    setHealth(null)
    let cancelled = false
    let fails = 0
    let running = false
    let verified = false
    // Prefer the real leaf node; fall back to the selected target / the Auto group.
    const target = activeProxy || selectedProxy || AUTO_GROUP

    const probe = async (): Promise<void> => {
      // The probe is a real HTTPS round-trip through the tunnel — it wakes the
      // modem. Only run it while the app is on screen; the badge is invisible
      // anyway when backgrounded (battery drain).
      if (running || !isAppVisible()) return
      running = true
      const t = useVpnStore.getState().traffic
      const trafficActive = t.downloadSpeedBps + t.uploadSpeedBps > 0
      try {
        for (const url of PROBE_TARGETS) {
          const res = await vpnApi.testDelay({ name: target, url, timeout: 4500 }).catch(() => null)
          if (cancelled) return
          if (res && res.delay > 0 && res.delay < 65535) {
            verified = true
            fails = 0
            setHealth(makeHealth(true, trafficActive))
            return
          }
        }
        fails += 1
        if (!verified || fails >= FAIL_THRESHOLD) setHealth(makeHealth(false, trafficActive))
      } finally {
        running = false
      }
    }

    void probe()
    const id = setInterval(() => void probe(), PROBE_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [state, activeProxy, selectedProxy, connectedAt, revision, setHealth])
}
