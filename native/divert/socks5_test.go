package main

import (
	"bytes"
	"net"
	"testing"
)

func TestBuildSOCKS5ConnectRequestIPv4AndIPv6(t *testing.T) {
	req4, err := buildSOCKS5ConnectRequest(net.ParseIP("8.8.8.8"), 443)
	if err != nil {
		t.Fatalf("ipv4 req error: %v", err)
	}
	if len(req4) != 10 || req4[3] != 0x01 {
		t.Fatalf("unexpected ipv4 req: %x", req4)
	}

	req6, err := buildSOCKS5ConnectRequest(net.ParseIP("2606:4700:4700::1111"), 443)
	if err != nil {
		t.Fatalf("ipv6 req error: %v", err)
	}
	if len(req6) != 22 || req6[3] != 0x04 {
		t.Fatalf("unexpected ipv6 req: %x", req6)
	}
}

func TestEncodeDecodeSOCKS5UDP(t *testing.T) {
	payload := []byte("hello-udp")

	pkt4 := EncodeSOCKS5UDPPacket(net.ParseIP("1.1.1.1"), 53, payload)
	ip4, port4, body4, err := DecodeSOCKS5UDPPacket(pkt4)
	if err != nil || !ip4.Equal(net.ParseIP("1.1.1.1")) || port4 != 53 || !bytes.Equal(body4, payload) {
		t.Fatalf("ipv4 udp roundtrip failed: ip=%v port=%d body=%s err=%v", ip4, port4, body4, err)
	}

	target6 := net.ParseIP("2001:4860:4860::8888")
	pkt6 := EncodeSOCKS5UDPPacket(target6, 5353, payload)
	ip6, port6, body6, err := DecodeSOCKS5UDPPacket(pkt6)
	if err != nil || !ip6.Equal(target6) || port6 != 5353 || !bytes.Equal(body6, payload) {
		t.Fatalf("ipv6 udp roundtrip failed: ip=%v port=%d body=%s err=%v", ip6, port6, body6, err)
	}

	// ATYP=0x03 (DOMAIN) 携带 IP 字面量应可正常解码
	host := "1.1.1.1"
	domainPkt := make([]byte, 0, 5+len(host)+2+len(payload))
	domainPkt = append(domainPkt, 0x00, 0x00, 0x00, 0x03, byte(len(host)))
	domainPkt = append(domainPkt, []byte(host)...)
	domainPkt = append(domainPkt, 0x00, 0x35)
	domainPkt = append(domainPkt, payload...)
	dip, dport, dbody, err := DecodeSOCKS5UDPPacket(domainPkt)
	if err != nil || !dip.Equal(net.ParseIP("1.1.1.1")) || dport != 53 || !bytes.Equal(dbody, payload) {
		t.Fatalf("domain-literal udp decode failed: ip=%v port=%d body=%s err=%v", dip, dport, dbody, err)
	}
}
