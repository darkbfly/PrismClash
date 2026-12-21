package main

import (
	"fmt"
	"io"
	"log"
	"net"
	"sync"
)

type TCPNatKey struct {
	IsIPv6  bool
	SrcPort uint16
}

type TCPNatEntry struct {
	SrcIP       net.IP
	SrcPort     uint16
	OrigDstIP   net.IP
	OrigDstPort uint16
	TargetPort  int
}

// TCPRelay 同时维护 IPv4 与 IPv6 本地透明中继监听。
type TCPRelay struct {
	mu        sync.RWMutex
	natTab    map[TCPNatKey]TCPNatEntry
	listener4 net.Listener
	listener6 net.Listener
	port4     uint16
	port6     uint16
}

func NewTCPRelay() *TCPRelay {
	return &TCPRelay{
		natTab: make(map[TCPNatKey]TCPNatEntry),
	}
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

	r.mu.Lock()
	r.listener4 = ln4
	r.listener6 = ln6
	r.port4 = p4
	r.port6 = p6
	r.mu.Unlock()

	go r.acceptLoop(ln4, false)
	if ln6 != nil {
		go r.acceptLoop(ln6, true)
	}
	return p4, p6, nil
}

func (r *TCPRelay) Stop() {
	r.mu.Lock()
	ln4 := r.listener4
	ln6 := r.listener6
	r.listener4 = nil
	r.listener6 = nil
	r.port4 = 0
	r.port6 = 0
	r.natTab = make(map[TCPNatKey]TCPNatEntry)
	r.mu.Unlock()

	if ln4 != nil {
		_ = ln4.Close()
	}
	if ln6 != nil {
		_ = ln6.Close()
	}
}

func (r *TCPRelay) Ports() (uint16, uint16) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.port4, r.port6
}

func (r *TCPRelay) PutNAT(isIPv6 bool, srcPort uint16, entry TCPNatEntry) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.natTab[TCPNatKey{IsIPv6: isIPv6, SrcPort: srcPort}] = entry
}

func (r *TCPRelay) GetNAT(isIPv6 bool, srcPort uint16) (TCPNatEntry, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	entry, ok := r.natTab[TCPNatKey{IsIPv6: isIPv6, SrcPort: srcPort}]
	return entry, ok
}

func (r *TCPRelay) deleteNAT(isIPv6 bool, srcPort uint16) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.natTab, TCPNatKey{IsIPv6: isIPv6, SrcPort: srcPort})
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
	srcPort := uint16(remoteAddr.Port)
	entry, exists := r.GetNAT(isIPv6, srcPort)
	if !exists {
		return
	}
	defer r.deleteNAT(isIPv6, srcPort)

	proxyAddr := fmt.Sprintf("127.0.0.1:%d", entry.TargetPort)
	upstream, err := DialSOCKS5TCP(proxyAddr, entry.OrigDstIP, entry.OrigDstPort)
	if err != nil {
		log.Printf("[tcp-relay] socks5 connect %s -> %v:%d failed: %v", proxyAddr, entry.OrigDstIP, entry.OrigDstPort, err)
		return
	}
	defer upstream.Close()

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(upstream, clientConn)
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(clientConn, upstream)
	}()
	wg.Wait()
}
