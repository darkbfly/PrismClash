package main

import (
	"fmt"
	"io"
	"log"
	"net"
	"sync"
	"sync/atomic"
	"time"
)

var tcpRelayBufPool = sync.Pool{
	New: func() any {
		buf := make([]byte, 32*1024)
		return &buf
	},
}

type TCPNatKey struct {
	IsIPv6  bool
	SrcIP   [16]byte
	SrcPort uint16
}

func makeTCPNatKey(isIPv6 bool, srcIP net.IP, srcPort uint16) TCPNatKey {
	var ip [16]byte
	if ip16 := srcIP.To16(); ip16 != nil {
		copy(ip[:], ip16)
	}
	return TCPNatKey{
		IsIPv6:  isIPv6,
		SrcIP:   ip,
		SrcPort: srcPort,
	}
}

type TCPNatEntry struct {
	ConnID      uint64
	RuleID      string
	RuleName    string
	PID         uint32
	ProcessName string
	ProcessPath string
	SrcIP       net.IP
	SrcPort     uint16
	OrigDstIP   net.IP
	OrigDstPort uint16
	TargetPort  int
	CreatedAt   time.Time
	LastActive  time.Time
	Accepted    bool
}

// TCPRelay 同时维护 IPv4 与 IPv6 本地透明中继监听。
type TCPRelay struct {
	mu          sync.RWMutex
	natTab      map[TCPNatKey]TCPNatEntry
	activeConns map[string]int
	nextConnID  atomic.Uint64
	listener4   net.Listener
	listener6   net.Listener
	port4       uint16
	port6       uint16
	onTraffic   func(ruleID string, upload, download uint64)
	onTarget    func(ruleID string, target string)
	flowOwners  *FlowOwnerRegistry
	dnsCache    *ReverseDNSCache
	stopCh      chan struct{}
}

func NewTCPRelay(onTraffic func(ruleID string, upload, download uint64)) *TCPRelay {
	return &TCPRelay{
		natTab:      make(map[TCPNatKey]TCPNatEntry),
		activeConns: make(map[string]int),
		onTraffic:   onTraffic,
	}
}

func (r *TCPRelay) SetTargetRecorder(fn func(ruleID string, target string)) {
	r.mu.Lock()
	r.onTarget = fn
	r.mu.Unlock()
}

func (r *TCPRelay) SetFlowOwners(reg *FlowOwnerRegistry) {
	r.mu.Lock()
	r.flowOwners = reg
	r.mu.Unlock()
}

func (r *TCPRelay) SetDNSCache(cache *ReverseDNSCache) {
	r.mu.Lock()
	r.dnsCache = cache
	r.mu.Unlock()
}

func (r *TCPRelay) Start() (port4 uint16, port6 uint16, err error) {
	ln4, err := net.Listen("tcp4", "0.0.0.0:0")
	if err != nil {
		return 0, 0, err
	}
	p4 := uint16(ln4.Addr().(*net.TCPAddr).Port)

	var ln6 net.Listener
	var p6 uint16
	if l6, err6 := net.Listen("tcp6", "[::]:0"); err6 == nil {
		ln6 = l6
		p6 = uint16(l6.Addr().(*net.TCPAddr).Port)
	} else {
		log.Printf("[tcp-relay] ipv6 listener unavailable (degraded to ipv4 only): %v", err6)
	}

	stopCh := make(chan struct{})
	r.mu.Lock()
	r.listener4 = ln4
	r.listener6 = ln6
	r.port4 = p4
	r.port6 = p6
	r.stopCh = stopCh
	r.mu.Unlock()

	go r.acceptLoop(ln4, false)
	if ln6 != nil {
		go r.acceptLoop(ln6, true)
	}
	go r.natGCLoop(stopCh)
	return p4, p6, nil
}

func (r *TCPRelay) Stop() {
	r.mu.Lock()
	ln4 := r.listener4
	ln6 := r.listener6
	stopCh := r.stopCh
	r.listener4 = nil
	r.listener6 = nil
	r.port4 = 0
	r.port6 = 0
	r.stopCh = nil
	r.natTab = make(map[TCPNatKey]TCPNatEntry)
	r.mu.Unlock()

	if stopCh != nil {
		close(stopCh)
	}
	if ln4 != nil {
		_ = ln4.Close()
	}
	if ln6 != nil {
		_ = ln6.Close()
	}
}

func (r *TCPRelay) natGCLoop(stopCh <-chan struct{}) {
	ticker := time.NewTicker(60 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-stopCh:
			return
		case <-ticker.C:
			r.sweepStaleNAT(time.Now().Add(-2 * time.Minute))
		}
	}
}

// sweepStaleNAT 仅清理未被 handleConn 接管且超时不活跃的孤儿 NAT 项；
// 已被接管的活跃连接由 handleConn 退出时的 defer deleteNATIfMatch 精准清理，避免长连接被误删。
func (r *TCPRelay) sweepStaleNAT(cutoff time.Time) {
	r.mu.Lock()
	for k, entry := range r.natTab {
		if entry.Accepted {
			continue
		}
		last := entry.LastActive
		if last.IsZero() {
			last = entry.CreatedAt
		}
		if !last.IsZero() && last.Before(cutoff) {
			delete(r.natTab, k)
		}
	}
	r.mu.Unlock()
}

func (r *TCPRelay) Ports() (uint16, uint16) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.port4, r.port6
}

func (r *TCPRelay) RuleConnCounts() map[string]int {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make(map[string]int, len(r.activeConns))
	for ruleID, count := range r.activeConns {
		if count > 0 {
			out[ruleID] = count
		}
	}
	return out
}

func (r *TCPRelay) trackConn(ruleID string, delta int) {
	if ruleID == "" {
		return
	}
	r.mu.Lock()
	next := r.activeConns[ruleID] + delta
	if next <= 0 {
		delete(r.activeConns, ruleID)
	} else {
		r.activeConns[ruleID] = next
	}
	r.mu.Unlock()
}

func (r *TCPRelay) PutNAT(isIPv6 bool, srcIP net.IP, srcPort uint16, entry TCPNatEntry) {
	key := makeTCPNatKey(isIPv6, srcIP, srcPort)
	now := time.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	if cur, ok := r.natTab[key]; ok &&
		cur.OrigDstPort == entry.OrigDstPort &&
		cur.TargetPort == entry.TargetPort &&
		cur.OrigDstIP.Equal(entry.OrigDstIP) &&
		cur.SrcIP.Equal(entry.SrcIP) {
		// 同一连接的后续包保留原 ConnID、Accepted 状态与规则归属，并刷新活跃时间
		cur.LastActive = now
		r.natTab[key] = cur
		return
	}
	entry.ConnID = r.nextConnID.Add(1)
	entry.CreatedAt = now
	entry.LastActive = now
	entry.Accepted = false
	entry.SrcIP = append(net.IP(nil), entry.SrcIP...)
	entry.OrigDstIP = append(net.IP(nil), entry.OrigDstIP...)
	r.natTab[key] = entry
}

// TouchNAT 检查并刷新已有 NAT 项的活跃时间；若不存在或目标不匹配则返回 false。
// 用于确保仅对已由 SYN 建立的被管连接执行重定向，不中途劫持开启分流前的存量连接。
func (r *TCPRelay) TouchNAT(isIPv6 bool, srcIP net.IP, srcPort uint16, origDstIP net.IP, origDstPort uint16, targetPort int) bool {
	key := makeTCPNatKey(isIPv6, srcIP, srcPort)
	now := time.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	cur, ok := r.natTab[key]
	if !ok ||
		cur.OrigDstPort != origDstPort ||
		cur.TargetPort != targetPort ||
		!cur.OrigDstIP.Equal(origDstIP) ||
		!cur.SrcIP.Equal(srcIP) {
		return false
	}
	cur.LastActive = now
	r.natTab[key] = cur
	return true
}

func (r *TCPRelay) PutNATForce(isIPv6 bool, srcIP net.IP, srcPort uint16, entry TCPNatEntry) {
	key := makeTCPNatKey(isIPv6, srcIP, srcPort)
	now := time.Now()
	entry.ConnID = r.nextConnID.Add(1)
	entry.CreatedAt = now
	entry.LastActive = now
	entry.Accepted = false
	entry.SrcIP = append(net.IP(nil), entry.SrcIP...)
	entry.OrigDstIP = append(net.IP(nil), entry.OrigDstIP...)
	r.mu.Lock()
	defer r.mu.Unlock()
	r.natTab[key] = entry
}

func (r *TCPRelay) GetNAT(isIPv6 bool, srcIP net.IP, srcPort uint16) (TCPNatEntry, bool) {
	key := makeTCPNatKey(isIPv6, srcIP, srcPort)
	r.mu.RLock()
	defer r.mu.RUnlock()
	entry, ok := r.natTab[key]
	return entry, ok
}

func (r *TCPRelay) markNATAccepted(isIPv6 bool, srcIP net.IP, srcPort uint16, connID uint64) {
	key := makeTCPNatKey(isIPv6, srcIP, srcPort)
	r.mu.Lock()
	defer r.mu.Unlock()
	if cur, ok := r.natTab[key]; ok && cur.ConnID == connID {
		cur.Accepted = true
		cur.LastActive = time.Now()
		r.natTab[key] = cur
	}
}

func (r *TCPRelay) deleteNATIfMatch(isIPv6 bool, srcIP net.IP, srcPort uint16, connID uint64) {
	key := makeTCPNatKey(isIPv6, srcIP, srcPort)
	r.mu.Lock()
	defer r.mu.Unlock()
	if cur, ok := r.natTab[key]; ok && cur.ConnID == connID {
		delete(r.natTab, key)
	}
}

func (r *TCPRelay) acceptLoop(ln net.Listener, isIPv6 bool) {
	for {
		clientConn, err := ln.Accept()
		if err != nil {
			return
		}
		go r.handleConn(clientConn, isIPv6)
	}
}

func (r *TCPRelay) handleConn(clientConn net.Conn, isIPv6 bool) {
	defer clientConn.Close()

	remoteAddr, ok := clientConn.RemoteAddr().(*net.TCPAddr)
	if !ok {
		return
	}
	srcIP := remoteAddr.IP
	srcPort := uint16(remoteAddr.Port)
	entry, exists := r.GetNAT(isIPv6, srcIP, srcPort)
	if !exists {
		log.Printf("[tcp-relay] nat entry missing for ipv6=%v src=%v:%d", isIPv6, srcIP, srcPort)
		return
	}
	r.markNATAccepted(isIPv6, srcIP, srcPort, entry.ConnID)
	defer r.deleteNATIfMatch(isIPv6, srcIP, srcPort, entry.ConnID)

	proxyAddr := fmt.Sprintf("127.0.0.1:%d", entry.TargetPort)
	targetHost, initialBuf := PeekHostFromConn(clientConn, defaultPeekTimout)
	r.mu.RLock()
	onTarget := r.onTarget
	flowOwners := r.flowOwners
	dnsCache := r.dnsCache
	r.mu.RUnlock()
	if targetHost == "" && dnsCache != nil && entry.OrigDstIP != nil {
		if domain, ok := dnsCache.Lookup(entry.OrigDstIP); ok {
			targetHost = domain
		}
	}
	if onTarget != nil && entry.RuleID != "" {
		target := targetHost
		if target == "" && entry.OrigDstIP != nil {
			target = fmt.Sprintf("%s:%d", entry.OrigDstIP.String(), entry.OrigDstPort)
		}
		if target != "" {
			onTarget(entry.RuleID, target)
		}
	}
	upstream, err := DialSOCKS5TCPHost(proxyAddr, targetHost, entry.OrigDstIP, entry.OrigDstPort)
	if err != nil {
		log.Printf("[tcp-relay] socks5 connect rule=%s host=%q %s -> %v:%d failed: %v", entry.RuleID, targetHost, proxyAddr, entry.OrigDstIP, entry.OrigDstPort, err)
		return
	}
	defer upstream.Close()

	if flowOwners != nil {
		if localTCP, ok := upstream.LocalAddr().(*net.TCPAddr); ok && localTCP.Port > 0 {
			localPort := uint16(localTCP.Port)
			flowOwners.Register("tcp", localPort, FlowOwnerInfo{
				Process:     entry.ProcessName,
				ProcessPath: entry.ProcessPath,
				PID:         entry.PID,
				RuleID:      entry.RuleID,
				RuleName:    entry.RuleName,
			})
			defer flowOwners.MarkClosed("tcp", localPort)
		}
	}

	ruleID := entry.RuleID
	r.trackConn(ruleID, 1)
	defer r.trackConn(ruleID, -1)

	if len(initialBuf) > 0 {
		n, writeErr := upstream.Write(initialBuf)
		if writeErr != nil {
			log.Printf("[tcp-relay] write initial payload rule=%s failed: %v", ruleID, writeErr)
			return
		}
		if r.onTraffic != nil && ruleID != "" && n > 0 {
			r.onTraffic(ruleID, uint64(n), 0)
		}
	}

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		var dst io.Writer = upstream
		if r.onTraffic != nil && ruleID != "" {
			dst = &countingWriter{
				w: upstream,
				onBytes: func(n uint64) {
					r.onTraffic(ruleID, n, 0)
				},
			}
		}
		bufPtr := tcpRelayBufPool.Get().(*[]byte)
		_, _ = io.CopyBuffer(dst, clientConn, *bufPtr)
		tcpRelayBufPool.Put(bufPtr)
		if cw, ok := upstream.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
		_ = upstream.SetReadDeadline(time.Now().Add(5 * time.Second))
	}()
	go func() {
		defer wg.Done()
		var dst io.Writer = clientConn
		if r.onTraffic != nil && ruleID != "" {
			dst = &countingWriter{
				w: clientConn,
				onBytes: func(n uint64) {
					r.onTraffic(ruleID, 0, n)
				},
			}
		}
		bufPtr := tcpRelayBufPool.Get().(*[]byte)
		_, _ = io.CopyBuffer(dst, upstream, *bufPtr)
		tcpRelayBufPool.Put(bufPtr)
		if cw, ok := clientConn.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
		_ = clientConn.SetReadDeadline(time.Now().Add(5 * time.Second))
	}()
	wg.Wait()
}
