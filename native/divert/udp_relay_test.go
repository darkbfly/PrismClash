package main

import (
	"net"
	"testing"
	"time"
)

func TestUDPRelayForwardIsNonBlockingOnSlowDial(t *testing.T) {
	r := NewUDPRelay(nil)
	dialStarted := make(chan struct{}, 1)
	releaseDial := make(chan struct{})
	r.dialFunc = func(proxyAddr string) (net.Conn, *net.UDPAddr, error) {
		select {
		case dialStarted <- struct{}{}:
		default:
		}
		<-releaseDial
		return nil, nil, net.ErrClosed
	}
	defer func() {
		close(releaseDial)
		r.Stop()
	}()

	start := time.Now()
	err := r.Forward(
		"rule-1",
		false,
		1234,
		net.ParseIP("192.168.1.10"),
		55000,
		net.ParseIP("1.1.1.1"),
		53,
		20001,
		[64]byte{},
		[]byte("dns-query"),
	)
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("Forward returned error: %v", err)
	}
	if elapsed > 100*time.Millisecond {
		t.Fatalf("Forward blocked caller for %v; expected non-blocking", elapsed)
	}

	select {
	case <-dialStarted:
	case <-time.After(1 * time.Second):
		t.Fatal("expected async sessionLoop to start dialing")
	}
}

func TestUDPRelayClosesSessionWhenCtrlDrops(t *testing.T) {
	// 搭建本地回环 UDP relay 监听
	relayLn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.ParseIP("127.0.0.1"), Port: 0})
	if err != nil {
		t.Fatalf("listen udp failed: %v", err)
	}
	defer relayLn.Close()

	ctrlClient, ctrlServer := net.Pipe()
	defer ctrlServer.Close()

	r := NewUDPRelay(nil)
	r.dialFunc = func(proxyAddr string) (net.Conn, *net.UDPAddr, error) {
		return ctrlClient, relayLn.LocalAddr().(*net.UDPAddr), nil
	}
	defer r.Stop()

	if err := r.Forward(
		"rule-1",
		false,
		4321,
		net.ParseIP("192.168.1.10"),
		56000,
		net.ParseIP("1.1.1.1"),
		443,
		20001,
		[64]byte{},
		[]byte("quic-pkt"),
	); err != nil {
		t.Fatalf("Forward failed: %v", err)
	}

	// 等待收到发往 relay 的数据报，确保会话已建立完成
	_ = relayLn.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, 2048)
	if _, _, err := relayLn.ReadFromUDP(buf); err != nil {
		t.Fatalf("expected udp relay to receive forwarded packet: %v", err)
	}
	if r.SessionCount() != 1 {
		t.Fatalf("expected 1 active session, got %d", r.SessionCount())
	}

	// 模拟上游 SOCKS5 服务端重启断开 TCP 控制连接
	_ = ctrlServer.Close()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if r.SessionCount() == 0 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("expected session to be cleaned up after tcpCtrl closed, still have %d", r.SessionCount())
}
