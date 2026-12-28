package main

import (
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/netip"
	"strings"
	"sync"
	"time"
)

const (
	defaultReverseCacheMaxSize = 8192
	defaultReverseCacheMinTTL  = 30 * time.Second
	defaultReverseCacheMaxTTL  = 600 * time.Second
)

var defaultDNSUpstreams = []string{"1.1.1.1:53", "8.8.8.8:53"}

type reverseDNSEntry struct {
	domain    string
	expiresAt time.Time
}

// ReverseDNSCache 缓存透明 DNS 代理返回的 IP -> Domain 映射，用于在无 SNI 时为 SOCKS5 还原真实域名。
type ReverseDNSCache struct {
	mu      sync.RWMutex
	entries map[netip.Addr]reverseDNSEntry
	maxSize int
}

func NewReverseDNSCache(maxSize int) *ReverseDNSCache {
	if maxSize <= 0 {
		maxSize = defaultReverseCacheMaxSize
	}
	return &ReverseDNSCache{
		entries: make(map[netip.Addr]reverseDNSEntry, 512),
		maxSize: maxSize,
	}
}

func (c *ReverseDNSCache) Record(domain string, ips []net.IP, ttl time.Duration) {
	domain = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(domain)), ".")
	if domain == "" || len(ips) == 0 {
		return
	}
	if ttl < defaultReverseCacheMinTTL {
		ttl = defaultReverseCacheMinTTL
	}
	if ttl > defaultReverseCacheMaxTTL {
		ttl = defaultReverseCacheMaxTTL
	}
	now := time.Now()
	exp := now.Add(ttl)

	c.mu.Lock()
	if len(c.entries) >= c.maxSize {
		for k, v := range c.entries {
			if now.After(v.expiresAt) {
				delete(c.entries, k)
			}
		}
		if len(c.entries) >= c.maxSize {
			removed := 0
			target := c.maxSize / 4
			for k := range c.entries {
				delete(c.entries, k)
				removed++
				if removed >= target {
					break
				}
			}
		}
	}
	for _, rawIP := range ips {
		addr, ok := netip.AddrFromSlice(rawIP)
		if !ok {
			continue
		}
		addr = addr.Unmap()
		if addr.IsValid() {
			c.entries[addr] = reverseDNSEntry{domain: domain, expiresAt: exp}
		}
	}
	c.mu.Unlock()
}

func (c *ReverseDNSCache) Lookup(ip net.IP) (string, bool) {
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return "", false
	}
	addr = addr.Unmap()
	c.mu.RLock()
	ent, exists := c.entries[addr]
	c.mu.RUnlock()
	if !exists || time.Now().After(ent.expiresAt) {
		return "", false
	}
	return ent.domain, true
}

func (c *ReverseDNSCache) Reset() {
	c.mu.Lock()
	c.entries = make(map[netip.Addr]reverseDNSEntry, 512)
	c.mu.Unlock()
}

// isLocalOrBypassDNSName 判断是否为本地/内网域名（应直接放行本地 DNS 解析）。
func isLocalOrBypassDNSName(name string) bool {
	n := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(name)), ".")
	if n == "" {
		return true
	}
	if !strings.Contains(n, ".") {
		return true
	}
	if n == "localhost" ||
		strings.HasSuffix(n, ".localhost") ||
		strings.HasSuffix(n, ".local") ||
		strings.HasSuffix(n, ".lan") ||
		strings.HasSuffix(n, ".home.arpa") ||
		strings.HasSuffix(n, ".internal") ||
		strings.HasSuffix(n, ".in-addr.arpa") ||
		strings.HasSuffix(n, ".ip6.arpa") {
		return true
	}
	return false
}

// extractDNSQueryName 从 DNS 请求报文中提取第一个 Question 的域名。
func extractDNSQueryName(msg []byte) (string, bool) {
	if len(msg) < 12 {
		return "", false
	}
	// QR bit == 0 表示查询
	if (msg[2] & 0x80) != 0 {
		return "", false
	}
	qdCount := binary.BigEndian.Uint16(msg[4:6])
	if qdCount == 0 {
		return "", false
	}
	name, _, ok := readDNSName(msg, 12)
	return name, ok
}

// extractDNSAnswerIPs 从 DNS 响应报文中提取查询域名、所有 A/AAAA 记录 IP 及最小 TTL。
func extractDNSAnswerIPs(msg []byte) (string, []net.IP, time.Duration) {
	if len(msg) < 12 {
		return "", nil, 0
	}
	qdCount := int(binary.BigEndian.Uint16(msg[4:6]))
	anCount := int(binary.BigEndian.Uint16(msg[6:8]))
	if qdCount == 0 || anCount == 0 {
		return "", nil, 0
	}

	off := 12
	var qname string
	for i := 0; i < qdCount; i++ {
		name, nextOff, ok := readDNSName(msg, off)
		if !ok || nextOff+4 > len(msg) {
			return "", nil, 0
		}
		if i == 0 {
			qname = name
		}
		off = nextOff + 4 // QTYPE + QCLASS
	}

	var ips []net.IP
	minTTL := defaultReverseCacheMaxTTL
	hasTTL := false
	for i := 0; i < anCount; i++ {
		_, nextOff, ok := readDNSName(msg, off)
		if !ok || nextOff+10 > len(msg) {
			break
		}
		rrType := binary.BigEndian.Uint16(msg[nextOff : nextOff+2])
		rrClass := binary.BigEndian.Uint16(msg[nextOff+2 : nextOff+4])
		ttlSec := binary.BigEndian.Uint32(msg[nextOff+4 : nextOff+8])
		rdLen := int(binary.BigEndian.Uint16(msg[nextOff+8 : nextOff+10]))
		rdataStart := nextOff + 10
		rdataEnd := rdataStart + rdLen
		if rdataEnd > len(msg) {
			break
		}
		if rrClass == 1 {
			if rrType == 1 && rdLen == 4 {
				ips = append(ips, net.IP(append([]byte(nil), msg[rdataStart:rdataEnd]...)))
				ttl := time.Duration(ttlSec) * time.Second
				if !hasTTL || ttl < minTTL {
					minTTL = ttl
					hasTTL = true
				}
			} else if rrType == 28 && rdLen == 16 {
				ips = append(ips, net.IP(append([]byte(nil), msg[rdataStart:rdataEnd]...)))
				ttl := time.Duration(ttlSec) * time.Second
				if !hasTTL || ttl < minTTL {
					minTTL = ttl
					hasTTL = true
				}
			}
		}
		off = rdataEnd
	}
	return qname, ips, minTTL
}

func readDNSName(msg []byte, start int) (string, int, bool) {
	if start < 0 || start >= len(msg) {
		return "", 0, false
	}
	var labels []string
	off := start
	nextAfterFirstPtr := -1
	jumps := 0

	for off < len(msg) {
		length := int(msg[off])
		if length == 0 {
			off++
			if nextAfterFirstPtr < 0 {
				nextAfterFirstPtr = off
			}
			return strings.Join(labels, "."), nextAfterFirstPtr, true
		}
		// 压缩指针：高两位为 11
		if (length & 0xC0) == 0xC0 {
			if off+1 >= len(msg) {
				return "", 0, false
			}
			ptr := int(binary.BigEndian.Uint16(msg[off:off+2]) & 0x3FFF)
			if ptr >= len(msg) {
				return "", 0, false
			}
			if nextAfterFirstPtr < 0 {
				nextAfterFirstPtr = off + 2
			}
			jumps++
			if jumps > 16 {
				return "", 0, false
			}
			off = ptr
			continue
		}
		if (length & 0xC0) != 0 {
			return "", 0, false
		}
		off++
		if off+length > len(msg) {
			return "", 0, false
		}
		labels = append(labels, string(msg[off:off+length]))
		off += length
	}
	return "", 0, false
}

// buildDNSServFail 根据原查询报文构造最小合法的 SERVFAIL (RCODE=2) 响应。
func buildDNSServFail(query []byte) []byte {
	if len(query) < 12 {
		return nil
	}
	resp := make([]byte, 12)
	copy(resp[0:2], query[0:2]) // Transaction ID
	// QR=1, Opcode=原样, RD=原样
	resp[2] = (query[2] & 0x79) | 0x80
	// RA=1, RCODE=2 (SERVFAIL)
	resp[3] = 0x82
	return resp
}

// forwardDNSOverSOCKS5TCP 将原始 UDP DNS 查询封装为 RFC 1035 TCP-DNS，经本地 SOCKS5 代理发往纯净上游。
// 使用 TCP-over-SOCKS5 可兼容不支持 UDP 的代理节点，并将解析结果写入 ReverseDNSCache。
func forwardDNSOverSOCKS5TCP(proxyAddr string, upstreams []string, query []byte, cache *ReverseDNSCache) ([]byte, error) {
	if len(query) < 12 || len(query) > 65535 {
		return nil, fmt.Errorf("invalid dns query size: %d", len(query))
	}
	if len(upstreams) == 0 {
		upstreams = defaultDNSUpstreams
	}

	var lastErr error
	for _, up := range upstreams {
		host, portStr, err := net.SplitHostPort(strings.TrimSpace(up))
		if err != nil {
			host = strings.TrimSpace(up)
			portStr = "53"
		}
		upIP := net.ParseIP(host)
		if upIP == nil {
			lastErr = fmt.Errorf("invalid dns upstream IP %q", up)
			continue
		}
		portNum, err := net.LookupPort("tcp", portStr)
		if err != nil || portNum <= 0 || portNum > 65535 {
			portNum = 53
		}

		resp, err := exchangeOneDNSOverSOCKS5TCP(proxyAddr, upIP, uint16(portNum), query)
		if err != nil {
			lastErr = err
			continue
		}
		if cache != nil {
			if qname, ips, ttl := extractDNSAnswerIPs(resp); qname != "" && len(ips) > 0 {
				cache.Record(qname, ips, ttl)
			}
		}
		return resp, nil
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("no valid dns upstreams")
	}
	return nil, lastErr
}

func exchangeOneDNSOverSOCKS5TCP(proxyAddr string, upIP net.IP, upPort uint16, query []byte) ([]byte, error) {
	conn, err := DialSOCKS5TCP(proxyAddr, upIP, upPort)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))

	framed := make([]byte, 2+len(query))
	binary.BigEndian.PutUint16(framed[0:2], uint16(len(query)))
	copy(framed[2:], query)
	if _, err := conn.Write(framed); err != nil {
		return nil, err
	}

	var lenBuf [2]byte
	if _, err := io.ReadFull(conn, lenBuf[:]); err != nil {
		return nil, err
	}
	respLen := int(binary.BigEndian.Uint16(lenBuf[:]))
	if respLen < 12 {
		return nil, fmt.Errorf("invalid tcp dns response length: %d", respLen)
	}
	resp := make([]byte, respLen)
	if _, err := io.ReadFull(conn, resp); err != nil {
		return nil, err
	}
	return resp, nil
}
