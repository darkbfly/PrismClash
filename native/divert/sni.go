package main

import (
	"bytes"
	"encoding/binary"
	"io"
	"net"
	"strings"
	"time"
)

const (
	maxPeekBytes      = 4096
	tlsHandshakeType  = 0x16
	tlsClientHello    = 0x01
	tlsExtServerName  = 0x0000
	tlsNameTypeHost   = 0x00
	defaultPeekTimout = 120 * time.Millisecond
)

var httpMethodPrefixes = [][]byte{
	[]byte("GET "),
	[]byte("POST "),
	[]byte("HEAD "),
	[]byte("PUT "),
	[]byte("DELETE "),
	[]byte("PATCH "),
	[]byte("OPTIONS "),
	[]byte("CONNECT "),
}

// PeekHostFromConn 在不丢失任何字节的前提下读取首包，尝试提取 TLS SNI 或 HTTP Host 域名。
func PeekHostFromConn(conn net.Conn, timeout time.Duration) (host string, buffered []byte) {
	if timeout <= 0 {
		timeout = defaultPeekTimout
	}
	_ = conn.SetReadDeadline(time.Now().Add(timeout))
	defer func() {
		_ = conn.SetReadDeadline(time.Time{})
	}()

	buf := make([]byte, maxPeekBytes)
	total := 0

	for total < len(buf) {
		n, err := conn.Read(buf[total:])
		if n > 0 {
			total += n
			data := buf[:total]

			// TLS ClientHello：若记录已完整则立即解析
			if data[0] == tlsHandshakeType {
				if total >= 5 {
					recLen := int(binary.BigEndian.Uint16(data[3:5]))
					need := 5 + recLen
					if need > len(buf) || total >= need {
						return extractTLSSNI(data), data
					}
					continue
				}
				continue
			}

			// 明文 HTTP 请求：读到空行或足够提取 Host 后即可返回
			if isLikelyHTTP(data) {
				if h := extractHTTPHost(data); h != "" {
					return h, data
				}
				if bytes.Contains(data, []byte("\r\n\r\n")) || bytes.Contains(data, []byte("\n\n")) {
					return "", data
				}
				continue
			}

			// 其它协议首包直接返回，回退使用原始目标 IP
			return "", data
		}
		if err != nil {
			if ne, ok := err.(net.Error); ok && ne.Timeout() {
				break
			}
			if err == io.EOF {
				break
			}
			break
		}
	}

	if total == 0 {
		return "", nil
	}
	return "", buf[:total]
}

// extractTLSSNI 从 TLS Handshake Record (ClientHello) 中提取 SNI 域名。
func extractTLSSNI(data []byte) string {
	// TLS Record Header: type(1) + version(2) + length(2)
	if len(data) < 5 || data[0] != tlsHandshakeType {
		return ""
	}
	recLen := int(binary.BigEndian.Uint16(data[3:5]))
	end := 5 + recLen
	if end > len(data) {
		end = len(data)
	}
	p := data[5:end]

	// Handshake Header: msg_type(1) + length(3)
	if len(p) < 4 || p[0] != tlsClientHello {
		return ""
	}
	hsLen := int(p[1])<<16 | int(p[2])<<8 | int(p[3])
	p = p[4:]
	if len(p) > hsLen {
		p = p[:hsLen]
	}

	// ClientHello: legacy_version(2) + random(32)
	if len(p) < 34 {
		return ""
	}
	p = p[34:]

	// session_id
	if len(p) < 1 {
		return ""
	}
	sidLen := int(p[0])
	if len(p) < 1+sidLen {
		return ""
	}
	p = p[1+sidLen:]

	// cipher_suites
	if len(p) < 2 {
		return ""
	}
	csLen := int(binary.BigEndian.Uint16(p[:2]))
	if len(p) < 2+csLen {
		return ""
	}
	p = p[2+csLen:]

	// compression_methods
	if len(p) < 1 {
		return ""
	}
	cmLen := int(p[0])
	if len(p) < 1+cmLen {
		return ""
	}
	p = p[1+cmLen:]

	// extensions
	if len(p) < 2 {
		return ""
	}
	extTotalLen := int(binary.BigEndian.Uint16(p[:2]))
	p = p[2:]
	if len(p) > extTotalLen {
		p = p[:extTotalLen]
	}

	for len(p) >= 4 {
		extType := binary.BigEndian.Uint16(p[0:2])
		extLen := int(binary.BigEndian.Uint16(p[2:4]))
		p = p[4:]
		if len(p) < extLen {
			return ""
		}
		extData := p[:extLen]
		p = p[extLen:]

		if extType != tlsExtServerName {
			continue
		}
		if len(extData) < 2 {
			return ""
		}
		listLen := int(binary.BigEndian.Uint16(extData[0:2]))
		extData = extData[2:]
		if len(extData) > listLen {
			extData = extData[:listLen]
		}
		for len(extData) >= 3 {
			nameType := extData[0]
			nameLen := int(binary.BigEndian.Uint16(extData[1:3]))
			extData = extData[3:]
			if len(extData) < nameLen {
				return ""
			}
			if nameType == tlsNameTypeHost {
				return normalizeDomainHost(string(extData[:nameLen]))
			}
			extData = extData[nameLen:]
		}
	}
	return ""
}

func isLikelyHTTP(data []byte) bool {
	for _, prefix := range httpMethodPrefixes {
		if bytes.HasPrefix(data, prefix) {
			return true
		}
	}
	return false
}

func extractHTTPHost(data []byte) string {
	idx := bytes.Index(data, []byte("\r\n\r\n"))
	header := data
	if idx >= 0 {
		header = data[:idx]
	}
	lines := strings.Split(string(header), "\n")
	for i := 1; i < len(lines); i++ {
		line := strings.TrimSpace(lines[i])
		if line == "" {
			break
		}
		colon := strings.IndexByte(line, ':')
		if colon <= 0 {
			continue
		}
		if !strings.EqualFold(strings.TrimSpace(line[:colon]), "Host") {
			continue
		}
		val := strings.TrimSpace(line[colon+1:])
		if host, _, err := net.SplitHostPort(val); err == nil {
			val = host
		}
		return normalizeDomainHost(val)
	}
	return ""
}

func normalizeDomainHost(raw string) string {
	h := strings.TrimSpace(strings.TrimSuffix(raw, "."))
	if h == "" || len(h) > 253 {
		return ""
	}
	// IP 字面量无需走 DOMAIN 类型
	if net.ParseIP(h) != nil {
		return ""
	}
	for i := 0; i < len(h); i++ {
		c := h[i]
		if c <= 0x20 || c >= 0x7f || c == '/' || c == '\\' || c == ':' {
			return ""
		}
	}
	return h
}
