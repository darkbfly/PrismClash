package main

import (
	"fmt"
	"log"
	"net"
	"sync"
	"time"
)

const udpSessionSendQueueSize = 64

type UDPSessionKey struct {
	IsIPv6  bool
	PID     uint32
	SrcPort uint16
}

type udpOutboundItem struct {
	ruleID   string
	dstIP    net.IP
	dstPort  uint16
	addrData [64]byte
	payload  []byte
}

type udpSession struct {
	mu         sync.Mutex
	key        UDPSessionKey
	ruleID     string
	owner      FlowOwnerInfo
	srcIP      net.IP
	targetPort int
	addrData   [64]byte
	tcpCtrl    net.Conn
	udpConn    *net.UDPConn
	lastActive time.Time
	sendCh     chan udpOutboundItem
	doneCh     chan struct{}
	closeOnce  sync.Once
}

func (s *udpSession) close() {
	s.closeOnce.Do(func() {
		close(s.doneCh)
		s.mu.Lock()
		udpConn := s.udpConn
		tcpCtrl := s.tcpCtrl
		s.mu.Unlock()
		if udpConn != nil {
			_ = udpConn.Close()
		}
		if tcpCtrl != nil {
			_ = tcpCtrl.Close()
		}
	})
}

func (s *udpSession) isClosed() bool {
	select {
	case <-s.doneCh:
		return true
	default:
		return false
	}
}

type UDPRelay struct {
	mu         sync.Mutex
	sessions   map[UDPSessionKey]*udpSession
	onReturn   func(isIPv6 bool, pkt []byte, addrData [64]byte)
	onTraffic  func(ruleID string, upload, download uint64)
	flowOwners *FlowOwnerRegistry
	stopCh     chan struct{}
	dialFunc   func(proxyAddr string) (net.Conn, *net.UDPAddr, error)
}

func NewUDPRelay(onTraffic func(ruleID string, upload, download uint64)) *UDPRelay {
	return &UDPRelay{
		sessions:  make(map[UDPSessionKey]*udpSession),
		onTraffic: onTraffic,
		dialFunc:  StartSOCKS5UDPAssociate,
	}
}

func (r *UDPRelay) SetFlowOwners(reg *FlowOwnerRegistry) {
	r.mu.Lock()
	r.flowOwners = reg
	r.mu.Unlock()
}

func (r *UDPRelay) Start(onReturn func(isIPv6 bool, pkt []byte, addrData [64]byte)) {
	r.mu.Lock()
	r.onReturn = onReturn
	r.stopCh = make(chan struct{})
	stopCh := r.stopCh
	r.mu.Unlock()

	go r.gcLoop(stopCh)
}

func (r *UDPRelay) Stop() {
	r.mu.Lock()
	if r.stopCh != nil {
		close(r.stopCh)
		r.stopCh = nil
	}
	sessions := make([]*udpSession, 0, len(r.sessions))
	for k, s := range r.sessions {
		sessions = append(sessions, s)
		delete(r.sessions, k)
	}
	r.mu.Unlock()

	for _, s := range sessions {
		s.close()
	}
}

func (r *UDPRelay) SessionCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.sessions)
}

func (r *UDPRelay) RuleSessionCounts() map[string]int {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make(map[string]int)
	for _, s := range r.sessions {
		s.mu.Lock()
		rid := s.ruleID
		s.mu.Unlock()
		if rid != "" {
			out[rid]++
		}
	}
	return out
}

// Forward 将出站 UDP 数据报非阻塞投递到对应会话队列，避免阻塞 WinDivert 主收包循环。
func (r *UDPRelay) Forward(
	ruleID string,
	isIPv6 bool,
	pid uint32,
	srcIP net.IP,
	srcPort uint16,
	dstIP net.IP,
	dstPort uint16,
	targetPort int,
	addrData [64]byte,
	payload []byte,
) error {
	return r.ForwardWithOwner(ruleID, FlowOwnerInfo{PID: pid, RuleID: ruleID}, isIPv6, pid, srcIP, srcPort, dstIP, dstPort, targetPort, addrData, payload)
}

// ForwardWithOwner 与 Forward 相同，额外携带真实进程归属信息用于 Mihomo 连接溯源。
func (r *UDPRelay) ForwardWithOwner(
	ruleID string,
	owner FlowOwnerInfo,
	isIPv6 bool,
	pid uint32,
	srcIP net.IP,
	srcPort uint16,
	dstIP net.IP,
	dstPort uint16,
	targetPort int,
	addrData [64]byte,
	payload []byte,
) error {
	key := UDPSessionKey{IsIPv6: isIPv6, PID: pid, SrcPort: srcPort}
	sess := r.getOrCreateSession(key, ruleID, owner, srcIP, targetPort, addrData)

	dstCopy := append(net.IP(nil), dstIP...)
	payloadCopy := append([]byte(nil), payload...)
	item := udpOutboundItem{
		ruleID:   ruleID,
		dstIP:    dstCopy,
		dstPort:  dstPort,
		addrData: addrData,
		payload:  payloadCopy,
	}

	select {
	case sess.sendCh <- item:
		return nil
	case <-sess.doneCh:
		return fmt.Errorf("udp session closed")
	default:
		// 队列已满时直接丢弃当前数据报，绝不阻塞 packetLoop
		return nil
	}
}

func (r *UDPRelay) getOrCreateSession(
	key UDPSessionKey,
	ruleID string,
	owner FlowOwnerInfo,
	srcIP net.IP,
	targetPort int,
	addrData [64]byte,
) *udpSession {
	r.mu.Lock()
	if s, ok := r.sessions[key]; ok && s.targetPort == targetPort && !s.isClosed() {
		r.mu.Unlock()
		return s
	}

	var storedSrc net.IP
	if key.IsIPv6 {
		storedSrc = append([]byte(nil), srcIP.To16()...)
	} else {
		storedSrc = append([]byte(nil), srcIP.To4()...)
	}

	s := &udpSession{
		key:        key,
		ruleID:     ruleID,
		owner:      owner,
		srcIP:      storedSrc,
		targetPort: targetPort,
		addrData:   addrData,
		lastActive: time.Now(),
		sendCh:     make(chan udpOutboundItem, udpSessionSendQueueSize),
		doneCh:     make(chan struct{}),
	}

	old := r.sessions[key]
	r.sessions[key] = s
	r.mu.Unlock()

	if old != nil {
		old.close()
	}

	go r.sessionLoop(s)
	return s
}

func (r *UDPRelay) removeAndCloseSession(s *udpSession) {
	r.mu.Lock()
	if cur, ok := r.sessions[s.key]; ok && cur == s {
		delete(r.sessions, s.key)
	}
	r.mu.Unlock()
	s.close()
}

func (r *UDPRelay) sessionLoop(s *udpSession) {
	defer r.removeAndCloseSession(s)

	if s.isClosed() {
		return
	}

	dial := r.dialFunc
	if dial == nil {
		dial = StartSOCKS5UDPAssociate
	}
	proxyAddr := fmt.Sprintf("127.0.0.1:%d", s.targetPort)
	ctrl, relayAddr, err := dial(proxyAddr)
	if err != nil {
		log.Printf("[udp-relay] associate pid=%d ipv6=%v %s failed: %v", s.key.PID, s.key.IsIPv6, proxyAddr, err)
		return
	}

	udpConn, err := net.DialUDP("udp", nil, relayAddr)
	if err != nil {
		_ = ctrl.Close()
		log.Printf("[udp-relay] dial relay pid=%d ipv6=%v %v failed: %v", s.key.PID, s.key.IsIPv6, relayAddr, err)
		return
	}

	s.mu.Lock()
	s.tcpCtrl = ctrl
	s.udpConn = udpConn
	s.lastActive = time.Now()
	s.mu.Unlock()

	// 若在异步拨号期间会话已被关闭，需立即释放刚建立的句柄
	if s.isClosed() {
		_ = udpConn.Close()
		_ = ctrl.Close()
		return
	}

	r.mu.Lock()
	flowOwners := r.flowOwners
	r.mu.Unlock()
	if flowOwners != nil {
		if localUDP, ok := udpConn.LocalAddr().(*net.UDPAddr); ok && localUDP.Port > 0 {
			localPort := uint16(localUDP.Port)
			flowOwners.Register("udp", localPort, s.owner)
			defer flowOwners.MarkClosed("udp", localPort)
		}
	}

	go r.readLoop(s, udpConn)
	go r.watchCtrlLoop(s, ctrl)

	for {
		select {
		case <-s.doneCh:
			return
		case item := <-s.sendCh:
			s.mu.Lock()
			if item.ruleID != "" {
				s.ruleID = item.ruleID
			}
			effectiveRuleID := s.ruleID
			s.addrData = item.addrData
			s.lastActive = time.Now()
			s.mu.Unlock()

			pkt := EncodeSOCKS5UDPPacket(item.dstIP, item.dstPort, item.payload)
			if _, err := udpConn.Write(pkt); err != nil {
				log.Printf("[udp-relay] write pid=%d ipv6=%v failed: %v", s.key.PID, s.key.IsIPv6, err)
				return
			}
			if r.onTraffic != nil && effectiveRuleID != "" {
				r.onTraffic(effectiveRuleID, uint64(len(item.payload)), 0)
			}
		}
	}
}

// watchCtrlLoop 监听 SOCKS5 UDP ASSOCIATE TCP 控制连接；上游断开或重启时立即关闭会话触发重建。
func (r *UDPRelay) watchCtrlLoop(s *udpSession, ctrl net.Conn) {
	defer r.removeAndCloseSession(s)
	var buf [64]byte
	for {
		if _, err := ctrl.Read(buf[:]); err != nil {
			return
		}
	}
}

func (r *UDPRelay) readLoop(s *udpSession, udpConn *net.UDPConn) {
	defer r.removeAndCloseSession(s)

	buf := make([]byte, 64*1024)
	for {
		n, err := udpConn.Read(buf)
		if err != nil {
			return
		}
		s.mu.Lock()
		s.lastActive = time.Now()
		rid := s.ruleID
		addrData := s.addrData
		s.mu.Unlock()

		srcIP, srcPort, payload, err := DecodeSOCKS5UDPPacket(buf[:n])
		if err != nil {
			log.Printf("[udp-relay] decode failed: %v", err)
			continue
		}

		if r.onTraffic != nil && rid != "" {
			r.onTraffic(rid, 0, uint64(len(payload)))
		}
		r.mu.Lock()
		cb := r.onReturn
		r.mu.Unlock()
		if cb != nil {
			inboundPkt := BuildInboundUDPPacket(s.key.IsIPv6, srcIP, s.srcIP, srcPort, s.key.SrcPort, payload)
			cb(s.key.IsIPv6, inboundPkt, addrData)
		}
	}
}

func (r *UDPRelay) gcLoop(stopCh <-chan struct{}) {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-stopCh:
			return
		case <-ticker.C:
			cutoff := time.Now().Add(-2 * time.Minute)
			var expiredSessions []*udpSession
			r.mu.Lock()
			for k, s := range r.sessions {
				s.mu.Lock()
				expired := s.lastActive.Before(cutoff)
				s.mu.Unlock()
				if expired {
					expiredSessions = append(expiredSessions, s)
					delete(r.sessions, k)
				}
			}
			r.mu.Unlock()
			for _, s := range expiredSessions {
				s.close()
			}
		}
	}
}
