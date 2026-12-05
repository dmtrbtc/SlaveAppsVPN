/*
 * SlaveVpnService — Android VpnService that drives the mihomo (Clash.Meta)
 * core via the gomobile clashbox bridge. mihomo supports VLESS Encryption
 * (ML-KEM-768 / X25519); the previous sing-box libbox engine did not.
 *
 * Lifecycle:
 *   onStartCommand(ACTION_START, config) → establish TUN → ClashBridge.start()
 *   onStartCommand(SERVICE_INTERFACE)    → restore cached config for OS Always-on
 *   onStartCommand(ACTION_STOP)          → ClashBridge.stop() → close TUN
 *
 * The config is a Clash YAML produced by the SHARED @slave-vpn/config
 * generateMihomoConfig (same builder Windows uses — so enc nodes are NOT
 * skipped). The VpnService TUN file descriptor is handed to the core via the
 * clash `tun.file-descriptor` field, injected here once we have the fd.
 */

package com.slavevpn.plugin

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Bitmap
import android.net.ConnectivityManager
import android.net.DnsResolver
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.VpnService
import android.os.Build
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.os.PowerManager
import android.service.quicksettings.TileService
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.core.graphics.drawable.toBitmap
import com.slavevpn.app.MainActivity
import com.slavevpn.app.R
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.InetAddress
import java.util.Locale
import kotlin.coroutines.resume

class SlaveVpnService : VpnService() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var tunInterface: ParcelFileDescriptor? = null
    private var coreJob: Job? = null
    // Polls the core's live traffic and refreshes the notification text with the
    // current ↓/↑ speed while connected. Cancelled on stop/reconnect/destroy.
    private var trafficJob: Job? = null
    // Watches the active (non-VPN) network so the tunnel follows Wi-Fi↔mobile switches.
    private var networkCallback: android.net.ConnectivityManager.NetworkCallback? = null
    private val networkHandler = Handler(Looper.getMainLooper())
    private val networkHandover = NetworkHandoverState<Network>()
    private var networkRecoveryJob: Job? = null
    private var reconnectJob: Job? = null
    @Volatile private var physicalNetwork: Network? = null
    private var physicalNetworkUsable = false
    private var nat64Lookup: Job? = null
    private var nat64LookupNetwork: Network? = null
    // Battery: the ↓/↑ speed loop only refreshes the notification while the
    // screen is interactive — nobody sees the speed with the display off, and a
    // 2s JNI query + NotificationManager.notify() cadence keeps the CPU and
    // SystemUI from ever idling (the main Android battery-drain complaint).
    // Written on the main thread (broadcast), read from the IO traffic loop.
    @Volatile private var screenInteractive = true
    private var screenReceiver: BroadcastReceiver? = null
    // The launcher icon is decoded into a Bitmap on every notification rebuild;
    // with 2s refreshes that's ~1800 rasterizations/hour for a constant image.
    private var cachedLargeIcon: Bitmap? = null

    companion object {
        // Go's LastTunConf survives service recreation in this same process.
        @Volatile private var lastAppliedTunFd: Int? = null
        const val ACTION_START = "com.slavevpn.START"
        const val ACTION_STOP  = "com.slavevpn.STOP"
        // Notification «Переподключить» — full core restart with the cached config
        // (re-establishes the tunnel and re-picks a live node; fixes a stale node
        // held after Doze). Carries no extras; reconnect() reads the last config.
        const val ACTION_RECONNECT = "com.slavevpn.RECONNECT"
        const val EXTRA_CONFIG = "config"
        const val EXTRA_SELECTED = "selectedProxy"
        const val EXTRA_SPLIT_MODE = "splitMode"   // off | include | exclude
        const val EXTRA_SPLIT_APPS = "splitApps"    // package names
        const val EXTRA_KILL_SWITCH = "killSwitch"  // "1"/"0" — block traffic on VPN drop
        const val CHANNEL_ID   = "slavevpn_persistent"
        const val NOTIF_ID     = 100
        // Brand accent (app UI accent blue) — tints the notification small icon + title.
        // Not `const` because .toInt() isn't a constant expression.
        val BRAND_COLOR = 0xFF5B8DEF.toInt()
        const val TUN_MTU      = 9000

        internal const val ACTION_STATUS_CHANGED = "com.slavevpn.plugin.STATUS_CHANGED"

        @JvmStatic @Volatile var currentState: String = "disconnected"
            private set

        // Last specific failure reason — surfaced to the renderer via getStatus
        // so the UI can show WHY a connection failed instead of a generic
        // "Connection failed". Cleared when a fresh connect attempt begins.
        @JvmStatic @Volatile var currentError: String? = null
            private set

        @JvmStatic @Volatile var currentNetworkTransport: String = "none"
            private set

        @JvmStatic @Volatile var networkRecoveryPhase: String? = null
            private set

        @JvmStatic @Volatile var currentNat64Enabled: Boolean = false
            private set

        private var currentMode: String = "bypass"
        private var currentEngine: String = "mihomo"

        @JvmStatic fun setMode(mode: String) { currentMode = mode }
        @JvmStatic fun setEngine(engine: String) { currentEngine = engine }

        // Kill switch: when ON, a VPN drop (core fails to start, or a reconnect)
        // must NOT expose the raw network. We keep the blocking TUN interface up so
        // packets are blackholed instead of leaking. Live-toggled from the bridge
        // and carried on ACTION_START; the running service reads it at drop time.
        @JvmStatic @Volatile var killSwitchEnabled: Boolean = false
            private set

        // ─── In-memory log ring buffer ──────────────────────────────────────
        // mihomo core logs + our own lifecycle lines land here so the in-app
        // Logs panel (diagnostics.getLogs) shows REAL engine output. Capped.
        private const val LOG_CAP = 600
        private val logRing = ArrayDeque<String>(LOG_CAP)

        @JvmStatic fun appendLog(line: String) {
            if (line.isBlank()) return
            synchronized(logRing) {
                if (logRing.size >= LOG_CAP) logRing.removeFirst()
                logRing.addLast(line)
            }
        }

        @JvmStatic fun recentLogs(tail: Int): List<String> {
            synchronized(logRing) {
                if (tail <= 0 || tail >= logRing.size) return logRing.toList()
                return logRing.toList().takeLast(tail)
            }
        }

        // ─── Last-config cache (for the Quick Settings tile) ─────────────────
        // The mihomo config is compiled by the JS renderer and handed to the
        // service via EXTRA_CONFIG. The QS tile can start the service when the
        // app is closed, where no fresh config exists — so we persist the last
        // successfully-connected config bundle here. The tile reads it for a
        // one-tap connect; if absent (never connected) it opens the app instead.
        private const val PREFS = "slavevpn_last_config"
        private const val K_CONFIG = "config"
        private const val K_SELECTED = "selected"
        private const val K_SPLIT_MODE = "splitMode"
        private const val K_SPLIT_APPS = "splitApps" // newline-joined package names
        private const val K_KILL_SWITCH = "killSwitch"
        // User intent, persisted separately from the cached config. A config is
        // intentionally kept after Disconnect for the QS tile, so its presence
        // alone must never cause an unsolicited reconnect.
        private const val K_SHOULD_RUN = "shouldRun"
        // Auto-connect after device restart. Lives in the SAME native prefs the
        // BootReceiver can read WITHOUT the WebView (renderer isn't running at boot).
        private const val K_CONNECT_ON_BOOT = "connectOnBoot"

        @JvmStatic
        fun setConnectOnBoot(ctx: Context, enabled: Boolean) {
            try {
                ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putBoolean(K_CONNECT_ON_BOOT, enabled)
                    .apply()
            } catch (_: Exception) { }
        }

        @JvmStatic
        fun connectOnBootEnabled(ctx: Context): Boolean {
            return try {
                ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(K_CONNECT_ON_BOOT, false)
            } catch (_: Exception) { false }
        }

        data class CachedConfig(
            val config: String,
            val selected: String?,
            val splitMode: String,
            val splitApps: List<String>,
            val killSwitch: Boolean,
        )

        @JvmStatic
        fun setKillSwitch(ctx: Context, enabled: Boolean) {
            killSwitchEnabled = enabled
            try {
                ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putBoolean(K_KILL_SWITCH, enabled)
                    .commit()
            } catch (_: Exception) { }
        }

        private fun setShouldRun(ctx: Context, enabled: Boolean) {
            try {
                ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putBoolean(K_SHOULD_RUN, enabled)
                    .commit()
            } catch (_: Exception) { }
        }

        private fun shouldRun(ctx: Context): Boolean {
            return try {
                ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                    .getBoolean(K_SHOULD_RUN, false)
            } catch (_: Exception) { false }
        }

        @JvmStatic
        fun cacheConfig(
            ctx: Context,
            config: String,
            selected: String?,
            splitMode: String,
            splitApps: List<String>,
        ) {
            if (config.isBlank()) return
            try {
                ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putString(K_CONFIG, config)
                    .putString(K_SELECTED, selected)
                    .putString(K_SPLIT_MODE, splitMode)
                    .putString(K_SPLIT_APPS, splitApps.joinToString("\n"))
                    .commit()
            } catch (_: Exception) { }
        }

        @JvmStatic
        fun cacheSelectedProxy(ctx: Context, name: String) {
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putString(K_SELECTED, name)
                .apply()
        }

        @JvmStatic
        fun readCachedConfig(ctx: Context): CachedConfig? {
            return try {
                val p = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                val cfg = p.getString(K_CONFIG, null)
                if (cfg.isNullOrBlank()) return null
                val apps = p.getString(K_SPLIT_APPS, "")
                    ?.split("\n")?.filter { it.isNotBlank() } ?: emptyList()
                CachedConfig(
                    cfg,
                    p.getString(K_SELECTED, null),
                    p.getString(K_SPLIT_MODE, "off") ?: "off",
                    apps,
                    p.getBoolean(K_KILL_SWITCH, false),
                )
            } catch (_: Exception) { null }
        }

        /**
         * A cold Activity launch creates a fresh process where companion state is
         * reset to "disconnected". If that process previously died while the user
         * expected the VPN to remain active, explicitly restart from the durable
         * native cache. This also covers OEMs that delay a sticky-service restart.
         */
        @JvmStatic
        fun recoverIfExpected(ctx: Context) {
            if (!shouldRun(ctx)) return
            if (currentState == "connected" || currentState == "connecting") return
            val cached = readCachedConfig(ctx) ?: return
            if (VpnService.prepare(ctx) != null) return

            setKillSwitch(ctx, cached.killSwitch)
            val start = Intent(ctx, SlaveVpnService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_CONFIG, cached.config)
                putExtra(EXTRA_SELECTED, cached.selected)
                putExtra(EXTRA_SPLIT_MODE, cached.splitMode)
                putExtra(EXTRA_SPLIT_APPS, cached.splitApps.toTypedArray())
                putExtra(EXTRA_KILL_SWITCH, if (cached.killSwitch) "1" else "0")
            }
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(start)
                else ctx.startService(start)
                appendLog("[service] cold-process recovery requested")
            } catch (e: Exception) {
                appendLog("[service] cold-process recovery failed: ${e.message}")
            }
        }

        // Ask the QS tile to re-read state and redraw. Cheap no-op when the tile
        // isn't added; keeps the shade toggle in sync without opening the app.
        @JvmStatic
        fun requestTileUpdate(ctx: Context) {
            try {
                TileService.requestListeningState(ctx, ComponentName(ctx, SlaveVpnTileService::class.java))
            } catch (_: Exception) { }
        }
    }

    private fun publishStatusChange() {
        sendBroadcast(Intent(ACTION_STATUS_CHANGED).setPackage(packageName))
    }

    override fun onCreate() {
        super.onCreate()
        // BootReceiver/QS tile can start the service without MainActivity.
        go.LoadJNI.setContext(applicationContext)
        // Initialise the mihomo core home dir once per process.
        try {
            ClashBridge.setup(filesDir.absolutePath)
        } catch (e: Exception) {
            android.util.Log.e("SlaveVpnService", "mihomo setup failed", e)
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // START_STICKY restarts are delivered with a null Intent. The old code
        // returned START_STICKY but ignored this callback, leaving a stale
        // foreground notification and no TUN after process death.
        if (intent == null) {
            android.util.Log.i("SlaveVpnService", "onStartCommand action=<sticky-null>")
            restoreExpectedVpn("sticky restart", startId)
            return START_STICKY
        }

        android.util.Log.i("SlaveVpnService", "onStartCommand action=${intent.action}")
        when (intent.action) {
            ACTION_START -> {
                val config = intent.getStringExtra(EXTRA_CONFIG)
                if (config.isNullOrBlank()) {
                    val msg = "ACTION_START without config extra"
                    android.util.Log.e("SlaveVpnService", msg)
                    currentState = "error"
                    currentError = msg
                    publishStatusChange()
                    appendLog("[service] $msg")
                    setShouldRun(applicationContext, false)
                    stopSelf()
                    return START_NOT_STICKY
                }
                // Kill-switch flag rides on the start intent ("1"/"0"); default to
                // the last live-toggled value if the extra is absent.
                intent.getStringExtra(EXTRA_KILL_SWITCH)?.let {
                    setKillSwitch(applicationContext, it == "1" || it == "true")
                }
                setShouldRun(applicationContext, true)
                startVpn(
                    config,
                    intent.getStringExtra(EXTRA_SELECTED),
                    intent.getStringExtra(EXTRA_SPLIT_MODE) ?: "off",
                    intent.getStringArrayExtra(EXTRA_SPLIT_APPS)?.toList() ?: emptyList(),
                )
            }
            SERVICE_INTERFACE -> restoreAlwaysOnVpn(startId)
            ACTION_STOP -> stopVpn()
            ACTION_RECONNECT -> reconnect()
        }
        return START_STICKY
    }

    /**
     * Android starts the selected Always-on VPN service with
     * [VpnService.SERVICE_INTERFACE], including after a device reboot. This path
     * has no renderer and therefore no config extras: restore the last known-good
     * native bundle. The OS Always-on selection is itself explicit user intent,
     * so it takes precedence over the app-only connect-on-boot preference. The
     * service is non-exported and protected by BIND_VPN_SERVICE, therefore only
     * Android itself can deliver this action; repeating isAlwaysOn()/prepare()
     * here introduces an OEM boot-time race without adding an authorization
     * boundary.
     */
    private fun restoreAlwaysOnVpn(startId: Int) {
        val cached = readCachedConfig(applicationContext)
        if (cached == null) {
            android.util.Log.e("SlaveVpnService", "Always-on restore failed: no cached config")
            appendLog("[service] Always-on restore failed: no cached config")
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf(startId)
            return
        }

        setShouldRun(applicationContext, true)
        setKillSwitch(applicationContext, cached.killSwitch)
        android.util.Log.i("SlaveVpnService", "restoring VPN for OS Always-on start")
        appendLog("[service] restoring VPN for OS Always-on start")
        startVpn(cached.config, cached.selected, cached.splitMode, cached.splitApps)
    }

    private fun restoreExpectedVpn(reason: String, startId: Int) {
        if (!shouldRun(applicationContext)) {
            appendLog("[service] $reason ignored: user requested disconnect")
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf(startId)
            return
        }
        val cached = readCachedConfig(applicationContext)
        if (cached == null) {
            appendLog("[service] $reason failed: no cached config")
            setShouldRun(applicationContext, false)
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf(startId)
            return
        }
        setKillSwitch(applicationContext, cached.killSwitch)
        appendLog("[service] restoring VPN after $reason")
        startVpn(cached.config, cached.selected, cached.splitMode, cached.splitApps)
    }

    private fun startVpn(
        configYaml: String,
        selectedProxy: String?,
        splitMode: String = "off",
        splitApps: List<String> = emptyList(),
    ) {
        if (currentState == "connected" || currentState == "connecting") return
        currentState = "connecting"
        currentError = null  // fresh attempt — clear any prior failure reason
        requestTileUpdate(applicationContext)
        publishStatusChange()
        appendLog("[service] starting VPN (mihomo)")

        startForeground(NOTIF_ID, buildNotification("Подключение..."))

        try {
            val connectivity = getSystemService(ConnectivityManager::class.java)
            val activeNetwork = connectivity.activeNetwork
            if (activeNetwork != null && isPhysicalNetwork(connectivity, activeNetwork)) {
                physicalNetwork = activeNetwork
            } else if (physicalNetwork == null) {
                physicalNetwork = connectivity.allNetworks.firstOrNull { network ->
                    val capabilities = connectivity.getNetworkCapabilities(network)
                    capabilities?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN) == true &&
                        capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) &&
                        capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
                }
            }
            physicalNetworkUsable = isNetworkUsable(physicalNetwork?.let(connectivity::getNetworkCapabilities))
            if (physicalNetworkUsable) refreshNat64Prefix(connectivity, physicalNetwork)
            currentNetworkTransport = describePhysicalNetwork(connectivity, physicalNetwork)
            networkHandover.update(physicalNetwork, physicalNetworkUsable)
            val startNetworkRevision = networkHandover.snapshot()
            registerNetworkMonitor()
            val builder = Builder()
                .setSession(getString(R.string.app_name))
                .addAddress("172.19.0.1", 30)
                .addAddress("fdfe:dcba:9876::1", 126)
                .addRoute("0.0.0.0", 0)
                .addRoute("::", 0)
                .addDnsServer("8.8.8.8")
                .addDnsServer("1.1.1.1")
                .setMtu(TUN_MTU)
                .setBlocking(true)
            physicalNetwork?.let { builder.setUnderlyingNetworks(arrayOf(it)) }

            // Per-app split tunnel. include → ONLY these apps go through the VPN;
            // exclude → all apps EXCEPT these. Empty list / "off" ⇒ all apps tunnel.
            applySplitTunnel(builder, splitMode, splitApps)

            // A kill-switch reconnect keeps the previous TUN up (blocking) so there's
            // no leak gap. establish() atomically replaces the interface; we then
            // release the old fd — a seamless handover with no window of raw traffic.
            val previousTun = tunInterface
            val pfd = builder.establish()
                ?: throw RuntimeException("VpnService.Builder.establish() returned null")
            tunInterface = pfd
            if (previousTun != null && previousTun !== pfd) {
                try { previousTun.close() } catch (_: Exception) { }
            }

            // mihomo's sing-tun wraps the fd DIRECTLY (os.NewFile, no dup) and
            // closes it on Shutdown. Give it a DUP'd fd it owns exclusively, and
            // keep the original ParcelFileDescriptor for ourselves — avoids a
            // double-close of the same descriptor on stop.
            val coreFd = duplicateDistinctTunDescriptor(
                previous = lastAppliedTunFd,
                duplicate = { ParcelFileDescriptor.dup(pfd.fileDescriptor) },
                descriptor = { it.fd },
                close = { runCatching { it.close() } },
            ).detachFd()
            android.util.Log.i("SlaveVpnService", "TUN established, coreFd=$coreFd")
            appendLog("[service] TUN established, fd=$coreFd")

            val config = injectTunFd(configYaml, coreFd)

            coreJob = scope.launch {
                var coreOwnsTunFd = false
                try {
                    ensureGeoFiles()
                    ClashBridge.start(
                        configYaml = config,
                        protect = { fd -> protect(fd) },
                        resolveXrayHost = { host ->
                            runCatching {
                                physicalNetwork?.getAllByName(host)?.mapNotNull { it.hostAddress }
                                    ?.joinToString("\n").orEmpty()
                            }.getOrDefault("")
                        },
                        onLog = { level, message -> appendLog("[$level] $message") },
                    )
                    lastAppliedTunFd = coreFd
                    // Parse/apply succeeded: ownership of the detached duplicate
                    // now belongs to mihomo and Shutdown will close it.
                    coreOwnsTunFd = true
                    if (!isActive || !shouldRun(applicationContext)) {
                        ClashBridge.stop()
                        return@launch
                    }
                    // Apply the user's persisted server choice now that the
                    // SLAVE-SELECT group exists — otherwise mihomo defaults to
                    // SLAVE-AUTO (url-test) and ignores the selection.
                    if (!selectedProxy.isNullOrBlank()) {
                        try {
                            ClashBridge.selectProxy(selectedProxy)
                            appendLog("[service] selected proxy: $selectedProxy")
                        } catch (e: Exception) {
                            // Keep only the service TUN when the kill switch
                            // is enabled. The running core could route via a
                            // different proxy after rejecting the selection.
                            ClashBridge.stop()
                            throw IllegalStateException("Не удалось применить выбранный сервер", e)
                        }
                    }
                    withContext(Dispatchers.Main) {
                        if (!shouldRun(applicationContext)) return@withContext
                        networkHandover.connected(startNetworkRevision)
                        networkRecoveryPhase = networkHandover.recoveryPhase()
                        currentState = "connected"
                        currentError = null
                        cacheConfig(applicationContext, configYaml, selectedProxy, splitMode, splitApps)
                        scheduleNetworkRecovery()
                        requestTileUpdate(applicationContext)
                        publishStatusChange()
                        appendLog("[service] connected · mihomo ${ClashBridge.version()}")
                        notify("Подключено · mihomo ${ClashBridge.version()}")
                        startTrafficUpdates()
                        registerNetworkMonitor()
                        registerScreenMonitor()
                    }
                } catch (e: Exception) {
                    if (!coreOwnsTunFd) {
                        // Parse failures happen before mihomo opens the injected
                        // descriptor. Without adopting + closing the detached dup,
                        // Disconnect cannot tear down the kill-switch TUN and the
                        // device remains permanently blackholed until process death.
                        closeDetachedTunFd(coreFd)
                    }
                    // Disconnect cancels the startup coroutine. Its late result
                    // must not overwrite the disconnected state or notification.
                    if (!isActive || !shouldRun(applicationContext)) return@launch
                    val msg = e.message ?: e.javaClass.simpleName
                    android.util.Log.e("SlaveVpnService", "mihomo start failed", e)
                    withContext(Dispatchers.Main) {
                        if (!shouldRun(applicationContext)) return@withContext
                        currentState = "error"
                        currentError = "mihomo: $msg"
                        requestTileUpdate(applicationContext)
                        publishStatusChange()
                        appendLog("[service] mihomo start failed: $msg")
                        if (killSwitchEnabled) {
                            appendLog("[service] kill-switch: ядро не поднялось → трафик заблокирован (TUN держим)")
                            notify("Трафик заблокирован (kill switch) · нажмите «Отключить»")
                        } else {
                            setShouldRun(applicationContext, false)
                            notify("Ошибка: $msg")
                            cleanupTun()
                            stopSelf()
                        }
                    }
                }
            }
        } catch (e: Exception) {
            val msg = e.message ?: e.javaClass.simpleName
            android.util.Log.e("SlaveVpnService", "VPN setup failed", e)
            currentState = "error"
            currentError = "tun: $msg"
            requestTileUpdate(applicationContext)
            publishStatusChange()
            appendLog("[service] VPN setup failed: $msg")
            setShouldRun(applicationContext, false)
            notify("Ошибка: $msg")
            cleanupTun()
            stopSelf()
        }
    }

    /**
     * Copy the geo databases bundled in the APK (assets/geo/) into mihomo's
     * working dir (filesDir) once, so the core loads them locally instead of
     * downloading ~23 MB via geox-url on the FIRST connect — that cold download
     * was the occasional first-connect timeout. If a bundled copy is missing the
     * core falls back to its geox-url download (previous behaviour).
     */
    private fun ensureGeoFiles() {
        for (name in listOf("geoip.dat", "geosite.dat")) {
            val dest = java.io.File(filesDir, name)
            if (dest.exists() && dest.length() > 0L) continue
            try {
                assets.open("geo/$name").use { input ->
                    dest.outputStream().use { out -> input.copyTo(out) }
                }
                appendLog("[service] geo: bundled $name (${dest.length()} bytes)")
            } catch (e: Exception) {
                appendLog("[service] geo: no bundled $name (${e.message})")
            }
        }
    }

    /**
     * Apply per-app split tunnel to the VpnService.Builder. A package that's no
     * longer installed throws NameNotFoundException — skip it rather than abort.
     * If nothing is applicable the tunnel covers all apps (the safe default).
     */
    private fun applySplitTunnel(builder: Builder, mode: String, apps: List<String>) {
        if (mode == "off" || apps.isEmpty()) {
            // Always log the split decision so «раздельный туннель не работает»
            // reports are diagnosable: here NO per-app filter applies → every app
            // goes through the tunnel (the VPN mode's routing decides include/exclude).
            appendLog("[service] split-tunnel: OFF — all apps via VPN (mode=$mode, selected=${apps.size})")
            return
        }
        var applied = 0
        for (pkg in apps) {
            try {
                when (mode) {
                    "include" -> builder.addAllowedApplication(pkg)
                    "exclude" -> builder.addDisallowedApplication(pkg)
                    else -> {}
                }
                applied++
            } catch (e: Exception) {
                appendLog("[service] split: skip $pkg (${e.message})")
            }
        }
        appendLog("[service] split-tunnel mode=$mode apps=$applied")
    }

    /**
     * Append the Android TUN block to the shared Clash YAML. The renderer emits
     * the config WITHOUT a tun section (tunEnabled:false); we add it here with
     * the VpnService fd. auto-route/auto-detect-interface are false because the
     * OS routing is owned by VpnService and outbound binding by the socket hook.
     */
    private fun injectTunFd(configYaml: String, fd: Int): String {
        val tunBlock = buildString {
            append("\n")
            append("tun:\n")
            append("  enable: true\n")
            append("  file-descriptor: ").append(fd).append("\n")
            append("  stack: gvisor\n")
            append("  mtu: ").append(TUN_MTU).append("\n")
            append("  auto-route: false\n")
            append("  auto-detect-interface: false\n")
            append("  dns-hijack:\n")
            append("    - any:53\n")
        }
        return configYaml.trimEnd() + "\n" + tunBlock
    }

    private fun stopVpn() {
        setShouldRun(applicationContext, false)
        reconnectJob?.cancel()
        reconnectJob = null
        unregisterNetworkMonitor()
        unregisterScreenMonitor()
        trafficJob?.cancel()
        trafficJob = null
        scope.launch {
            try { ClashBridge.stop() } catch (_: Exception) { }
        }
        coreJob?.cancel()
        coreJob = null
        cleanupTun()
        currentState = "disconnected"
        currentError = null
        requestTileUpdate(applicationContext)
        publishStatusChange()
        notify("Отключено")
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    /**
     * «Переподключить» from the notification: a full core restart reusing the
     * last cached config. Stops mihomo + tears down the TUN, then re-establishes
     * and starts again — so a node held stale after Doze is dropped and a live
     * one re-picked, and all sockets are rebuilt. If there's no cached config
     * (never connected this install) we open the app instead of failing silently.
     */
    private fun reconnect() {
        if (reconnectJob?.isActive == true || currentState == "connecting") return
        val bundle = readCachedConfig(applicationContext)
        if (bundle == null) {
            appendLog("[service] reconnect: no cached config — opening app")
            openAppFromService()
            return
        }
        setShouldRun(applicationContext, true)
        setKillSwitch(applicationContext, bundle.killSwitch)
        appendLog("[service] reconnect requested")
        trafficJob?.cancel(); trafficJob = null
        currentState = "connecting"
        requestTileUpdate(applicationContext)
        publishStatusChange()
        notify("Переподключение…")
        val prevJob = coreJob
        coreJob = null
        reconnectJob = scope.launch {
            try { ClashBridge.stop() } catch (_: Exception) { }
            prevJob?.cancel()
            // Kill switch: keep the TUN up across the restart so there's NO leak
            // window — startVpn's establish() replaces it (seamless handover) and
            // closes the old fd. Otherwise tear it down (legacy: brief gap on reconnect).
            if (!killSwitchEnabled) cleanupTun()
            // Let the native core fully release before re-establishing.
            delay(400)
            if (!isActive || !shouldRun(applicationContext)) return@launch
            withContext(Dispatchers.Main) {
                if (!shouldRun(applicationContext)) return@withContext
                currentState = "disconnected" // clear the startVpn re-entry guard
                startVpn(bundle.config, bundle.selected, bundle.splitMode, bundle.splitApps)
            }
        }
    }

    /** Bring the app to the foreground (used when the shade asks to act but no
     *  cached config exists to act on). */
    private fun openAppFromService() {
        try {
            val i = Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            startActivity(i)
        } catch (_: Exception) { }
    }

    // ─── Network monitor (Wi-Fi ↔ mobile hand-off) ──────────────────────────────
    // The application's default network may be our own VPN. Observe physical
    // INTERNET networks instead, including LTE that was already up before Wi-Fi
    // disappeared. All callbacks and recovery decisions run on the main thread.
    private fun registerNetworkMonitor() {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            networkHandler.post { if (shouldRun(applicationContext)) registerNetworkMonitor() }
            return
        }
        if (networkCallback != null) return
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? android.net.ConnectivityManager ?: return
        val available = linkedMapOf<Network, NetworkCapabilities>()
        val request = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
            .build()
        // Android 12+ selects the best physical network itself. Older versions
        // report all matching networks, so prefer the physical default, then a
        // validated Ethernet/Wi-Fi connection over the cellular standby.
        fun selectLegacyNetwork(): Network? {
            val active = cm.activeNetwork
            if (available.containsKey(active) && isNetworkUsable(available[active])) return active
            return available.maxByOrNull { (_, capabilities) ->
                val usable = if (isNetworkUsable(capabilities)) 1000 else 0
                val validated = if (capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) 100 else 0
                val transport = when {
                    capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> 30
                    capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> 20
                    capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> 10
                    else -> 0
                }
                usable + validated + transport
            }?.key
        }
        val cb = object : android.net.ConnectivityManager.NetworkCallback() {
            override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                networkHandler.post {
                    if (networkCallback !== this) return@post
                    available[network] = capabilities
                    val selected = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) network else selectLegacyNetwork()
                    updatePhysicalNetwork(cm, selected, available[selected])
                }
            }

            override fun onLinkPropertiesChanged(network: Network, properties: LinkProperties) {
                networkHandler.post {
                    if (networkCallback === this && network == physicalNetwork && physicalNetworkUsable) {
                        refreshNat64Prefix(cm, network, properties)
                    }
                }
            }

            override fun onLost(network: Network) {
                networkHandler.post {
                    if (networkCallback !== this) return@post
                    available.remove(network)
                    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
                        val selected = selectLegacyNetwork()
                        updatePhysicalNetwork(cm, selected, available[selected])
                    } else if (network == physicalNetwork) {
                        updatePhysicalNetwork(cm, null)
                    }
                }
            }
        }
        networkCallback = cb
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                cm.registerBestMatchingNetworkCallback(request, cb, networkHandler)
            } else {
                cm.registerNetworkCallback(request, cb)
            }
        } catch (e: Exception) {
            networkCallback = null
            appendLog("[net] network monitor registration failed: ${e.message}")
        }
    }

    private fun updatePhysicalNetwork(
        connectivity: ConnectivityManager,
        network: Network?,
        capabilities: NetworkCapabilities? = network?.let(connectivity::getNetworkCapabilities),
    ) {
        val sameNetwork = physicalNetwork == network
        physicalNetwork = network
        physicalNetworkUsable = isNetworkUsable(capabilities)
        currentNetworkTransport = describePhysicalNetwork(connectivity, network)
        val changed = networkHandover.update(network, physicalNetworkUsable)
        if (changed) {
            networkRecoveryPhase = networkHandover.recoveryPhase()
            publishStatusChange()
        }
        // Capabilities may become usable after the first DNS64 lookup failed.
        // Retry discovery on those events even when the Network is unchanged.
        if (physicalNetworkUsable) {
            refreshNat64Prefix(connectivity, network)
        } else {
            nat64Lookup?.cancel()
            nat64LookupNetwork = null
            publishNat64Prefix(null)
        }
        if (!changed) return
        try { setUnderlyingNetworks(network?.let { arrayOf(it) } ?: emptyArray()) } catch (_: Exception) { }
        appendLog(when {
            network == null -> "[net] waiting for physical network"
            !physicalNetworkUsable -> "[net] physical network suspended"
            sameNetwork -> "[net] physical network resumed"
            else -> "[net] physical network changed"
        })
        scheduleNetworkRecovery()
    }

    private fun isNetworkUsable(capabilities: NetworkCapabilities?): Boolean =
        capabilities?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true &&
            (Build.VERSION.SDK_INT < Build.VERSION_CODES.P ||
                capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_SUSPENDED))

    private fun scheduleNetworkRecovery() {
        if (!shouldRun(applicationContext) || !networkHandover.needsRecovery() || networkRecoveryJob?.isActive == true) return
        networkRecoveryJob = scope.launch(Dispatchers.Main) {
            // Coalesce a burst of changes without discarding the last network.
            delay(350)
            var attemptedRevision: Long? = null
            while (isActive && shouldRun(applicationContext) && networkHandover.needsRecovery()) {
                val revision = networkHandover.snapshot()
                // A configuration/startup error needs a new event or user action,
                // rather than an unbounded restart loop on the same network.
                if (currentState == "error" && attemptedRevision == revision) break
                if (currentState == "connected" || currentState == "error") {
                    appendLog("[net] recovering VPN on physical network")
                    attemptedRevision = revision
                    reconnect()
                }
                delay(500)
            }
        }
    }

    private fun isPhysicalNetwork(connectivity: ConnectivityManager, network: Network): Boolean =
        connectivity.getNetworkCapabilities(network)
            ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN) == true

    private fun describePhysicalNetwork(connectivity: ConnectivityManager, network: Network?): String {
        val capabilities = network?.let(connectivity::getNetworkCapabilities) ?: return "none"
        return when {
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            else -> "other"
        }
    }

    private fun publishNat64Prefix(prefix: String?) {
        // Keep diagnostics aligned with the /96 prefixes accepted by the core.
        val supportedPrefix = prefix?.takeIf { it.endsWith("/96") }
        ClashBridge.setNat64Prefix(supportedPrefix)
        currentNat64Enabled = supportedPrefix != null
    }

    private fun refreshNat64Prefix(
        connectivity: ConnectivityManager,
        network: Network?,
        properties: LinkProperties? = network?.let(connectivity::getLinkProperties),
    ) {
        val announced = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) properties?.nat64Prefix else null
        if (announced != null || network == null ||
            connectivity.getNetworkCapabilities(network)?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) != true) {
            nat64Lookup?.cancel()
            nat64LookupNetwork = null
            publishNat64Prefix(announced?.toString())
            return
        }
        if (nat64LookupNetwork == network) return
        nat64Lookup?.cancel()
        nat64LookupNetwork = network
        publishNat64Prefix(null)
        // A cellular network can expose both IPv4 and DNS64 without publishing
        // its prefix in LinkProperties. RFC 7050 discovers it on this network.
        nat64Lookup = scope.launch {
            val prefix = runCatching {
                val addresses = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    lookupNat64Addresses(network)
                } else network.getAllByName("ipv4only.arpa").asList()
                addresses.firstNotNullOfOrNull { address ->
                    val bytes = address.address
                    if (bytes.size != 16 ||
                        !bytes.copyOfRange(12, 16).contentEquals(byteArrayOf(-64, 0, 0, -86)) &&
                        !bytes.copyOfRange(12, 16).contentEquals(byteArrayOf(-64, 0, 0, -85))) {
                        null
                    } else {
                        bytes.fill(0, 12)
                        "${InetAddress.getByAddress(bytes).hostAddress}/96"
                    }
                }
            }.getOrNull()
            // Apply on the same thread as handovers. A background result must
            // not publish an LTE prefix after the main thread has cleared it
            // for Wi-Fi between the identity check and the native setter.
            withContext(Dispatchers.Main) {
                if (isActive && physicalNetwork == network && nat64LookupNetwork == network) {
                    publishNat64Prefix(prefix)
                    if (prefix == null) nat64LookupNetwork = null
                    if (prefix != null) appendLog("[net] DNS64 prefix detected")
                }
            }
        }
    }

    @androidx.annotation.RequiresApi(Build.VERSION_CODES.Q)
    private suspend fun lookupNat64Addresses(network: Network): List<InetAddress> =
        suspendCancellableCoroutine { continuation ->
            val signal = CancellationSignal()
            continuation.invokeOnCancellation { signal.cancel() }
            DnsResolver.getInstance().query(network, "ipv4only.arpa", DnsResolver.TYPE_AAAA,
                DnsResolver.FLAG_EMPTY, ContextCompat.getMainExecutor(this), signal,
                object : DnsResolver.Callback<List<InetAddress>> {
                    override fun onAnswer(answer: List<InetAddress>, rcode: Int) = continuation.resume(answer)
                    override fun onError(error: DnsResolver.DnsException) = continuation.resume(emptyList())
                })
        }

    private fun unregisterNetworkMonitor() {
        networkRecoveryJob?.cancel()
        networkRecoveryJob = null
        physicalNetwork = null
        physicalNetworkUsable = false
        currentNetworkTransport = "none"
        networkHandover.update(null)
        networkRecoveryPhase = null
        nat64Lookup?.cancel()
        nat64LookupNetwork = null
        publishNat64Prefix(null)
        val cb = networkCallback ?: return
        networkCallback = null
        try {
            (getSystemService(Context.CONNECTIVITY_SERVICE) as? android.net.ConnectivityManager)
                ?.unregisterNetworkCallback(cb)
        } catch (_: Exception) { }
    }

    /**
     * Track screen on/off so the traffic/notification loop can go fully idle
     * while the display is off (battery). SCREEN_ON/SCREEN_OFF/USER_PRESENT are
     * protected system broadcasts, so no receiver-export flag is required.
     */
    private fun registerScreenMonitor() {
        if (screenReceiver != null) return
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
        screenInteractive = pm?.isInteractive ?: true
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                when (intent?.action) {
                    Intent.ACTION_SCREEN_ON, Intent.ACTION_USER_PRESENT -> {
                        screenInteractive = true
                        // The user is about to see the notification — make the
                        // speed live right away instead of waiting ≤2s for the loop.
                        if (currentState == "connected") refreshTrafficNotification()
                    }
                    Intent.ACTION_SCREEN_OFF -> screenInteractive = false
                }
            }
        }
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_USER_PRESENT)
        }
        try {
            registerReceiver(receiver, filter)
            screenReceiver = receiver
        } catch (_: Exception) { }
    }

    private fun unregisterScreenMonitor() {
        val r = screenReceiver ?: return
        screenReceiver = null
        try { unregisterReceiver(r) } catch (_: Exception) { }
    }

    /** One-shot traffic snapshot → notification refresh (fires on screen-on). */
    private fun refreshTrafficNotification() {
        scope.launch {
            try {
                val t = JSONObject(ClashBridge.getTraffic())
                val down = t.optLong("down", 0L)
                val up = t.optLong("up", 0L)
                notify("↓ ${formatSpeed(down)}   ↑ ${formatSpeed(up)}")
            } catch (_: Exception) { }
        }
    }

    /**
     * Poll the mihomo traffic API every 2s and refresh the notification with the
     * live ↓/↑ speed. getTraffic() returns {up,down,...} in bytes-per-second.
     * setOnlyAlertOnce on the notification keeps these updates silent.
     * Skipped entirely while the screen is off (battery): with the display off
     * nobody sees the speed, and the recurring JNI query + notification repost
     * keeps the device from deep idle.
     */
    private fun startTrafficUpdates() {
        trafficJob?.cancel()
        trafficJob = scope.launch {
            var lastText: String? = null
            while (isActive && currentState == "connected") {
                if (screenInteractive) {
                    val text = try {
                        val t = JSONObject(ClashBridge.getTraffic())
                        val down = t.optLong("down", 0L)
                        val up = t.optLong("up", 0L)
                        "↓ ${formatSpeed(down)}   ↑ ${formatSpeed(up)}"
                    } catch (_: Exception) { "" }
                    // Idle traffic produces the same "0 Б/с" line — skip the repost.
                    if (text.isNotEmpty() && text != lastText) {
                        lastText = text
                        notify(text)
                    }
                }
                delay(2000)
            }
        }
    }

    /** Human-readable bytes-per-second (Б/с, КБ/с, МБ/с). */
    private fun formatSpeed(bytesPerSec: Long): String {
        val b = if (bytesPerSec < 0) 0L else bytesPerSec
        return when {
            b < 1024L -> "$b Б/с"
            b < 1024L * 1024L -> String.format(Locale.ROOT, "%.0f КБ/с", b / 1024.0)
            else -> String.format(Locale.ROOT, "%.1f МБ/с", b / (1024.0 * 1024.0))
        }
    }

    private fun cleanupTun() {
        try { tunInterface?.close() } catch (_: Exception) { }
        tunInterface = null
    }

    private fun closeDetachedTunFd(fd: Int) {
        try {
            ParcelFileDescriptor.adoptFd(fd).close()
            appendLog("[service] closed unclaimed core TUN fd=$fd")
        } catch (e: Exception) {
            appendLog("[service] failed to close unclaimed core TUN fd=$fd: ${e.message}")
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        unregisterNetworkMonitor()
        unregisterScreenMonitor()
        trafficJob?.cancel()
        trafficJob = null
        scope.cancel()
        try { ClashBridge.stop() } catch (_: Exception) { }
        cleanupTun()
        // The status is process-wide and can outlive this service instance.
        if (currentState != "error") currentState = "disconnected"
        requestTileUpdate(applicationContext)
    }

    override fun onRevoke() {
        currentState = "disconnected"
        currentError = null
        setShouldRun(applicationContext, false)
        try { ClashBridge.stop() } catch (_: Exception) { }
        cleanupTun()
        stopSelf()
        super.onRevoke()
    }

    // ─── Notification ─────────────────────────────────────────────────────────

    private fun buildNotification(text: String): Notification {
        ensureChannel()
        val intent = Intent(this, MainActivity::class.java)
        val flags = PendingIntent.FLAG_IMMUTABLE
        val pi = PendingIntent.getActivity(this, 0, intent, flags)

        val stopIntent = Intent(this, SlaveVpnService::class.java).apply { action = ACTION_STOP }
        val stopPi = PendingIntent.getService(this, 1, stopIntent, flags)

        val reconnectIntent = Intent(this, SlaveVpnService::class.java).apply { action = ACTION_RECONNECT }
        val reconnectPi = PendingIntent.getService(this, 2, reconnectIntent, flags)

        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(text)
            // Branded status-bar icon: the monochrome SLAVE shield (Android tints
            // it with setColor below) instead of the generic system padlock.
            .setSmallIcon(R.drawable.ic_tile_vpn)
            .setColor(BRAND_COLOR)
            .setContentIntent(pi)
            .setOngoing(true)
            // Speed updates fire every 2s — alert only on the first post so the
            // shade doesn't buzz/peek on every refresh.
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .addAction(android.R.drawable.ic_popup_sync, "Переподключить", reconnectPi)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Отключить", stopPi)

        // Full-colour app logo as the large icon (right side of the notification).
        // Decoded once and cached: the notification is rebuilt every 2s while
        // connected and re-rasterizing the launcher icon each time is wasted CPU.
        try {
            val icon = cachedLargeIcon ?: ContextCompat.getDrawable(this, R.mipmap.ic_launcher)
                ?.toBitmap(width = 128, height = 128)
                ?.also { cachedLargeIcon = it }
            icon?.let { builder.setLargeIcon(it) }
        } catch (_: Exception) { /* fall back to no large icon */ }

        return builder.build()
    }

    private fun notify(text: String) {
        val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(NOTIF_ID, buildNotification(text))
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID, getString(R.string.app_name), NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "Active VPN connection"
            setShowBadge(false)
        }
        nm.createNotificationChannel(channel)
    }
}
