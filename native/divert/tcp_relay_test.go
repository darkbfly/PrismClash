package main

import (
	"net"
	"testing"
	"time"
)

func TestTCPRelayNATConnIDPreventsStaleDelete(t *testing.T) {
	r := NewTCPRelay(nil)
	srcIP := net.ParseIP("192.168.1.10")
	dst1 := net.ParseIP("1.1.1.1")
	dst2 := net.ParseIP("8.8.8.8")

	r.PutNATForce(false, srcIP, 50001, TCPNatEntry{
		RuleID:      "r1",
		SrcIP:       srcIP,
		SrcPort:     50001,
		OrigDstIP:   dst1,
		OrigDstPort: 443,
		TargetPort:  20001,
	})
	first, ok := r.GetNAT(false, srcIP, 50001)
	if !ok {
		t.Fatal("expected first entry")
	}

	// 同一连接的后续包不应更换 ConnID
	r.PutNAT(false, srcIP, 50001, TCPNatEntry{
		RuleID:      "r1",
		SrcIP:       srcIP,
		SrcPort:     50001,
		OrigDstIP:   dst1,
		OrigDstPort: 443,
		TargetPort:  20001,
	})
	same, ok := r.GetNAT(false, srcIP, 50001)
	if !ok || same.ConnID != first.ConnID {
		t.Fatalf("expected same ConnID %d, got %+v", first.ConnID, same)
	}

	// 端口复用后的新连接 SYN 分配新 ConnID
	r.PutNATForce(false, srcIP, 50001, TCPNatEntry{
		RuleID:      "r2",
		SrcIP:       srcIP,
		SrcPort:     50001,
		OrigDstIP:   dst2,
		OrigDstPort: 443,
		TargetPort:  20002,
	})
	second, ok := r.GetNAT(false, srcIP, 50001)
	if !ok || second.ConnID == first.ConnID {
		t.Fatalf("expected new ConnID distinct from %d, got %+v", first.ConnID, second)
	}

	// 旧连接退出时不得删除新连接条目
	r.deleteNATIfMatch(false, srcIP, 50001, first.ConnID)
	afterStale, ok := r.GetNAT(false, srcIP, 50001)
	if !ok || afterStale.ConnID != second.ConnID {
		t.Fatalf("stale delete removed active entry: got %+v, ok=%v", afterStale, ok)
	}

	// 新连接退出时正确删除
	r.deleteNATIfMatch(false, srcIP, 50001, second.ConnID)
	if _, ok := r.GetNAT(false, srcIP, 50001); ok {
		t.Fatal("expected entry deleted for matching ConnID")
	}
}

func TestTCPRelayNATSeparatesMultiNICSourceIPs(t *testing.T) {
	r := NewTCPRelay(nil)
	nic1 := net.ParseIP("192.168.1.10")
	nic2 := net.ParseIP("10.0.0.20")
	dst1 := net.ParseIP("1.1.1.1")
	dst2 := net.ParseIP("8.8.8.8")

	r.PutNATForce(false, nic1, 51000, TCPNatEntry{
		RuleID:      "r1",
		SrcIP:       nic1,
		SrcPort:     51000,
		OrigDstIP:   dst1,
		OrigDstPort: 443,
		TargetPort:  20001,
	})
	r.PutNATForce(false, nic2, 51000, TCPNatEntry{
		RuleID:      "r2",
		SrcIP:       nic2,
		SrcPort:     51000,
		OrigDstIP:   dst2,
		OrigDstPort: 8443,
		TargetPort:  20002,
	})

	e1, ok1 := r.GetNAT(false, nic1, 51000)
	e2, ok2 := r.GetNAT(false, nic2, 51000)
	if !ok1 || !ok2 {
		t.Fatalf("expected both NIC entries to coexist: ok1=%v ok2=%v", ok1, ok2)
	}
	if !e1.OrigDstIP.Equal(dst1) || !e2.OrigDstIP.Equal(dst2) {
		t.Fatalf("unexpected NAT collision: e1=%+v e2=%+v", e1, e2)
	}
}

func TestTCPRelaySweepKeepsAcceptedLongLivedConn(t *testing.T) {
	r := NewTCPRelay(nil)
	srcIP := net.ParseIP("192.168.1.10")
	dst := net.ParseIP("1.1.1.1")

	// 活跃长连接（已被 handleConn 接管）
	r.PutNATForce(false, srcIP, 52001, TCPNatEntry{
		RuleID:      "r1",
		SrcIP:       srcIP,
		SrcPort:     52001,
		OrigDstIP:   dst,
		OrigDstPort: 443,
		TargetPort:  20001,
	})
	accepted, ok := r.GetNAT(false, srcIP, 52001)
	if !ok {
		t.Fatal("expected accepted entry")
	}
	r.markNATAccepted(false, srcIP, 52001, accepted.ConnID)

	// 未被接管的孤儿 SYN 条目
	r.PutNATForce(false, srcIP, 52002, TCPNatEntry{
		RuleID:      "r1",
		SrcIP:       srcIP,
		SrcPort:     52002,
		OrigDstIP:   dst,
		OrigDstPort: 443,
		TargetPort:  20001,
	})

	// 模拟时间推进超过 2 分钟
	oldTime := time.Now().Add(-5 * time.Minute)
	r.mu.Lock()
	for k, ent := range r.natTab {
		ent.CreatedAt = oldTime
		ent.LastActive = oldTime
		r.natTab[k] = ent
	}
	r.mu.Unlock()

	r.sweepStaleNAT(time.Now().Add(-2 * time.Minute))

	if _, ok := r.GetNAT(false, srcIP, 52001); !ok {
		t.Fatal("accepted long-lived connection NAT entry should NOT be swept")
	}
	if _, ok := r.GetNAT(false, srcIP, 52002); ok {
		t.Fatal("unaccepted orphan NAT entry should be swept")
	}
}

func TestTCPRelayTouchNATRejectsUnknownExistingFlow(t *testing.T) {
	r := NewTCPRelay(nil)
	srcIP := net.ParseIP("192.168.1.10")
	dst := net.ParseIP("1.1.1.1")

	// 未经 SYN 建立的存量连接，TouchNAT 应返回 false
	if r.TouchNAT(false, srcIP, 53000, dst, 443, 20001) {
		t.Fatal("expected TouchNAT false for untracked flow")
	}

	// SYN 建立后，TouchNAT 应命中并刷新 LastActive
	r.PutNATForce(false, srcIP, 53000, TCPNatEntry{
		RuleID:      "r1",
		SrcIP:       srcIP,
		SrcPort:     53000,
		OrigDstIP:   dst,
		OrigDstPort: 443,
		TargetPort:  20001,
	})
	if !r.TouchNAT(false, srcIP, 53000, dst, 443, 20001) {
		t.Fatal("expected TouchNAT true for tracked flow")
	}
	if r.TouchNAT(false, srcIP, 53000, dst, 80, 20001) {
		t.Fatal("expected TouchNAT false for mismatched dst port")
	}
}
