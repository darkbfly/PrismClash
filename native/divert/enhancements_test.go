package main

import (
	"encoding/binary"
	"net"
	"net/netip"
	"testing"
	"time"
)

func TestEndpointTableExactWildcardAndGrace(t *testing.T) {
	tbl := NewEndpointTable()

	// 精确 IPv4 匹配
	tbl.Upsert(ipProtoTCP, netip.MustParseAddr("192.168.1.10"), 51234, 1001, 11)
	if pid, ok := tbl.Lookup(ipProtoTCP, netip.MustParseAddr("192.168.1.10"), 51234); !ok || pid != 1001 {
		t.Fatalf("exact lookup failed: pid=%d ok=%v", pid, ok)
	}

	// IPv4 通配 0.0.0.0 匹配
	tbl.Upsert(ipProtoUDP, netip.IPv4Unspecified(), 52000, 1002, 12)
	if pid, ok := tbl.Lookup(ipProtoUDP, netip.MustParseAddr("10.0.0.5"), 52000); !ok || pid != 1002 {
		t.Fatalf("wildcard v4 lookup failed: pid=%d ok=%v", pid, ok)
	}

	// 双栈 IPv6 通配 :: 匹配 IPv4 流量
	tbl.Upsert(ipProtoUDP, netip.IPv6Unspecified(), 53000, 1003, 13)
	if pid, ok := tbl.Lookup(ipProtoUDP, netip.MustParseAddr("192.168.1.10"), 53000); !ok || pid != 1003 {
		t.Fatalf("dual-stack wildcard lookup failed: pid=%d ok=%v", pid, ok)
	}

	// MarkClosed 后在 grace 期内仍可查到，超过 grace 期后 Prune 清理
	tbl.MarkClosed(ipProtoTCP, netip.MustParseAddr("192.168.1.10"), 51234, 11)
	if pid, ok := tbl.Lookup(ipProtoTCP, netip.MustParseAddr("192.168.1.10"), 51234); !ok || pid != 1001 {
		t.Fatalf("expected entry readable within close grace: pid=%d ok=%v", pid, ok)
	}
	tbl.Prune(0)
	if _, ok := tbl.Lookup(ipProtoTCP, netip.MustParseAddr("192.168.1.10"), 51234); ok {
		t.Fatal("expected closed entry pruned after grace elapsed")
	}
}

func TestHoldQueueReleaseAndExpire(t *testing.T) {
	q := NewHoldQueue(25 * time.Millisecond)
	now := time.Now()

	if !q.Enqueue(ipProtoTCP, 60001, []byte("syn-pkt"), 0, [64]byte{}, now) {
		t.Fatal("expected enqueue to succeed")
	}
	if !q.Enqueue(ipProtoUDP, 60002, []byte("udp-pkt"), 0, [64]byte{}, now) {
		t.Fatal("expected second enqueue to succeed")
	}

	// SOCKET 事件到达立即释放
	released := q.ReleaseByEndpoint(ipProtoTCP, 60001)
	if len(released) != 1 || string(released[0].pkt) != "syn-pkt" {
		t.Fatalf("unexpected released packets: %+v", released)
	}

	// 未超时前 DrainExpired 为空
	if expired := q.DrainExpired(now.Add(10 * time.Millisecond)); len(expired) != 0 {
		t.Fatalf("expected 0 expired before ttl, got %d", len(expired))
	}

	// 超过 TTL 后 DrainExpired 取出
	expired := q.DrainExpired(now.Add(30 * time.Millisecond))
	if len(expired) != 1 || string(expired[0].pkt) != "udp-pkt" {
		t.Fatalf("unexpected expired packets: %+v", expired)
	}
}

func TestFlowOwnerRegistryLifecycle(t *testing.T) {
	reg := NewFlowOwnerRegistry()
	reg.Register("tcp", 49152, FlowOwnerInfo{
		Process:     "chrome.exe",
		ProcessPath: `C:\Program Files\Google\Chrome\Application\chrome.exe`,
		PID:         8888,
		RuleID:      "r1",
	})

	snap := reg.Snapshot()
	got, ok := snap["tcp:49152"]
	if !ok || got.Process != "chrome.exe" || got.PID != 8888 {
		t.Fatalf("unexpected snapshot entry: %+v ok=%v", got, ok)
	}

	// MarkClosed 后 90s grace 内仍保留供已关闭连接还原
	reg.MarkClosed("tcp", 49152)
	if _, ok := reg.Snapshot()["tcp:49152"]; !ok {
		t.Fatal("expected closed owner to remain visible during grace period")
	}
}

func TestDNSWireParsingAndReverseCache(t *testing.T) {
	// 构造最小 DNS A 查询与响应（example.com -> 93.184.216.34, TTL=120）
	query := []byte{
		0x12, 0x34, // ID
		0x01, 0x00, // Standard query, RD=1
		0x00, 0x01, // QDCOUNT=1
		0x00, 0x00, // ANCOUNT=0
		0x00, 0x00, // NSCOUNT=0
		0x00, 0x00, // ARCOUNT=0
		7, 'e', 'x', 'a', 'm', 'p', 'l', 'e',
		3, 'c', 'o', 'm',
		0,
		0x00, 0x01, // QTYPE=A
		0x00, 0x01, // QCLASS=IN
	}

	qname, ok := extractDNSQueryName(query)
	if !ok || qname != "example.com" {
		t.Fatalf("extractDNSQueryName failed: qname=%q ok=%v", qname, ok)
	}
	if isLocalOrBypassDNSName(qname) {
		t.Fatalf("example.com should not be treated as local")
	}
	if !isLocalOrBypassDNSName("myhost.local") || !isLocalOrBypassDNSName("localhost") || !isLocalOrBypassDNSName("nas") {
		t.Fatal("expected local/single-label hostnames to bypass DNS proxy")
	}

	// 构造响应：复用 query 并将 QR=1, ANCOUNT=1，附带压缩指针 A 记录
	resp := append([]byte(nil), query...)
	resp[2] = 0x81
	resp[3] = 0x80
	binary.BigEndian.PutUint16(resp[6:8], 1)
	resp = append(resp,
		0xC0, 0x0C, // 指针指向 offset 12 (example.com)
		0x00, 0x01, // TYPE=A
		0x00, 0x01, // CLASS=IN
		0x00, 0x00, 0x00, 0x78, // TTL=120s
		0x00, 0x04, // RDLENGTH=4
		93, 184, 216, 34,
	)

	ansName, ips, ttl := extractDNSAnswerIPs(resp)
	if ansName != "example.com" || len(ips) != 1 || !ips[0].Equal(net.ParseIP("93.184.216.34")) || ttl != 120*time.Second {
		t.Fatalf("extractDNSAnswerIPs unexpected: name=%q ips=%v ttl=%v", ansName, ips, ttl)
	}

	cache := NewReverseDNSCache(64)
	cache.Record(ansName, ips, ttl)
	if domain, hit := cache.Lookup(net.ParseIP("93.184.216.34")); !hit || domain != "example.com" {
		t.Fatalf("ReverseDNSCache lookup failed: domain=%q hit=%v", domain, hit)
	}

	servfail := buildDNSServFail(query)
	if len(servfail) != 12 || servfail[0] != 0x12 || servfail[1] != 0x34 || (servfail[3]&0x0F) != 2 {
		t.Fatalf("unexpected SERVFAIL response: %x", servfail)
	}
}
