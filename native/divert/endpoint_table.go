package main

import (
	"net"
	"net/netip"
	"sync"
	"time"
)

const (
	holdQueueDefaultTTL    = 25 * time.Millisecond
	holdQueueMaxPackets    = 256
	holdQueueMaxBytes      = 512 * 1024
	holdQueueMaxPerKey     = 8
	endpointCloseGraceTime = 3 * time.Second
)

// EndpointKey 标识一个本地 socket 端点（精确 IP 或通配 IP）。
type EndpointKey struct {
	Protocol  uint8
	LocalIP   netip.Addr
	LocalPort uint16
}

type endpointEntry struct {
	pid        uint32
	endpointID uint64
	updatedAt  time.Time
	closedAt   time.Time
}

// EndpointTable 基于 WinDivert SOCKET 层事件维护本地 socket -> PID 的 O(1) 实时映射。
type EndpointTable struct {
	mu      sync.RWMutex
	entries map[EndpointKey]endpointEntry
	byID    map[uint64]EndpointKey
}

func NewEndpointTable() *EndpointTable {
	return &EndpointTable{
		entries: make(map[EndpointKey]endpointEntry, 1024),
		byID:    make(map[uint64]EndpointKey, 1024),
	}
}

func normalizeEndpointAddr(a netip.Addr) netip.Addr {
	if !a.IsValid() {
		return netip.IPv4Unspecified()
	}
	return a.Unmap()
}

func netIPToAddr(ip net.IP, isIPv6 bool) netip.Addr {
	if !isIPv6 {
		if ip4 := ip.To4(); ip4 != nil {
			return netip.AddrFrom4([4]byte{ip4[0], ip4[1], ip4[2], ip4[3]})
		}
		return netip.IPv4Unspecified()
	}
	if ip16 := ip.To16(); ip16 != nil {
		var b [16]byte
		copy(b[:], ip16)
		return netip.AddrFrom16(b).Unmap()
	}
	return netip.IPv6Unspecified()
}

func (t *EndpointTable) Upsert(proto uint8, localIP netip.Addr, localPort uint16, pid uint32, endpointID uint64) {
	if pid == 0 || localPort == 0 {
		return
	}
	localIP = normalizeEndpointAddr(localIP)
	key := EndpointKey{Protocol: proto, LocalIP: localIP, LocalPort: localPort}
	now := time.Now()

	t.mu.Lock()
	t.entries[key] = endpointEntry{
		pid:        pid,
		endpointID: endpointID,
		updatedAt:  now,
	}
	if endpointID != 0 {
		t.byID[endpointID] = key
	}
	t.mu.Unlock()
}

func (t *EndpointTable) MarkClosed(proto uint8, localIP netip.Addr, localPort uint16, endpointID uint64) {
	now := time.Now()
	t.mu.Lock()
	defer t.mu.Unlock()

	if endpointID != 0 {
		if key, ok := t.byID[endpointID]; ok {
			if e, exists := t.entries[key]; exists && e.endpointID == endpointID {
				e.closedAt = now
				t.entries[key] = e
			}
			delete(t.byID, endpointID)
			return
		}
	}
	if localPort != 0 {
		key := EndpointKey{Protocol: proto, LocalIP: normalizeEndpointAddr(localIP), LocalPort: localPort}
		if e, exists := t.entries[key]; exists {
			e.closedAt = now
			t.entries[key] = e
		}
	}
}

func (t *EndpointTable) Lookup(proto uint8, localIP netip.Addr, localPort uint16) (uint32, bool) {
	if localPort == 0 {
		return 0, false
	}
	localIP = normalizeEndpointAddr(localIP)
	t.mu.RLock()
	defer t.mu.RUnlock()

	if e, ok := t.entries[EndpointKey{Protocol: proto, LocalIP: localIP, LocalPort: localPort}]; ok && e.pid != 0 {
		return e.pid, true
	}
	wild := netip.IPv6Unspecified()
	if localIP.Is4() {
		wild = netip.IPv4Unspecified()
	}
	if e, ok := t.entries[EndpointKey{Protocol: proto, LocalIP: wild, LocalPort: localPort}]; ok && e.pid != 0 {
		return e.pid, true
	}
	if localIP.Is4() {
		if e, ok := t.entries[EndpointKey{Protocol: proto, LocalIP: netip.IPv6Unspecified(), LocalPort: localPort}]; ok && e.pid != 0 {
			return e.pid, true
		}
	}
	return 0, false
}

func (t *EndpointTable) Prune(grace time.Duration) {
	now := time.Now()
	t.mu.Lock()
	for k, e := range t.entries {
		if !e.closedAt.IsZero() && now.Sub(e.closedAt) >= grace {
			delete(t.entries, k)
			if e.endpointID != 0 {
				delete(t.byID, e.endpointID)
			}
		}
	}
	t.mu.Unlock()
}

func (t *EndpointTable) Reset() {
	t.mu.Lock()
	t.entries = make(map[EndpointKey]endpointEntry, 1024)
	t.byID = make(map[uint64]EndpointKey, 1024)
	t.mu.Unlock()
}

// holdKey 按 (protocol, localPort) 对短暂乱序包分组，确保通配 bind 到达时也能唤醒精确 IP 的等待包。
type holdKey struct {
	Protocol  uint8
	LocalPort uint16
}

type heldPacket struct {
	pkt      []byte
	addrData [64]byte
	flags    uint32
	enqueued time.Time
}

// HoldQueue 在 NETWORK 包先于 SOCKET 事件到达时提供短暂缓冲（默认 25ms），消除竞态漏分流。
type HoldQueue struct {
	mu         sync.Mutex
	byKey      map[holdKey][]heldPacket
	totalPkts  int
	totalBytes int
	ttl        time.Duration
}

func NewHoldQueue(ttl time.Duration) *HoldQueue {
	if ttl <= 0 {
		ttl = holdQueueDefaultTTL
	}
	return &HoldQueue{
		byKey: make(map[holdKey][]heldPacket, 64),
		ttl:   ttl,
	}
}

// Enqueue 尝试暂存数据包；超出配额时返回 false（调用方应立即按常规路径处理或放行）。
func (q *HoldQueue) Enqueue(proto uint8, localPort uint16, pkt []byte, flags uint32, addrData [64]byte, now time.Time) bool {
	if localPort == 0 || len(pkt) == 0 {
		return false
	}
	key := holdKey{Protocol: proto, LocalPort: localPort}

	q.mu.Lock()
	defer q.mu.Unlock()
	if q.totalPkts >= holdQueueMaxPackets || q.totalBytes+len(pkt) > holdQueueMaxBytes {
		return false
	}
	list := q.byKey[key]
	if len(list) >= holdQueueMaxPerKey {
		return false
	}
	copied := append([]byte(nil), pkt...)
	q.byKey[key] = append(list, heldPacket{
		pkt:      copied,
		addrData: addrData,
		flags:    flags,
		enqueued: now,
	})
	q.totalPkts++
	q.totalBytes += len(copied)
	return true
}

// ReleaseByEndpoint 在 SOCKET 事件到达时立即取出对应 (proto, localPort) 的全部暂存包。
func (q *HoldQueue) ReleaseByEndpoint(proto uint8, localPort uint16) []heldPacket {
	key := holdKey{Protocol: proto, LocalPort: localPort}
	q.mu.Lock()
	list := q.byKey[key]
	if len(list) == 0 {
		q.mu.Unlock()
		return nil
	}
	delete(q.byKey, key)
	for _, hp := range list {
		q.totalPkts--
		q.totalBytes -= len(hp.pkt)
	}
	q.mu.Unlock()
	return list
}

// DrainExpired 取出所有已超过 TTL 的暂存包。
func (q *HoldQueue) DrainExpired(now time.Time) []heldPacket {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.totalPkts == 0 {
		return nil
	}
	var expired []heldPacket
	for key, list := range q.byKey {
		var keep []heldPacket
		for _, hp := range list {
			if now.Sub(hp.enqueued) >= q.ttl {
				expired = append(expired, hp)
				q.totalPkts--
				q.totalBytes -= len(hp.pkt)
			} else {
				keep = append(keep, hp)
			}
		}
		if len(keep) == 0 {
			delete(q.byKey, key)
		} else {
			q.byKey[key] = keep
		}
	}
	return expired
}

// DrainAll 清空并返回全部暂存包（用于 Stop 时释放）。
func (q *HoldQueue) DrainAll() []heldPacket {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.totalPkts == 0 {
		return nil
	}
	out := make([]heldPacket, 0, q.totalPkts)
	for k, list := range q.byKey {
		out = append(out, list...)
		delete(q.byKey, k)
	}
	q.totalPkts = 0
	q.totalBytes = 0
	return out
}
