package main

import (
	"net"
	"testing"
)

func TestTCPRelayNATConnIDPreventsStaleDelete(t *testing.T) {
	r := NewTCPRelay(nil)
	srcIP := net.ParseIP("192.168.1.10")
	dst1 := net.ParseIP("1.1.1.1")
	dst2 := net.ParseIP("8.8.8.8")

	r.PutNATForce(false, 50001, TCPNatEntry{
		RuleID:      "r1",
		SrcIP:       srcIP,
		SrcPort:     50001,
		OrigDstIP:   dst1,
		OrigDstPort: 443,
		TargetPort:  20001,
	})
	first, ok := r.GetNAT(false, 50001)
	if !ok {
		t.Fatal("expected first entry")
	}

	// 同一连接的后续包不应更换 ConnID
	r.PutNAT(false, 50001, TCPNatEntry{
		RuleID:      "r1",
		SrcIP:       srcIP,
		SrcPort:     50001,
		OrigDstIP:   dst1,
		OrigDstPort: 443,
		TargetPort:  20001,
	})
	same, ok := r.GetNAT(false, 50001)
	if !ok || same.ConnID != first.ConnID {
		t.Fatalf("expected same ConnID %d, got %+v", first.ConnID, same)
	}

	// 端口复用后的新连接 SYN 分配新 ConnID
	r.PutNATForce(false, 50001, TCPNatEntry{
		RuleID:      "r2",
		SrcIP:       srcIP,
		SrcPort:     50001,
		OrigDstIP:   dst2,
		OrigDstPort: 443,
		TargetPort:  20002,
	})
	second, ok := r.GetNAT(false, 50001)
	if !ok || second.ConnID == first.ConnID {
		t.Fatalf("expected new ConnID distinct from %d, got %+v", first.ConnID, second)
	}

	// 旧连接退出时不得删除新连接条目
	r.deleteNATIfMatch(false, 50001, first.ConnID)
	afterStale, ok := r.GetNAT(false, 50001)
	if !ok || afterStale.ConnID != second.ConnID {
		t.Fatalf("stale delete removed active entry: got %+v, ok=%v", afterStale, ok)
	}

	// 新连接退出时正确删除
	r.deleteNATIfMatch(false, 50001, second.ConnID)
	if _, ok := r.GetNAT(false, 50001); ok {
		t.Fatal("expected entry deleted for matching ConnID")
	}
}
