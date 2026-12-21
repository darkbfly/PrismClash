package main

import (
	"bytes"
	"encoding/binary"
	"net"
	"testing"
)

func buildTestTLSClientHello(serverName string) []byte {
	var body bytes.Buffer
	// legacy_version (TLS 1.2)
	body.Write([]byte{0x03, 0x03})
	// random (32 bytes)
	body.Write(make([]byte, 32))
	// session_id length = 0
	body.WriteByte(0)
	// cipher_suites: length 2 + one suite
	body.Write([]byte{0x00, 0x02, 0x13, 0x01})
	// compression_methods: length 1 + null
	body.Write([]byte{0x01, 0x00})

	// SNI extension
	nameBytes := []byte(serverName)
	var sniList bytes.Buffer
	sniList.WriteByte(0x00) // host_name
	var tmp2 [2]byte
	binary.BigEndian.PutUint16(tmp2[:], uint16(len(nameBytes)))
	sniList.Write(tmp2[:])
	sniList.Write(nameBytes)

	var sniExtData bytes.Buffer
	binary.BigEndian.PutUint16(tmp2[:], uint16(sniList.Len()))
	sniExtData.Write(tmp2[:])
	sniExtData.Write(sniList.Bytes())

	var exts bytes.Buffer
	binary.BigEndian.PutUint16(tmp2[:], 0x0000) // server_name
	exts.Write(tmp2[:])
	binary.BigEndian.PutUint16(tmp2[:], uint16(sniExtData.Len()))
	exts.Write(tmp2[:])
	exts.Write(sniExtData.Bytes())

	binary.BigEndian.PutUint16(tmp2[:], uint16(exts.Len()))
	body.Write(tmp2[:])
	body.Write(exts.Bytes())

	hsLen := body.Len()
	var hs bytes.Buffer
	hs.WriteByte(0x01) // ClientHello
	hs.WriteByte(byte(hsLen >> 16))
	hs.WriteByte(byte(hsLen >> 8))
	hs.WriteByte(byte(hsLen))
	hs.Write(body.Bytes())

	var rec bytes.Buffer
	rec.WriteByte(0x16)           // Handshake
	rec.Write([]byte{0x03, 0x01}) // TLS 1.0 record version
	binary.BigEndian.PutUint16(tmp2[:], uint16(hs.Len()))
	rec.Write(tmp2[:])
	rec.Write(hs.Bytes())
	return rec.Bytes()
}

func TestExtractTLSSNI(t *testing.T) {
	pkt := buildTestTLSClientHello("api.example.com")
	got := extractTLSSNI(pkt)
	if got != "api.example.com" {
		t.Fatalf("expected api.example.com, got %q", got)
	}

	// IP 字面量应返回空字符串以便回退 IP 类型
	ipPkt := buildTestTLSClientHello("1.1.1.1")
	if got := extractTLSSNI(ipPkt); got != "" {
		t.Fatalf("expected empty for IP literal SNI, got %q", got)
	}
}

func TestExtractHTTPHost(t *testing.T) {
	req := []byte("GET / HTTP/1.1\r\nHost: sub.example.org:8080\r\nUser-Agent: test\r\n\r\n")
	if got := extractHTTPHost(req); got != "sub.example.org" {
		t.Fatalf("expected sub.example.org, got %q", got)
	}

	ipReq := []byte("GET / HTTP/1.1\r\nHost: 127.0.0.1:8080\r\n\r\n")
	if got := extractHTTPHost(ipReq); got != "" {
		t.Fatalf("expected empty for IP literal Host, got %q", got)
	}
}

func TestBuildSOCKS5ConnectHostRequest(t *testing.T) {
	req, err := buildSOCKS5ConnectHostRequest("openai.com", net.ParseIP("1.2.3.4"), 443)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(req) != 7+len("openai.com") {
		t.Fatalf("unexpected len: %d", len(req))
	}
	if req[0] != 0x05 || req[1] != 0x01 || req[3] != 0x03 || req[4] != byte(len("openai.com")) {
		t.Fatalf("unexpected header: %v", req[:5])
	}
	if string(req[5:5+len("openai.com")]) != "openai.com" {
		t.Fatalf("unexpected domain: %q", string(req[5:5+len("openai.com")]))
	}
	if port := binary.BigEndian.Uint16(req[len(req)-2:]); port != 443 {
		t.Fatalf("expected port 443, got %d", port)
	}
}
