//go:build windows

package main

import (
	"fmt"
	"log"
	"net"
	"os"
	"strings"
	"sync"
	"sync/atomic"

	"golang.org/x/sys/windows"
)

type Manager struct {
	mu          sync.RWMutex
	cfg         DivertConfig
	excludedPID map[uint32]struct{}
	excludedPrt map[uint16]struct{}
	tracker     *ProcTracker
	traffic     *RuleTrafficTracker
	tcpRelay    *TCPRelay
	udpRelay    *UDPRelay
	dll         *WinDivertDLL
	handle      windows.Handle
	selfPID     uint32
	running     bool
	lastError   string
	matchedPkts atomic.Uint64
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
	}
	return nil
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

	filter := fmt.Sprintf("(outbound and !loopback and (tcp or udp)) or (tcp and tcp.SrcPort == %d)", port4)
	if port6 != 0 {
		filter = fmt.Sprintf("%s or (tcp and tcp.SrcPort == %d)", filter, port6)
	}

	h, err := dll.Open(filter, winDivertLayerNetwork, 0, 0)
	if err != nil {
		m.tcpRelay.Stop()
		m.lastError = err.Error()
		return err
	}

	m.dll = dll
	m.handle = h
	m.running = true
	m.lastError = ""

	m.udpRelay.Start(func(isIPv6 bool, inboundPkt []byte, addrData [64]byte) {
		var sendAddr Address
		sendAddr.Data = addrData
		sendAddr.SetOutbound(false)
		sendAddr.SetIPv6(isIPv6)
		sendAddr.SetChecksumFlags(false, false, false)
		if _, sendErr := dll.Send(h, inboundPkt, &sendAddr); sendErr != nil {
			log.Printf("[divert] udp inbound send failed (ipv6=%v): %v", isIPv6, sendErr)
		}
	})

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
	m.mu.Unlock()

	if dll != nil && h != 0 {
		_ = dll.Close(h)
	}
	m.udpRelay.Stop()
	m.tcpRelay.Stop()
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
			if m.isRunning() {
				m.mu.Lock()
				m.lastError = err.Error()
				m.mu.Unlock()
				log.Printf("[divert] recv loop ended: %v", err)
			}
			return
		}
		pkt := append([]byte(nil), buf[:n]...)
		v, err := ParsePacket(pkt)
		if err != nil {
			_, _ = dll.Send(h, pkt, &addr)
			continue
		}

		isV6 := v.Version == 6

		// 处理本地 TCP Relay 返回包：将 SrcIP:SrcPort 还原为原始目标端点
		if v.Protocol == ipProtoTCP && ((v.SrcPort == relay4 && !isV6) || (relay6 != 0 && v.SrcPort == relay6 && isV6)) {
			if entry, ok := m.tcpRelay.GetNAT(isV6, v.DstPort); ok {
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

		pid, ok := m.tracker.ResolvePIDByEndpoint(protoName, isV6, v.SrcIP, v.DstIP, v.SrcPort, v.DstPort)
		if !ok || pid == 0 {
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
			// 仅纯 SYN 包强制创建新连接映射，其余包保留已有 ConnID（不存在时自动补写）
			isPureSYN := (v.TCPFlags&0x02) != 0 && (v.TCPFlags&0x10) == 0
			if isPureSYN {
				m.tcpRelay.PutNATForce(isV6, v.SrcPort, entry)
			} else {
				m.tcpRelay.PutNAT(isV6, v.SrcPort, entry)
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
