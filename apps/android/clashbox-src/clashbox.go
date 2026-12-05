// Package clashbox is a thin gomobile-bindable wrapper around the mihomo
// (Clash.Meta) core, analogous to sing-box's experimental/libbox. It lets the
// SLAVE VPN Android client run mihomo — which DOES support VLESS Encryption
// (ML-KEM-768 / X25519), unlike the sing-box libbox we shipped before.
//
// Design mirrors ClashMetaForAndroid's embedding contract:
//   - the TUN file descriptor from Android VpnService is passed via the clash
//     config field `tun.file-descriptor` (mihomo opens the TUN from that fd);
//   - sockets the core dials to the proxy server are protected from the TUN via
//     dialer.DefaultSocketHook -> VpnService.protect(fd) (the Protector iface);
//   - config is the SAME Clash YAML our shared generateMihomoConfig emits on
//     Windows, so enc nodes are no longer skipped.
package clashbox

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"runtime"
	"sync"
	"syscall"
	"time"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/adapter/outboundgroup"
	"github.com/metacubex/mihomo/common/utils"
	"github.com/metacubex/mihomo/component/dialer"
	"github.com/metacubex/mihomo/config"
	"github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/hub/executor"
	"github.com/metacubex/mihomo/log"
	"github.com/metacubex/mihomo/tunnel"
	"github.com/metacubex/mihomo/tunnel/statistic"
)

// Protector is implemented in Kotlin. Protect MUST call
// VpnService.protect(fd) so the core's outbound sockets to the proxy server do
// not loop back through the TUN. Returning false is non-fatal (logged upstream).
type Protector interface {
	Protect(fd int) bool
}

var socketProtector Protector

// LogHandler is implemented in Kotlin to receive core log lines (level, message).
type LogHandler interface {
	Log(level string, message string)
}

// Setup initialises the core working directory. Call once before Start.
func Setup(homeDir string) {
	constant.SetHomeDir(homeDir)
}

// SetProtector wires the Android socket protector into the core dialer. Pass a
// non-nil Protector before Start; pass nil to clear.
func SetProtector(p Protector) {
	socketProtector = p
	if p == nil {
		dialer.DefaultSocketHook = nil
		return
	}
	dialer.DefaultSocketHook = func(network, address string, conn syscall.RawConn) error {
		return conn.Control(func(fd uintptr) {
			p.Protect(int(fd))
		})
	}
}

// SetNAT64Prefix publishes the current Android network's DNS64 prefix.
// An empty string clears the previously selected network's prefix.
func SetNAT64Prefix(value string) {
	prefix, err := netip.ParsePrefix(value)
	if err != nil || !prefix.Addr().Is6() || prefix.Bits() != 96 {
		prefix = netip.Prefix{}
	}
	dialer.SetNAT64Prefix(prefix.Masked())
}

var logStop chan struct{}

// StartLogForward subscribes to core logs and forwards them to the handler on a
// background goroutine. Safe to call once; StopLogForward ends it.
func StartLogForward(h LogHandler) {
	if h == nil {
		return
	}
	StopLogForward()
	sub := log.Subscribe()
	stop := make(chan struct{})
	logStop = stop
	go func() {
		defer log.UnSubscribe(sub)
		for {
			select {
			case <-stop:
				return
			case ev, ok := <-sub:
				if !ok {
					return
				}
				h.Log(ev.LogLevel.String(), ev.Payload)
			}
		}
	}()
}

// StopLogForward stops the log forwarding goroutine if running.
func StopLogForward() {
	if logStop != nil {
		close(logStop)
		logStop = nil
	}
}

// Start parses the given Clash config (YAML bytes as a string) and applies it.
// The config must carry tun.file-descriptor set to the VpnService TUN fd.
// Returns the parse error (if any) so the caller can show a SPECIFIC reason —
// e.g. an unusable VLESS encryption string fails here, not silently.
func Start(configContent string) error {
	raw, err := config.UnmarshalRawConfig([]byte(configContent))
	if err != nil {
		return err
	}
	xrayStarted, err := prepareFinalMask(raw.Proxy, socketProtector)
	if err != nil {
		return err
	}
	preferIPv6ProxyEndpoints(raw.Proxy)
	cfg, err := config.ParseRawConfig(raw)
	if err != nil {
		if xrayStarted {
			_ = stopXray()
		}
		return err
	}
	executor.ApplyConfig(cfg, true)
	return nil
}

// Stop shuts the core down (closes TUN, listeners, connections).
func Stop() {
	executor.Shutdown()
	_ = stopXray()
}

// Keep explicitly imported preferences and scope the default to VLESS
// transports with a TCP upstream. The Xray bridge has its own dialer.
func preferIPv6ProxyEndpoints(proxies []map[string]any) {
	if runtime.GOOS != "android" {
		return
	}
	for _, proxy := range proxies {
		if proxy["type"] != "vless" || proxy["ip-version"] != nil {
			continue
		}
		switch proxy["network"] {
		case nil, "", "tcp", "ws", "grpc", "http", "h2", "httpupgrade":
			proxy["ip-version"] = "ipv6-prefer"
		}
	}
}

// Version returns the embedded mihomo core version string.
func Version() string {
	return constant.Version
}

// SelectProxy sets the active member of a `select` proxy group (e.g.
// "SLAVE-SELECT") to `name`. This is exactly what the clash external-controller
// PUT /proxies/{group} does — but our embedding uses executor.ApplyConfig, which
// does NOT start that HTTP controller, so we expose the same operation directly.
// New connections then egress through the chosen server.
func SelectProxy(group, name string) error {
	p, ok := tunnel.Proxies()[group]
	if !ok {
		return fmt.Errorf("proxy group %q not found", group)
	}
	selector, ok := p.Adapter().(outboundgroup.SelectAble)
	if !ok {
		return fmt.Errorf("proxy %q is not a selectable group", group)
	}
	before := CurrentProxy(group)
	if err := selector.Set(name); err != nil {
		// Warnln so it always reaches the in-app Logs (Диагностика→Логи).
		log.Warnln("[slave-select] %s set %q FAILED: %v", group, name, err)
		return err
	}
	// mihomo does NOT re-route already-established connections on a selector
	// change, so drop them — new connections then egress through the chosen
	// node (otherwise keep-alive reuse masks the switch and the IP looks stuck).
	closeAllConnections()
	log.Warnln("[slave-select] %s: %q -> %q (now leaf=%q)", group, before, name, CurrentProxy(group))
	return nil
}

// closeAllConnections drops every tracked connection (same as the clash API
// DELETE /connections) so a proxy switch takes effect immediately.
func closeAllConnections() {
	statistic.DefaultManager.Range(func(c statistic.Tracker) bool {
		_ = c.Close()
		return true
	})
}

// CloseConnection closes a single tracked connection by its id (clash API
// DELETE /connections/{id}). Returns true if a matching connection was found
// and closed. Exposed to the Android plugin's «закрыть соединение» action.
func CloseConnection(id string) bool {
	closed := false
	statistic.DefaultManager.Range(func(c statistic.Tracker) bool {
		if c.ID() == id {
			_ = c.Close()
			closed = true
			return false // stop iterating
		}
		return true
	})
	return closed
}

// CloseAllConnections drops every tracked connection — exported wrapper over the
// internal helper for the «закрыть все» action.
func CloseAllConnections() {
	closeAllConnections()
}

// ─── Telemetry (dashboard) ──────────────────────────────────────────────────

// GetTraffic returns live up/down speed (bytes/s) and cumulative totals as JSON:
// {"up":N,"down":N,"upTotal":N,"downTotal":N}.
func GetTraffic() string {
	up, down := statistic.DefaultManager.Now()
	upTotal, downTotal := statistic.DefaultManager.Total()
	b, err := json.Marshal(map[string]int64{
		"up": up, "down": down, "upTotal": upTotal, "downTotal": downTotal,
	})
	if err != nil {
		return "{}"
	}
	return string(b)
}

// GetConnections returns the clash-API connections snapshot as JSON.
func GetConnections() string {
	b, err := json.Marshal(statistic.DefaultManager.Snapshot())
	if err != nil {
		return "{}"
	}
	return string(b)
}

// ─── Rule providers (RKN bypass lists) ──────────────────────────────────────

type ruleProviderInfo struct {
	Name     string `json:"name"`
	Behavior string `json:"behavior"`
	Count    int    `json:"count"`
	OK       bool   `json:"ok"`
	Error    string `json:"error,omitempty"`
}

// GetRuleProviders returns the current rule-providers (bypass lists) status as
// JSON [{name,behavior,count,ok}] WITHOUT triggering a refresh.
func GetRuleProviders() string {
	var out []ruleProviderInfo
	for name, p := range tunnel.RuleProviders() {
		out = append(out, ruleProviderInfo{
			Name: name, Behavior: fmt.Sprintf("%v", p.Behavior()), Count: p.Count(), OK: true,
		})
	}
	b, err := json.Marshal(out)
	if err != nil {
		return "[]"
	}
	return string(b)
}

// UpdateRuleProviders force-refreshes every rule-provider NOW (same as the clash
// API PUT /providers/rules/{name} for all of them) and returns the resulting
// status JSON [{name,behavior,count,ok,error}]. Used by the "Обновить списки"
// button. Errors per-provider are reported, not fatal.
func UpdateRuleProviders() string {
	var out []ruleProviderInfo
	for name, p := range tunnel.RuleProviders() {
		info := ruleProviderInfo{Name: name, Behavior: fmt.Sprintf("%v", p.Behavior())}
		if err := p.Update(); err != nil {
			info.OK = false
			info.Error = err.Error()
			info.Count = p.Count()
		} else {
			info.OK = true
			info.Count = p.Count()
		}
		out = append(out, info)
	}
	b, err := json.Marshal(out)
	if err != nil {
		return "[]"
	}
	return string(b)
}

// ProbeResultHandler receives one URL test result per leaf in the profile.
type ProbeResultHandler interface {
	IsActive() bool
	Result(name string, delay int)
}

var offlineProbe struct {
	sync.Mutex
	cancel context.CancelFunc
}

// CancelOfflineProbe interrupts in-flight requests before VPN startup or a network switch.
func CancelOfflineProbe() {
	offlineProbe.Lock()
	defer offlineProbe.Unlock()
	if offlineProbe.cancel != nil {
		offlineProbe.cancel()
	}
}

// ProbeOffline checks a compiled profile without applying a tunnel config.
func ProbeOffline(configContent string, protector Protector, handler ProbeResultHandler) error {
	if protector == nil || handler == nil {
		return fmt.Errorf("offline probe callbacks unavailable")
	}
	ctx, cancel := context.WithCancel(context.Background())
	offlineProbe.Lock()
	if offlineProbe.cancel != nil {
		offlineProbe.Unlock()
		cancel()
		return fmt.Errorf("offline probe already running")
	}
	offlineProbe.cancel = cancel
	offlineProbe.Unlock()
	defer func() {
		cancel()
		offlineProbe.Lock()
		offlineProbe.cancel = nil
		offlineProbe.Unlock()
	}()
	if !handler.IsActive() {
		return fmt.Errorf("offline probe canceled")
	}
	raw, err := config.UnmarshalRawConfig([]byte(configContent))
	if err != nil {
		return fmt.Errorf("invalid offline probe profile")
	}

	dialer.DefaultSocketHook = func(_, address string, conn syscall.RawConn) error {
		host, _, _ := net.SplitHostPort(address)
		if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
			// The Xray bridge runs on the app's authenticated local loopback.
			return nil
		}
		bound := false
		if err := conn.Control(func(fd uintptr) { bound = protector.Protect(int(fd)) }); err != nil {
			return err
		}
		if !bound {
			return fmt.Errorf("offline probe network unavailable")
		}
		return nil
	}
	defer func() { dialer.DefaultSocketHook = nil }()
	xrayStarted, err := prepareFinalMask(raw.Proxy, protector)
	if err != nil {
		return err
	}
	preferIPv6ProxyEndpoints(raw.Proxy)
	if xrayStarted {
		defer stopXray()
	}

	const url = "https://www.gstatic.com/generate_204"
	expected, _ := utils.NewUnsignedRanges[uint16]("204")
	jobs := make(chan map[string]any)
	var workers sync.WaitGroup
	for range 4 {
		workers.Go(func() {
			for proxy := range jobs {
				name, _ := proxy["name"].(string)
				if name == "" || ctx.Err() != nil || !handler.IsActive() {
					continue
				}
				switch proxy["type"] {
				case "direct", "reject", "reject-drop", "compatible", "pass", "dns":
					continue
				}
				delay := -1
				if p, err := adapter.ParseProxy(proxy); err == nil {
					deadline, done := context.WithTimeout(ctx, 5*time.Second)
					if ms, err := p.URLTest(deadline, url, expected); err == nil && p.AliveForTestUrl(url) {
						delay = int(ms)
					}
					done()
					_ = p.Close()
				}
				if ctx.Err() == nil && handler.IsActive() {
					handler.Result(name, delay)
				}
			}
		})
	}
	for _, proxy := range raw.Proxy {
		jobs <- proxy
	}
	close(jobs)
	workers.Wait()
	if ctx.Err() != nil || !handler.IsActive() {
		return fmt.Errorf("offline probe canceled")
	}
	return nil
}

// TestDelay measures the latency (ms) of a single proxy via an URL test (same
// as the clash API GET /proxies/{name}/delay). Returns -1 on error/timeout.
func TestDelay(name, url string, timeoutMs int) int {
	p, ok := tunnel.Proxies()[name]
	if !ok {
		return -1
	}
	if url == "" {
		url = "https://www.gstatic.com/generate_204"
	}
	if timeoutMs <= 0 {
		timeoutMs = 5000
	}
	expected, _ := utils.NewUnsignedRanges[uint16]("")
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()
	delay, err := p.URLTest(ctx, url, expected)
	if err != nil {
		return -1
	}
	return int(delay)
}

// CurrentProxy returns the effective active proxy name for a group, resolving
// nested groups (e.g. SLAVE-SELECT → SLAVE-AUTO → "Slave-EE") down to the leaf
// node actually carrying traffic. Returns "" if the group is unknown.
func CurrentProxy(group string) string {
	proxies := tunnel.Proxies()
	name := group
	for i := 0; i < 8; i++ {
		p, ok := proxies[name]
		if !ok {
			return name
		}
		g, ok := p.Adapter().(interface{ Now() string })
		if !ok {
			return name // a real proxy, not a group
		}
		now := g.Now()
		if now == "" || now == name {
			return name
		}
		name = now
	}
	return name
}
