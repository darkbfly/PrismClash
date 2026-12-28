//go:build windows

package main

import (
	"fmt"
	"log"
	"net"
	"os"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sys/windows"
)

const (
	tcpPIDCacheMaxEntries = 4096
	tcpPIDCacheTTL        = 60 * time.Second
	unresolvedLogInterval = 10 * time.Second
)

type tcpFlowKey struct {
	isIPv6  bool
	srcPort uint16
	dstIP   [16]byte
	dstPort uint16
}

type tcpPIDEntry struct {
	pid      uint32
	lastSeen time.Time
}

type tcpPIDCache struct {
	mu      sync.Mutex
	entries map[tcpFlowKey]tcpPIDEntry
}

func newTCPPIDCache() *tcpPIDCache {
	return &tcpPIDCache{
		entries: make(map[tcpFlowKey]tcpPIDEntry, 256),
	}
}

func makeTCPFlowKey(isIPv6 bool, srcPort uint16, dstIP net.IP, dstPort uint16) tcpFlowKey {
	var ip [16]byte
	if ip16 := dstIP.To16(); ip16 != nil {
		copy(ip[:], ip16)
	}
	return tcpFlowKey{
		isIPv6:  isIPv6,
		srcPort: srcPort,
		dstIP:   ip,
		dstPort: dstPort,
	}
}

func (c *tcpPIDCache) get(key tcpFlowKey, now time.Time) (uint32, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	ent, ok := c.entries[key]
	if !ok {
		return 0, false
	}
	if now.Sub(ent.lastSeen) > tcpPIDCacheTTL {
		delete(c.entries, key)
		return 0, false
	}
	ent.lastSeen = now
	c.entries[key] = ent
	return ent.pid, true
}

func (c *tcpPIDCache) put(key tcpFlowKey, pid uint32, now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.entries) >= tcpPIDCacheMaxEntries {
		for k, ent := range c.entries {
			if now.Sub(ent.lastSeen) > tcpPIDCacheTTL {
				delete(c.entries, k)
			}
		}
		if len(c.entries) >= tcpPIDCacheMaxEntries {
			c.entries = make(map[tcpFlowKey]tcpPIDEntry, 256)
		}
	}
	c.entries[key] = tcpPIDEntry{pid: pid, lastSeen: now}
}

func (c *tcpPIDCache) reset() {
	c.mu.Lock()
	c.entries = make(map[tcpFlowKey]tcpPIDEntry, 256)
	c.mu.Unlock()
}

type Manager struct {
	mu             sync.RWMutex
	cfg            DivertConfig
	excludedPID    map[uint32]struct{}
	excludedPrt    map[uint16]struct{}
	tracker        *ProcTracker
	traffic        *RuleTrafficTracker
	tcpRelay       *TCPRelay
	udpRelay       *UDPRelay
	tcpPIDCache    *tcpPIDCache
	dll            *WinDivertDLL
	handle         windows.Handle
	desiredFilter  string
	selfPID        uint32
	running        bool
	lastError      string
	matchedPkts    atomic.Uint64
	unresolvedPkts atomic.Uint64
	lastUnresLogNs atomic.Int64
}

func NewManager() *Manager {
	traffic := NewRuleTrafficTracker()
	tcpRelay := NewTCPRelay(traffic.Add)
	tcpRelay.SetTargetRecorder(traffic.RecordTarget)
	return &Manager{
		excludedPID: make(map[uint32]struct{}),
		excludedPrt: make(map[uint16]struct{}),
		tracker:     NewProcTracker(),
		traffic:     traffic,
		tcpRelay:    tcpRelay,
		udpRelay:    NewUDPRelay(traffic.Add),
		tcpPIDCache: newTCPPIDCache(),
		selfPID:     uint32(os.Getpid()),
	}
}

func (m *Manager) ApplyConfig(cfg DivertConfig) error {
	pidSet := make(map[uint32]struct{}, len(cfg.ExcludedPIDs)+1)
	pidSet[m.selfPID] = struct{}{}
	for _, p := range cfg.ExcludedPIDs {
		if p != 0 {
			pidSet[p] = struct{}{}
		}
	}

	portSet := make(map[uint16]struct{}, len(cfg.ExcludedPorts))
	for _, pt := range cfg.ExcludedPorts {
		if pt != 0 {
			portSet[pt] = struct{}{}
		}
	}

	m.mu.Lock()
	m.cfg = cfg
	m.excludedPID = pidSet
	m.excludedPrt = portSet
	wasRunning := m.running
	m.mu.Unlock()

	if cfg.Enabled && !wasRunning {
		return m.Start()
	}
	if !cfg.Enabled && wasRunning {
		m.Stop()
		return nil
	}
	if cfg.Enabled && wasRunning {
		return m.reloadFilterIfNeeded()
	}
	return nil
}

func buildDivertFilters(port4, port6 uint16, bypassPrivate bool, excludedPorts map[uint16]struct{}) (optimizedFilter, baseFilter string) {
	baseFilter = fmt.Sprintf("(outbound and !loopback and (tcp or udp)) or (tcp and tcp.SrcPort == %d)", port4)
	if port6 != 0 {
		baseFilter = fmt.Sprintf("%s or (tcp and tcp.SrcPort == %d)", baseFilter, port6)
	}

	outboundFilter := "outbound and !loopback and (tcp or udp)"
	if len(excludedPorts) > 0 {
		ports := make([]int, 0, len(excludedPorts))
		for pt := range excludedPorts {
			if pt != 0 {
				ports = append(ports, int(pt))
			}
		}
		sort.Ints(ports)
		for i, pt := range ports {
			if i >= 16 {
				break
			}
			// WinDivert 2.2 filter parser does not allow negating parenthesized groups like !(a and b).
			outboundFilter = fmt.Sprintf("%s and (!tcp or tcp.DstPort != %d) and (!udp or udp.DstPort != %d)", outboundFilter, pt, pt)
		}
	}
	if bypassPrivate {
		outboundFilter = fmt.Sprintf(
			"(%s) and (ipv6 or ((ip.DstAddr < 10.0.0.0 or ip.DstAddr > 10.255.255.255) and (ip.DstAddr < 172.16.0.0 or ip.DstAddr > 172.31.255.255) and (ip.DstAddr < 192.168.0.0 or ip.DstAddr > 192.168.255.255)))",
			outboundFilter,
		)
	}

	optimizedFilter = fmt.Sprintf("(%s) or (tcp and tcp.SrcPort == %d)", outboundFilter, port4)
	if port6 != 0 {
		optimizedFilter = fmt.Sprintf("%s or (tcp and tcp.SrcPort == %d)", optimizedFilter, port6)
	}
	return optimizedFilter, baseFilter
}

func (m *Manager) openDivertHandle(dll *WinDivertDLL, optimizedFilter, baseFilter string) (windows.Handle, string, error) {
	usedFilter := optimizedFilter
	h, err := dll.Open(optimizedFilter, winDivertLayerNetwork, 0, 0)
	if err != nil {
		log.Printf("[divert] open optimized filter failed (%v), retrying base filter", err)
		usedFilter = baseFilter
		h, err = dll.Open(baseFilter, winDivertLayerNetwork, 0, 0)
		if err != nil {
			return 0, "", err
		}
	}

	if err := dll.SetParam(h, winDivertParamQueueLength, defaultDivertQueueLength); err != nil {
		log.Printf("[divert] set queue length param failed: %v", err)
	}
	if err := dll.SetParam(h, winDivertParamQueueTime, defaultDivertQueueTimeMs); err != nil {
		log.Printf("[divert] set queue time param failed: %v", err)
	}
	if err := dll.SetParam(h, winDivertParamQueueSize, defaultDivertQueueSizeByte); err != nil {
		log.Printf("[divert] set queue size param failed: %v", err)
	}
	return h, usedFilter, nil
}

// reloadFilterIfNeeded 在 BypassPrivateNetwork 或 ExcludedPorts 变化时无感重建 WinDivert 句柄，不中断已有连接。
func (m *Manager) reloadFilterIfNeeded() error {
	port4, port6 := m.tcpRelay.Ports()
	m.mu.Lock()
	if !m.running || m.dll == nil {
		m.mu.Unlock()
		return nil
	}
	optimizedFilter, baseFilter := buildDivertFilters(port4, port6, m.cfg.BypassPrivateNetwork, m.excludedPrt)
	if optimizedFilter == m.desiredFilter {
		m.mu.Unlock()
		return nil
	}
	dll := m.dll
	oldHandle := m.handle
	newHandle, _, err := m.openDivertHandle(dll, optimizedFilter, baseFilter)
	if err != nil {
		m.mu.Unlock()
		log.Printf("[divert] reload filter failed (keeping current filter): %v", err)
		return nil
	}
	m.handle = newHandle
	m.desiredFilter = optimizedFilter
	m.mu.Unlock()

	if oldHandle != 0 {
		_ = dll.Close(oldHandle)
	}
	go m.packetLoop(dll, newHandle, port4, port6)
	log.Printf("[divert] filter reloaded (relay4=%d relay6=%d)", port4, port6)
	return nil
}

func (m *Manager) isHandleActive(h windows.Handle) bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.running && m.handle == h
}

func (m *Manager) sendInboundUDP(isIPv6 bool, inboundPkt []byte, addrData [64]byte) {
	m.mu.RLock()
	dll := m.dll
	h := m.handle
	running := m.running
	m.mu.RUnlock()
	if !running || dll == nil || h == 0 {
		return
	}
	var sendAddr Address
	sendAddr.Data = addrData
	sendAddr.SetOutbound(false)
	sendAddr.SetIPv6(isIPv6)
	sendAddr.SetChecksumFlags(false, false, false)
	if _, sendErr := dll.Send(h, inboundPkt, &sendAddr); sendErr != nil {
		log.Printf("[divert] udp inbound send failed (ipv6=%v): %v", isIPv6, sendErr)
	}
}

func (m *Manager) Start() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.running {
		return nil
	}

	dll, err := LoadWinDivert()
	if err != nil {
		m.lastError = err.Error()
		return err
	}

	port4, port6, err := m.tcpRelay.Start()
	if err != nil {
		m.lastError = err.Error()
		return fmt.Errorf("start tcp relay: %w", err)
	}

	optimizedFilter, baseFilter := buildDivertFilters(port4, port6, m.cfg.BypassPrivateNetwork, m.excludedPrt)
	h, _, err := m.openDivertHandle(dll, optimizedFilter, baseFilter)
	if err != nil {
		m.tcpRelay.Stop()
		m.lastError = err.Error()
		return err
	}

	m.dll = dll
	m.handle = h
	m.desiredFilter = optimizedFilter
	m.running = true
	m.lastError = ""

	m.udpRelay.Start(m.sendInboundUDP)

	go m.packetLoop(dll, h, port4, port6)
	log.Printf("[divert] started (relay4=%d relay6=%d)", port4, port6)
	return nil
}

func (m *Manager) Stop() {
	m.mu.Lock()
	if !m.running {
		m.mu.Unlock()
		return
	}
	dll := m.dll
	h := m.handle
	m.running = false
	m.handle = 0
	m.desiredFilter = ""
	m.mu.Unlock()

	if dll != nil && h != 0 {
		_ = dll.Close(h)
	}
	m.udpRelay.Stop()
	m.tcpRelay.Stop()
	m.tcpPIDCache.reset()
	m.traffic.Reset()
	log.Println("[divert] stopped")
}

func (m *Manager) Status() StatusReport {
	m.mu.RLock()
	running := m.running
	driverLoaded := m.dll != nil && running
	errStr := m.lastError
	rules := m.cfg.Rules
	m.mu.RUnlock()

	p4, p6 := m.tcpRelay.Ports()
	ruleStats := m.traffic.Snapshot()
	for ruleID, count := range m.tcpRelay.RuleConnCounts() {
		st := ruleStats[ruleID]
		st.ActiveTCPConns = count
		ruleStats[ruleID] = st
	}
	for ruleID, count := range m.udpRelay.RuleSessionCounts() {
		st := ruleStats[ruleID]
		st.ActiveUDPSessions = count
		ruleStats[ruleID] = st
	}
	if running {
		for ruleID, pids := range m.tracker.MatchAllPIDs(rules) {
			st := ruleStats[ruleID]
			st.MatchedPIDs = pids
			ruleStats[ruleID] = st
		}
	}

	return StatusReport{
		Running:           running,
		DriverLoaded:      driverLoaded,
		SidecarPID:        int(m.selfPID),
		TCPRelayPort:      p4,
		TCPRelayPort6:     p6,
		MatchedPackets:    m.matchedPkts.Load(),
		ActiveUDPSessions: m.udpRelay.SessionCount(),
		RuleStats:         ruleStats,
		Error:             errStr,
	}
}

func (m *Manager) isRunning() bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.running
}

func (m *Manager) snapshotConfig() (DivertConfig, map[uint32]struct{}, map[uint16]struct{}) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.cfg, m.excludedPID, m.excludedPrt
}

func shouldBypassAddress(dstIP net.IP, bypassPrivate bool) bool {
	if dstIP.IsLoopback() || dstIP.IsMulticast() || dstIP.IsLinkLocalUnicast() || dstIP.IsLinkLocalMulticast() || dstIP.Equal(net.IPv4bcast) {
		return true
	}
	if bypassPrivate && dstIP.IsPrivate() {
		return true
	}
	return false
}

func (m *Manager) packetLoop(dll *WinDivertDLL, h windows.Handle, relay4, relay6 uint16) {
	buf := make([]byte, 64*1024)
	var addr Address

	for {
		n, err := dll.Recv(h, buf, &addr)
		if err != nil {
			if m.isHandleActive(h) {
				m.mu.Lock()
				m.lastError = err.Error()
				m.mu.Unlock()
				log.Printf("[divert] recv loop ended: %v", err)
			}
			return
		}
		pkt := buf[:n]
		v, err := ParsePacket(pkt)
		if err != nil {
			_, _ = dll.Send(h, pkt, &addr)
			continue
		}

		isV6 := v.Version == 6

		// 处理本地 TCP Relay 返回包：将 SrcIP:SrcPort 还原为原始目标端点
		if v.Protocol == ipProtoTCP && ((v.SrcPort == relay4 && !isV6) || (relay6 != 0 && v.SrcPort == relay6 && isV6)) {
			if entry, ok := m.tcpRelay.GetNAT(isV6, v.DstIP, v.DstPort); ok {
				RewriteEndpoints(pkt, v, entry.OrigDstIP, entry.SrcIP, entry.OrigDstPort, entry.SrcPort)
			}
			addr.SetOutbound(false)
			addr.SetIPv6(isV6)
			addr.SetChecksumFlags(false, false, false)
			if _, sendErr := dll.Send(h, pkt, &addr); sendErr != nil {
				log.Printf("[divert] tcp inbound send failed (ipv6=%v dstPort=%d): %v", isV6, v.DstPort, sendErr)
			}
			continue
		}

		if isV6 && relay6 == 0 && v.Protocol == ipProtoTCP {
			_, _ = dll.Send(h, pkt, &addr)
			continue
		}

		cfg, excludedPIDs, excludedPorts := m.snapshotConfig()

		if shouldBypassAddress(v.DstIP, cfg.BypassPrivateNetwork) {
			_, _ = dll.Send(h, pkt, &addr)
			continue
		}
		if _, isProxyPort := excludedPorts[v.DstPort]; isProxyPort && (v.DstIP.IsLoopback() || v.DstIP.IsUnspecified() || v.DstIP.Equal(v.SrcIP)) {
			_, _ = dll.Send(h, pkt, &addr)
			continue
		}

		protoName := "tcp"
		if v.Protocol == ipProtoUDP {
			protoName = "udp"
		}

		isPureSYN := v.Protocol == ipProtoTCP && (v.TCPFlags&0x02) != 0 && (v.TCPFlags&0x10) == 0
		pid, ok := m.resolvePacketPID(protoName, isV6, isPureSYN, v.SrcIP, v.DstIP, v.SrcPort, v.DstPort)
		if !ok || pid == 0 {
			m.recordUnresolvedPacket(protoName, v.DstIP, v.DstPort)
			_, _ = dll.Send(h, pkt, &addr)
			continue
		}
		if _, excluded := excludedPIDs[pid]; excluded {
			_, _ = dll.Send(h, pkt, &addr)
			continue
		}

		rule, matched := m.tracker.MatchProcessRules(pid, cfg.Rules, protoName, v.DstIP, v.DstPort)
		if !matched {
			_, _ = dll.Send(h, pkt, &addr)
			continue
		}

		m.matchedPkts.Add(1)
		m.traffic.RecordPID(rule.ID, pid)

		switch strings.ToLower(rule.Action) {
		case "reject":
			continue
		case "direct":
			_, _ = dll.Send(h, pkt, &addr)
			continue
		}

		targetPort := rule.TargetPort
		if targetPort <= 0 || targetPort > 65535 {
			_, _ = dll.Send(h, pkt, &addr)
			continue
		}

		switch v.Protocol {
		case ipProtoTCP:
			targetRelayPort := relay4
			if isV6 {
				targetRelayPort = relay6
			}
			entry := TCPNatEntry{
				RuleID:      rule.ID,
				SrcIP:       v.SrcIP,
				SrcPort:     v.SrcPort,
				OrigDstIP:   v.DstIP,
				OrigDstPort: v.DstPort,
				TargetPort:  targetPort,
			}
			// 仅纯 SYN 包强制创建新连接映射；非 SYN 包仅在已有匹配 NAT 时重定向，避免中途劫持开启分流前的存量连接
			if isPureSYN {
				m.tcpRelay.PutNATForce(isV6, v.SrcIP, v.SrcPort, entry)
			} else if !m.tcpRelay.TouchNAT(isV6, v.SrcIP, v.SrcPort, v.DstIP, v.DstPort, targetPort) {
				_, _ = dll.Send(h, pkt, &addr)
				continue
			}
			RewriteEndpoints(pkt, v, v.SrcIP, v.SrcIP, v.SrcPort, targetRelayPort)
			addr.SetOutbound(false)
			addr.SetIPv6(isV6)
			addr.SetChecksumFlags(false, false, false)
			if _, sendErr := dll.Send(h, pkt, &addr); sendErr != nil {
				log.Printf("[divert] tcp outbound redirect send failed (ipv6=%v pid=%d dst=%v:%d): %v", isV6, pid, v.DstIP, v.DstPort, sendErr)
			}
		case ipProtoUDP:
			if err := m.udpRelay.Forward(rule.ID, isV6, pid, v.SrcIP, v.SrcPort, v.DstIP, v.DstPort, targetPort, addr.Data, v.Payload); err != nil {
				log.Printf("[divert] udp forward pid=%d ipv6=%v failed: %v", pid, isV6, err)
			}
		}
	}
}

func (m *Manager) resolvePacketPID(protoName string, isV6, isPureSYN bool, srcIP, dstIP net.IP, srcPort, dstPort uint16) (uint32, bool) {
	pid, ok := m.tracker.ResolvePIDByEndpoint(protoName, isV6, srcIP, dstIP, srcPort, dstPort)
	if protoName != "tcp" {
		return pid, ok
	}

	now := time.Now()
	key := makeTCPFlowKey(isV6, srcPort, dstIP, dstPort)
	if ok && pid != 0 {
		m.tcpPIDCache.put(key, pid, now)
		return pid, true
	}

	// 纯 SYN 建连瞬间可能出现协议栈表尚未登记的竞态，短延迟重试两次
	if isPureSYN {
		for _, delay := range []time.Duration{50 * time.Microsecond, 100 * time.Microsecond} {
			time.Sleep(delay)
			if pid, ok = m.tracker.ResolvePIDByEndpoint(protoName, isV6, srcIP, dstIP, srcPort, dstPort); ok && pid != 0 {
				m.tcpPIDCache.put(key, pid, time.Now())
				return pid, true
			}
		}
		return 0, false
	}

	// 非 SYN 包在短连接收尾或竞态查表失败时回退复用同五元组缓存
	return m.tcpPIDCache.get(key, now)
}

func (m *Manager) recordUnresolvedPacket(protoName string, dstIP net.IP, dstPort uint16) {
	total := m.unresolvedPkts.Add(1)
	nowNs := time.Now().UnixNano()
	lastNs := m.lastUnresLogNs.Load()
	if nowNs-lastNs >= int64(unresolvedLogInterval) && m.lastUnresLogNs.CompareAndSwap(lastNs, nowNs) {
		log.Printf("[divert] unresolved pid total=%d latest=%s %v:%d", total, protoName, dstIP, dstPort)
	}
}
