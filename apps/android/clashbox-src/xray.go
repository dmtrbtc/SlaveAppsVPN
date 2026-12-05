//go:build xray

package clashbox

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/metacubex/mihomo/component/dialer"
	xnet "github.com/xtls/xray-core/common/net"
	"github.com/xtls/xray-core/core"
	_ "github.com/xtls/xray-core/main/distro/all"
	"github.com/xtls/xray-core/transport/internet"
)

const finalMaskOutbound = "slave-xray-finalmask"

// XrayResolver resolves the upstream on the physical Android network.
type XrayResolver interface {
	// Resolve returns newline-separated addresses from the physical network.
	Resolve(host string) string
}

type xrayHostResolver struct{ XrayResolver }

var xrayResolver atomic.Pointer[xrayHostResolver]

func SetXrayResolver(resolver XrayResolver) {
	xrayResolver.Store(&xrayHostResolver{resolver})
}

func preserveXrayServerName(outbound, stream map[string]any) error {
	settings, _ := outbound["settings"].(map[string]any)
	if targets, ok := settings["vnext"].([]any); ok && len(targets) == 1 {
		settings, _ = targets[0].(map[string]any)
	}
	host, _ := settings["address"].(string)
	if host == "" {
		return errors.New("Missing FinalMask upstream")
	}
	if net.ParseIP(host) != nil {
		return nil
	}
	if security, _ := stream["security"].(string); security == "tls" || security == "reality" {
		key := security + "Settings"
		options, _ := stream[key].(map[string]any)
		if options == nil {
			options = make(map[string]any)
			stream[key] = options
		}
		if options["serverName"] == nil || options["serverName"] == "" {
			options["serverName"] = host
		}
	}
	return nil
}

func realityOutbound(p map[string]any) map[string]any {
	network, flow := p["network"], p["flow"]
	xhttp := network == "xhttp"
	vision := (network == nil || network == "tcp") && flow == "xtls-rprx-vision"
	if p["type"] != "vless" || p["tls"] != true || (!vision && !(xhttp && (flow == nil || flow == ""))) {
		return nil
	}
	for k := range p {
		switch k {
		case "type", "tls", "flow", "uuid", "udp", "name", "server", "port", "servername", "network", "reality-opts", "client-fingerprint", "slave-source", "slave-xray-vision":
		case "packet-encoding":
			if !xhttp || p[k] != "xudp" {
				return nil
			}
		case "xhttp-opts":
			if !xhttp {
				return nil
			}
		default:
			return nil
		}
	}
	o, _ := p["reality-opts"].(map[string]any)
	for k := range o {
		switch k {
		case "public-key", "short-id", "spider-x", "mldsa65-verify", "support-x25519mlkem768":
		case "fragment-client-hello":
			if !xhttp || o[k] != false {
				return nil
			}
		default:
			return nil
		}
	}
	key, _ := o["public-key"].(string)
	sni, _ := p["servername"].(string)
	if key == "" || sni == "" || (!xhttp && o["support-x25519mlkem768"] == false) {
		return nil
	}
	r := map[string]any{"password": key, "serverName": sni}
	for src, dst := range map[string]string{"short-id": "shortId", "spider-x": "spiderX", "mldsa65-verify": "mldsa65Verify"} {
		if v, ok := o[src]; ok {
			r[dst] = v
		}
	}
	if fp, ok := p["client-fingerprint"].(string); ok {
		r["fingerprint"] = fp
	}
	stream := map[string]any{"network": "tcp", "security": "reality", "realitySettings": r}
	user := map[string]any{"id": p["uuid"], "encryption": "none"}
	if xhttp {
		options, _ := p["xhttp-opts"].(map[string]any)
		for k, value := range options {
			_, text := value.(string)
			if !text || (k != "path" && k != "mode" && k != "host") {
				return nil
			}
		}
		switch options["mode"] {
		case nil, "", "auto", "packet-up", "stream-up", "stream-one":
		default:
			return nil
		}
		stream["network"], stream["xhttpSettings"] = "xhttp", options
	} else {
		user["flow"] = flow
	}
	node := map[string]any{"address": p["server"], "port": p["port"], "users": []any{user}}
	return map[string]any{"protocol": "vless", "settings": map[string]any{"vnext": []any{node}}, "streamSettings": stream}
}

func prepareFinalMask(proxies []map[string]any, protector Protector) (bool, error) {
	var inbounds, outbounds, rules []map[string]any
	for _, proxy := range proxies {
		value, exists := proxy[finalMaskOutbound]
		converted := false
		if !exists {
			if proxy["slave-xray-vision"] != true {
				continue
			}
			v := realityOutbound(proxy)
			if v == nil {
				continue
			}
			value, converted = v, true
		}
		outbound, ok := value.(map[string]any)
		if !ok {
			return false, errors.New("Invalid FinalMask outbound")
		}
		stream, _ := outbound["streamSettings"].(map[string]any)
		mask, _ := stream["finalmask"].(map[string]any)
		tcp, _ := mask["tcp"].([]any)
		sockopt, _ := stream["sockopt"].(map[string]any)
		network, security := stream["network"], stream["security"]
		if outbound["protocol"] != "vless" || (!converted && len(tcp) == 0) ||
			(network != nil && network != "raw" && network != "tcp" && !(converted && network == "xhttp")) ||
			(security != nil && security != "none" && security != "tls" && security != "reality") ||
			outbound["proxySettings"] != nil || sockopt["dialerProxy"] != nil {
			return false, errors.New("FinalMask requires a standalone VLESS/TCP outbound")
		}
		if err := preserveXrayServerName(outbound, stream); err != nil {
			if converted {
				continue
			}
			return false, err
		}
		listener, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			return false, errors.New("FinalMask loopback port unavailable")
		}
		port := listener.Addr().(*net.TCPAddr).Port
		_ = listener.Close()
		secret := make([]byte, 24)
		if _, err := rand.Read(secret); err != nil {
			return false, errors.New("FinalMask loopback credentials unavailable")
		}
		password := base64.RawURLEncoding.EncodeToString(secret)
		name := proxy["name"]
		udp := converted && proxy["udp"] == true
		inboundTag, outboundTag := "in-"+password, "out-"+password
		outbound["tag"] = outboundTag
		inbounds = append(inbounds, map[string]any{
			"tag": inboundTag, "listen": "127.0.0.1", "port": port, "protocol": "socks",
			"settings": map[string]any{"auth": "password", "udp": udp, "accounts": []map[string]string{{"user": "slave", "pass": password}}},
		})
		outbounds = append(outbounds, outbound)
		rules = append(rules, map[string]any{"type": "field", "inboundTag": []string{inboundTag}, "outboundTag": outboundTag})
		clear(proxy)
		proxy["name"], proxy["type"], proxy["server"], proxy["port"] = name, "socks5", "127.0.0.1", port
		proxy["username"], proxy["password"], proxy["udp"] = "slave", password, udp
	}
	if len(inbounds) == 0 {
		return false, nil
	}
	outbounds = append([]map[string]any{{"tag": "reject", "protocol": "blackhole"}}, outbounds...)
	config, err := json.Marshal(map[string]any{"log": map[string]any{"loglevel": "none"}, "inbounds": inbounds,
		"outbounds": outbounds, "routing": map[string]any{"rules": rules}})
	if err != nil {
		return false, errors.New("Invalid FinalMask bridge configuration")
	}
	if err := startXray(string(config), protector); err != nil {
		return false, err
	}
	return true, nil
}

type protectedXrayDialer struct {
	protector Protector
}

// Delegate each numeric TCP attempt to Xray so socket protection and its
// transport options also apply to the fallback address.
type xrayEndpointDialer struct{ internet.DefaultSystemDialer }

func (d *xrayEndpointDialer) Dial(ctx context.Context, src xnet.Address, dest xnet.Destination, opts *internet.SocketConfig) (net.Conn, error) {
	if dest.Network != xnet.Network_TCP || !dest.Address.Family().IsDomain() {
		return d.DefaultSystemDialer.Dial(ctx, src, dest, opts)
	}
	dns := xrayResolver.Load()
	if dns == nil || dns.XrayResolver == nil {
		return nil, errors.New("Xray physical DNS unavailable")
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	addresses := make(chan []netip.Addr, 1)
	go func() { addresses <- xrayEndpointAddresses(dns.Resolve(dest.Address.Domain())) }()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case ips := <-addresses:
		if len(ips) == 0 {
			return nil, errors.New("Xray upstream DNS failed")
		}
		return dialer.DialTCPAddresses(ctx, ips, strconv.Itoa(int(dest.Port)), func(ctx context.Context, _, address string) (net.Conn, error) {
			host, _, err := net.SplitHostPort(address)
			if err != nil {
				return nil, err
			}
			attempt := dest
			attempt.Address = xnet.ParseAddress(host)
			return d.DefaultSystemDialer.Dial(ctx, src, attempt, opts)
		})
	}
}

func xrayEndpointAddresses(resolved string) []netip.Addr {
	var ipv6, ipv4 []netip.Addr
	seen := make(map[netip.Addr]bool)
	for _, line := range strings.Fields(resolved) {
		if ip, err := netip.ParseAddr(line); err == nil && !seen[ip.Unmap()] {
			ip = ip.Unmap()
			if ip.Is6() {
				ipv6 = append(ipv6, ip)
			} else {
				ipv4 = append(ipv4, ip)
			}
			seen[ip] = true
		}
	}
	return append(ipv6, ipv4...)
}

var xrayDialer atomic.Pointer[protectedXrayDialer]
var xrayControllerOnce sync.Once
var xrayControllerError error
var xrayMu sync.Mutex
var xrayCore *core.Instance

// startXray starts a local FinalMask bridge in the VPN service's process.
func startXray(config string, protector Protector) error {
	xrayMu.Lock()
	defer xrayMu.Unlock()
	if xrayCore != nil || protector == nil {
		return errors.New("Xray cannot start without a VPN socket protector or while running")
	}
	xrayControllerOnce.Do(func() {
		xrayControllerError = internet.RegisterDialerController(protectXraySocket)
		if xrayControllerError == nil {
			internet.UseAlternativeSystemDialer(&xrayEndpointDialer{})
		}
	})
	if xrayControllerError != nil {
		return errors.New("Xray socket protector registration failed")
	}
	parsed, err := core.LoadConfig("json", strings.NewReader(config))
	if err != nil {
		return errors.New("Invalid Xray FinalMask configuration")
	}
	instance, err := core.New(parsed)
	if err != nil {
		return errors.New("Xray FinalMask initialization failed")
	}
	xrayDialer.Store(&protectedXrayDialer{protector})
	if err := instance.Start(); err != nil {
		_ = instance.Close()
		xrayDialer.Store(nil)
		return errors.New("Xray FinalMask startup failed")
	}
	xrayCore = instance
	return nil
}

func protectXraySocket(_, _ string, conn syscall.RawConn) error {
	dialer := xrayDialer.Load()
	if dialer == nil {
		return errors.New("Xray VPN socket protector unavailable")
	}
	protected := false
	if err := conn.Control(func(fd uintptr) {
		protected = dialer.protector.Protect(int(fd))
	}); err != nil {
		return err
	}
	if !protected {
		return errors.New("Xray socket protection failed")
	}
	return nil
}

// stopXray releases the local bridge before the next VPN connection.
func stopXray() error {
	xrayMu.Lock()
	defer xrayMu.Unlock()
	if xrayCore == nil {
		return nil
	}
	err := xrayCore.Close()
	xrayCore = nil
	xrayDialer.Store(nil)
	if err != nil {
		return errors.New("Xray FinalMask shutdown failed")
	}
	return nil
}
