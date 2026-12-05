package com.slavevpn.plugin

import android.net.Network
import android.os.ParcelFileDescriptor
import android.util.Log
import com.slavevpn.clash.clashbox.Clashbox
import com.slavevpn.clash.clashbox.LogHandler
import com.slavevpn.clash.clashbox.Protector
import com.slavevpn.clash.clashbox.ProbeResultHandler

/**
 * Thin Kotlin wrapper around the mihomo (Clash.Meta) core via gomobile bindings
 * (com.slavevpn.clash.clashbox.*). Replaces the sing-box libbox bridge — mihomo
 * supports VLESS Encryption (ML-KEM-768 / X25519), which sing-box libbox does not.
 *
 * Lifecycle:
 *   ClashBridge.setup(homeDir)                  — once on app start
 *   ClashBridge.start(configYaml, protect, log) — every "connect"
 *   ClashBridge.stop()                          — every "disconnect"
 *
 * The TUN file descriptor is handed to mihomo via the clash config field
 * `tun.file-descriptor` (injected by SlaveVpnService before calling start).
 * Outbound sockets the core dials to the proxy server are kept out of the TUN
 * via the Protector callback -> VpnService.protect(fd).
 *
 * All native calls block; invoke start/stop from a worker thread.
 */
object ClashBridge {
    private const val TAG = "ClashBridge"

    @Volatile private var running = false
    private val selectionState = ProxySelectionState("SLAVE-AUTO")

    /** Initialise the core working directory. Safe to call once on app start. */
    fun setup(homeDir: String) {
        Clashbox.setup(homeDir)
        Log.i(TAG, "mihomo setup home=$homeDir version=${version()}")
    }

    /**
     * Parse + apply a Clash YAML config that already carries tun.file-descriptor.
     * `protect` must call VpnService.protect(fd) (return true on success).
     * `onLog` receives (level, message) lines from the core.
     * Throws on parse/apply failure — e.g. an unusable VLESS encryption string
     * surfaces here with a SPECIFIC message rather than a silent failure.
     */
    fun start(
        configYaml: String,
        protect: (Int) -> Boolean,
        resolveXrayHost: ((String) -> String)? = null,
        onLog: (String, String) -> Unit,
    ) {
        cancelOfflineProbe()
        synchronized(this) {
            if (running) {
                Log.w(TAG, "start called while running — stopping previous")
                stop()
            }
            Clashbox.setProtector(object : Protector {
                override fun protect(fd: Long): Boolean = protect(fd.toInt())
            })
            Clashbox.startLogForward(object : LogHandler {
                override fun log(level: String, message: String) = onLog(level, message)
            })
            try {
                if (resolveXrayHost != null && (configYaml.contains("slave-xray-finalmask:") || configYaml.contains("slave-xray-vision:"))) {
                    installXrayResolver(resolveXrayHost)
                }
                Clashbox.start(configYaml) // throws on parse/apply failure
                selectionState.reset()
                running = true
            } catch (e: Exception) {
                // StartLogForward launches a native goroutine before parsing. Stop it
                // when parsing fails or every Retry leaks another forwarder.
                try { Clashbox.stopLogForward() } catch (_: Exception) { }
                throw e
            }
            Log.i(TAG, "mihomo started")
        }
    }

    fun cancelOfflineProbe() = Clashbox.cancelOfflineProbe()

    private fun installXrayResolver(resolve: (String) -> String) {
        // The regular AAR does not export the experimental Xray interface.
        val type = Class.forName("com.slavevpn.clash.clashbox.XrayResolver")
        val callback = java.lang.reflect.Proxy.newProxyInstance(type.classLoader, arrayOf(type)) { proxy, method, args ->
            when (method.name) {
                "resolve" -> resolve(args?.firstOrNull() as String)
                "hashCode" -> System.identityHashCode(proxy)
                "equals" -> proxy === args?.firstOrNull()
                "toString" -> "XrayResolver"
                else -> error("Unexpected Xray callback")
            }
        }
        Clashbox::class.java.getMethod("setXrayResolver", type).invoke(null, callback)
    }

    @Synchronized
    fun stop() {
        if (!running) return
        running = false
        selectionState.reset()
        try {
            Clashbox.stop()
            Clashbox.stopLogForward()
            Log.i(TAG, "mihomo stopped")
        } catch (e: Exception) {
            Log.w(TAG, "stop() error", e)
        }
    }

    @Synchronized
    fun probeOffline(config: String, network: Network, handler: ProbeResultHandler) {
        check(!running) { "VPN core is already running" }
        if (config.contains("slave-xray-finalmask:") || config.contains("slave-xray-vision:")) {
            installXrayResolver { host ->
                runCatching { network.getAllByName(host).mapNotNull { it.hostAddress }.joinToString("\n") }
                    .getOrDefault("")
            }
        }
        try {
            Clashbox.probeOffline(config, object : Protector {
                override fun protect(fd: Long): Boolean = runCatching {
                    ParcelFileDescriptor.fromFd(fd.toInt()).use { network.bindSocket(it.fileDescriptor) }
                }.isSuccess
            }, handler)
        } finally {
            // Drop the probing network reference. The VPN installs its own resolver on start.
            if (config.contains("slave-xray-finalmask:") || config.contains("slave-xray-vision:")) {
                installXrayResolver { "" }
            }
        }
    }

    fun isRunning(): Boolean = running

    fun setNat64Prefix(prefix: String?) {
        Clashbox.setNAT64Prefix(prefix.orEmpty())
    }

    /**
     * Switch the active member of a select group (default SLAVE-SELECT) to a
     * specific node. New connections egress through it. Throws if the core is
     * not running or the name is unknown.
     */
    @Synchronized
    fun selectProxy(name: String, group: String = SELECT_GROUP) {
        // Runtime diagnostics → Диагностика→Логи: prove whether the choice
        // reaches the core and what the active leaf is before/after.
        val before = currentProxy(group)
        val beforeTarget = selectionState.previousTarget(group, before)
        SlaveVpnService.appendLog("[selector] selectProxy($group, $name) — current before=$before")
        try {
            Clashbox.selectProxy(group, name)
            val after = currentProxy(group)
            if (!selectionState.confirms(name, after)) {
                throw IllegalStateException("selector did not activate requested proxy: requested=$name active=$after")
            }

            // Mihomo only applies a selector change to NEW connections. Android apps
            // commonly keep HTTP/2, QUIC and push sockets alive for minutes, which
            // made the UI show the new server while traffic kept using the old one.
            // Drop the tracked sessions after the selector has changed so clients
            // reconnect through the requested node immediately.
            closeAllConnections()
            selectionState.applied(group, name)
            SlaveVpnService.appendLog("[selector] selectProxy done — current after=$after; old connections closed")
        } catch (error: Throwable) {
            // Keep native state aligned with the UI when the second half of the
            // switch fails. Best-effort rollback is safe even when the first PUT
            // was rejected before changing anything.
            if (beforeTarget.isNotBlank() && beforeTarget != name) {
                try {
                    Clashbox.selectProxy(group, beforeTarget)
                    closeAllConnections()
                    selectionState.applied(group, beforeTarget)
                    SlaveVpnService.appendLog("[selector] rollback restored $beforeTarget")
                } catch (rollback: Throwable) {
                    SlaveVpnService.appendLog("[selector] rollback failed: ${rollback.message}")
                }
            }
            throw error
        }
    }

    /** Effective active proxy (leaf node) of a group, "" if unknown / not running. */
    fun currentProxy(group: String = SELECT_GROUP): String =
        try { Clashbox.currentProxy(group) } catch (_: Throwable) { "" }

    /** Live traffic as JSON {up,down,upTotal,downTotal} (bytes / bytes-per-sec). */
    fun getTraffic(): String =
        try { Clashbox.getTraffic() } catch (_: Throwable) { "{}" }

    /** Active connections snapshot as clash-API JSON. */
    fun getConnections(): String =
        try { Clashbox.getConnections() } catch (_: Throwable) { "{}" }

    /** Close a single tracked connection by id (clash API DELETE /connections/{id}). */
    fun closeConnection(id: String): Boolean =
        try { Clashbox.closeConnection(id) } catch (_: Throwable) { false }

    /** Close every tracked connection. */
    fun closeAllConnections() {
        Clashbox.closeAllConnections()
    }

    /** Proxy latency (ms) via URL test; -1 on error/timeout. */
    fun testDelay(name: String, url: String, timeoutMs: Int): Long =
        try { Clashbox.testDelay(name, url, timeoutMs.toLong()) } catch (_: Throwable) { -1L }

    /** Current rule-providers (bypass lists) status JSON, without refreshing. */
    fun getRuleProviders(): String =
        try { Clashbox.getRuleProviders() } catch (_: Throwable) { "[]" }

    /**
     * Force-refresh every rule-provider NOW (the «Обновить списки» action) and
     * return the resulting status JSON [{name,behavior,count,ok,error}]. Logs the
     * outcome to Диагностика→Логи so a failed list refresh is visible on device.
     */
    fun updateRuleProviders(): String {
        SlaveVpnService.appendLog("[rules] force-update rule-providers requested")
        val json = try { Clashbox.updateRuleProviders() } catch (e: Throwable) {
            SlaveVpnService.appendLog("[rules] update FAILED: ${e.message}")
            "[]"
        }
        SlaveVpnService.appendLog("[rules] force-update result: $json")
        return json
    }

    fun version(): String = try { Clashbox.version() } catch (_: Throwable) { "unknown" }

    // Must match SLAVE_SELECT_GROUP in @slave-vpn/config generateMihomoConfig.
    const val SELECT_GROUP = "SLAVE-SELECT"
}
