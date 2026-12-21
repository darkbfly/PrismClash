package main

import (
	"encoding/binary"
	"net"
	"testing"
)

func TestParseAndRewriteIPv4TCP(t *testing.T) {
	pkt := make([]byte, 40)
	pkt[0] = 0x45
	binary.BigEndian.PutUint16(pkt[2:4], 40)
	pkt[8] = 64
	pkt[9] = ipProtoTCP
	copy(pkt[12:16], net.ParseIP("192.168.1.10").To4())
	copy(pkt[16:20], net.ParseIP("1.1.1.1").To4())

	tcp := pkt[20:]
	binary.BigEndian.PutUint16(tcp[0:2], 54321)
	binary.BigEndian.PutUint16(tcp[2:4], 443)
	tcp[12] = 0x50
	tcp[13] = 0x02 // SYN
	ComputeIPv4Checksums(pkt, 20, ipProtoTCP)

	view, err := ParsePacket(pkt)
	if err != nil {
		t.Fatalf("ParsePacket failed: %v", err)
	}
	if view.Version != 4 || view.SrcPort != 54321 || view.DstPort != 443 || view.TCPFlags != 0x02 {
		t.Fatalf("unexpected ipv4 view: %+v", view)
	}

	RewriteEndpoints(pkt, view, net.ParseIP("192.168.1.10"), net.ParseIP("192.168.1.10"), 54321, 60000)
	view2, err := ParsePacket(pkt)
	if err != nil {
		t.Fatalf("re-parse failed: %v", err)
	}
	if !view2.DstIP.Equal(net.ParseIP("192.168.1.10")) || view2.DstPort != 60000 {
		t.Fatalf("unexpected rewritten dst: %v:%d", view2.DstIP, view2.DstPort)
	}
	if onesComplementSum(pkt[:20]) != 0xffff {
		t.Fatalf("invalid ipv4 header checksum")
	}
}

func TestParseAndRewriteIPv6TCPAndUDP(t *testing.T) {
	src := net.ParseIP("240e::1")
	dst := net.ParseIP("2606:4700:4700::1111")

	pkt := make([]byte, 60)
	pkt[0] = 0x60
	binary.BigEndian.PutUint16(pkt[4:6], 20)
	pkt[6] = ipProtoTCP
	pkt[7] = 64
	copy(pkt[8:24], src.To16())
	copy(pkt[24:40], dst.To16())

	tcp := pkt[40:]
	binary.BigEndian.PutUint16(tcp[0:2], 50001)
	binary.BigEndian.PutUint16(tcp[2:4], 443)
	tcp[12] = 0x50
	tcp[13] = 0x02
	ComputeIPv6Checksums(pkt, 40, ipProtoTCP)

	view, err := ParsePacket(pkt)
	if err != nil {
		t.Fatalf("ParsePacket ipv6 failed: %v", err)
	}
	if view.Version != 6 || !view.SrcIP.Equal(src) || !view.DstIP.Equal(dst) || view.DstPort != 443 {
		t.Fatalf("unexpected ipv6 view: %+v", view)
	}

	RewriteEndpoints(pkt, view, src, src, 50001, 61000)
	view2, err := ParsePacket(pkt)
	if err != nil {
		t.Fatalf("re-parse ipv6 failed: %v", err)
	}
	if !view2.DstIP.Equal(src) || view2.DstPort != 61000 {
		t.Fatalf("unexpected rewritten ipv6 dst: %v:%d", view2.DstIP, view2.DstPort)
	}
	pseudo := pseudoHeaderSumV6(pkt[8:24], pkt[24:40], ipProtoTCP, 20)
	if foldSum(addBytesToSum(pseudo, pkt[40:])) != 0xffff {
		t.Fatalf("invalid ipv6 tcp checksum after rewrite")
	}

	udpPkt := BuildInboundUDPPacket(true, dst, src, 53, 55555, []byte{1, 2, 3, 4})
	udpView, err := ParsePacket(udpPkt)
	if err != nil {
		t.Fatalf("ParsePacket ipv6 udp failed: %v", err)
	}
	if udpView.Protocol != ipProtoUDP || udpView.SrcPort != 53 || udpView.DstPort != 55555 || len(udpView.Payload) != 4 {
		t.Fatalf("unexpected ipv6 udp view: %+v", udpView)
	}
	pseudoUDP := pseudoHeaderSumV6(udpPkt[8:24], udpPkt[24:40], ipProtoUDP, uint32(len(udpPkt[40:])))
	if foldSum(addBytesToSum(pseudoUDP, udpPkt[40:])) != 0xffff {
		t.Fatalf("invalid ipv6 udp checksum")
	}
}
