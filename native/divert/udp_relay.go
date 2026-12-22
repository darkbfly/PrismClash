package main

import (
	"fmt"
	"log"
	"net"
	"sync"
	"time"
)

type UDPSessionKey struct {
	IsIPv6  bool
	PID     uint32
	SrcPort uint16
}

type udpSession struct {
	mu         sync.Mutex
	key        UDPSessionKey
	ruleID     string
	srcIP      net.IP
	targetPort int
	addrData   [64]byte
	tcpCtrl    net.Conn
	udpConn    *net.UDPConn
	lastActive time.Time
}

type UDPRelay struct {
	mu        sync.Mutex
	sessions  map[UDPSessionKey]*udpSession
	onReturn  func(isIPv6 bool, pkt []byte, addrData [64]byte)
	onTraffic func(ruleID string, upload, download uint64)
	stopCh    chan struct{}
}

func NewUDPRelay(onTraffic func(ruleID string, upload, download uint64)) *UDPRelay {
	return &UDPRelay{
		sessions:  make(map[UDPSessionKey]*udpSession),
		onTraffic: onTraffic,
	}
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
	for k, s := range r.sessions {
		_ = s.udpConn.Close()
		_ = s.tcpCtrl.Close()
		delete(r.sessions, k)
	}
	r.mu.Unlock()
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
	key := UDPSessionKey{IsIPv6: isIPv6, PID: pid, SrcPort: srcPort}
	sess, err := r.getOrCreateSession(key, ruleID, srcIP, targetPort, addrData)
	if err != nil {
		return err
	}
	sess.mu.Lock()
	if ruleID != "" {
		sess.ruleID = ruleID
	}
	effectiveRuleID := sess.ruleID
	sess.addrData = addrData
	sess.lastActive = time.Now()
	sess.mu.Unlock()

	pkt := EncodeSOCKS5UDPPacket(dstIP, dstPort, payload)
	_, err = sess.udpConn.Write(pkt)
	if err == nil && r.onTraffic != nil && effectiveRuleID != "" {
		r.onTraffic(effectiveRuleID, uint64(len(payload)), 0)
	}
	return err
}

func (r *UDPRelay) getOrCreateSession(
	key UDPSessionKey,
	ruleID string,
	srcIP net.IP,
	targetPort int,
	addrData [64]byte,
) (*udpSession, error) {
	r.mu.Lock()
	if s, ok := r.sessions[key]; ok && s.targetPort == targetPort {
		r.mu.Unlock()
		return s, nil
	}
	r.mu.Unlock()

	proxyAddr := fmt.Sprintf("127.0.0.1:%d", targetPort)
	ctrl, relayAddr, err := StartSOCKS5UDPAssociate(proxyAddr)
	if err != nil {
		return nil, err
	}
	udpConn, err := net.DialUDP("udp", nil, relayAddr)
	if err != nil {
		_ = ctrl.Close()
		return nil, err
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
		srcIP:      storedSrc,
		targetPort: targetPort,
		addrData:   addrData,
		tcpCtrl:    ctrl,
		udpConn:    udpConn,
		lastActive: time.Now(),
	}

	r.mu.Lock()
	if old, exists := r.sessions[key]; exists {
		_ = old.udpConn.Close()
		_ = old.tcpCtrl.Close()
	}
	r.sessions[key] = s
	r.mu.Unlock()

	go r.readLoop(s)
	return s, nil
}

func (r *UDPRelay) readLoop(s *udpSession) {
	defer func() {
		r.mu.Lock()
		if cur, ok := r.sessions[s.key]; ok && cur == s {
			delete(r.sessions, s.key)
		}
		r.mu.Unlock()
		_ = s.udpConn.Close()
		_ = s.tcpCtrl.Close()
	}()

	buf := make([]byte, 64*1024)
	for {
		n, err := s.udpConn.Read(buf)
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
			r.mu.Lock()
			for k, s := range r.sessions {
				s.mu.Lock()
				expired := s.lastActive.Before(cutoff)
				s.mu.Unlock()
				if expired {
					_ = s.udpConn.Close()
					_ = s.tcpCtrl.Close()
					delete(r.sessions, k)
				}
			}
			r.mu.Unlock()
		}
	}
}
