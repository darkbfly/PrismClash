package main

import (
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"time"
)

// DialSOCKS5TCP 通过无认证 SOCKS5 协议连接到目标 IPv4/IPv6:Port。
func DialSOCKS5TCP(proxyAddr string, targetIP net.IP, targetPort uint16) (net.Conn, error) {
	return DialSOCKS5TCPHost(proxyAddr, "", targetIP, targetPort)
}

// DialSOCKS5TCPHost 优先使用域名（ATYP=0x03），为空时回退为 IPv4/IPv6 地址发起 SOCKS5 CONNECT。
func DialSOCKS5TCPHost(proxyAddr, targetHost string, targetIP net.IP, targetPort uint16) (net.Conn, error) {
	conn, err := net.DialTimeout("tcp", proxyAddr, 8*time.Second)
	if err != nil {
		return nil, err
	}
	_ = conn.SetDeadline(time.Now().Add(8 * time.Second))

	if err := socks5Handshake(conn); err != nil {
		_ = conn.Close()
		return nil, err
	}

	req, err := buildSOCKS5ConnectHostRequest(targetHost, targetIP, targetPort)
	if err != nil {
		_ = conn.Close()
		return nil, err
	}

	if _, err := conn.Write(req); err != nil {
		_ = conn.Close()
		return nil, err
	}

	if err := readSOCKS5Reply(conn); err != nil {
		_ = conn.Close()
		return nil, err
	}
	_ = conn.SetDeadline(time.Time{})
	return conn, nil
}

func buildSOCKS5ConnectHostRequest(targetHost string, targetIP net.IP, targetPort uint16) ([]byte, error) {
	if targetHost != "" && len(targetHost) <= 255 {
		req := make([]byte, 7+len(targetHost))
		req[0] = 0x05 // VER
		req[1] = 0x01 // CONNECT
		req[2] = 0x00 // RSV
		req[3] = 0x03 // ATYP DOMAIN
		req[4] = byte(len(targetHost))
		copy(req[5:5+len(targetHost)], targetHost)
		binary.BigEndian.PutUint16(req[5+len(targetHost):], targetPort)
		return req, nil
	}
	return buildSOCKS5ConnectRequest(targetIP, targetPort)
}

func buildSOCKS5ConnectRequest(targetIP net.IP, targetPort uint16) ([]byte, error) {
	if ip4 := targetIP.To4(); ip4 != nil {
		req := make([]byte, 10)
		req[0] = 0x05 // VER
		req[1] = 0x01 // CONNECT
		req[2] = 0x00 // RSV
		req[3] = 0x01 // ATYP IPv4
		copy(req[4:8], ip4)
		binary.BigEndian.PutUint16(req[8:10], targetPort)
		return req, nil
	}
	if ip16 := targetIP.To16(); ip16 != nil {
		req := make([]byte, 22)
		req[0] = 0x05 // VER
		req[1] = 0x01 // CONNECT
		req[2] = 0x00 // RSV
		req[3] = 0x04 // ATYP IPv6
		copy(req[4:20], ip16)
		binary.BigEndian.PutUint16(req[20:22], targetPort)
		return req, nil
	}
	return nil, fmt.Errorf("invalid target IP: %v", targetIP)
}

// StartSOCKS5UDPAssociate 发起 SOCKS5 UDP ASSOCIATE。
func StartSOCKS5UDPAssociate(proxyAddr string) (net.Conn, *net.UDPAddr, error) {
	conn, err := net.DialTimeout("tcp", proxyAddr, 8*time.Second)
	if err != nil {
		return nil, nil, err
	}
	_ = conn.SetDeadline(time.Now().Add(8 * time.Second))
	if err := socks5Handshake(conn); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}

	req := []byte{0x05, 0x03, 0x00, 0x01, 0, 0, 0, 0, 0, 0}
	if _, err := conn.Write(req); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}

	hdr := make([]byte, 4)
	if _, err := io.ReadFull(conn, hdr); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	if hdr[1] != 0x00 {
		_ = conn.Close()
		return nil, nil, fmt.Errorf("socks5 udp associate rejected: rep=%d", hdr[1])
	}

	var bindIP net.IP
	switch hdr[3] {
	case 0x01:
		buf := make([]byte, 4)
		if _, err := io.ReadFull(conn, buf); err != nil {
			_ = conn.Close()
			return nil, nil, err
		}
		bindIP = net.IP(buf)
	case 0x04:
		buf := make([]byte, 16)
		if _, err := io.ReadFull(conn, buf); err != nil {
			_ = conn.Close()
			return nil, nil, err
		}
		bindIP = net.IP(buf)
	case 0x03:
		l := make([]byte, 1)
		if _, err := io.ReadFull(conn, l); err != nil {
			_ = conn.Close()
			return nil, nil, err
		}
		buf := make([]byte, int(l[0]))
		if _, err := io.ReadFull(conn, buf); err != nil {
			_ = conn.Close()
			return nil, nil, err
		}
		bindIP = net.ParseIP(string(buf))
	default:
		_ = conn.Close()
		return nil, nil, fmt.Errorf("unsupported ATYP: %d", hdr[3])
	}

	portBuf := make([]byte, 2)
	if _, err := io.ReadFull(conn, portBuf); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	bindPort := binary.BigEndian.Uint16(portBuf)

	if bindIP == nil || bindIP.IsUnspecified() {
		host, _, _ := net.SplitHostPort(proxyAddr)
		bindIP = net.ParseIP(host)
	}
	_ = conn.SetDeadline(time.Time{})
	return conn, &net.UDPAddr{IP: bindIP, Port: int(bindPort)}, nil
}

// EncodeSOCKS5UDPPacket 封装 SOCKS5 UDP 请求包（支持 IPv4 与 IPv6）。
func EncodeSOCKS5UDPPacket(dstIP net.IP, dstPort uint16, payload []byte) []byte {
	if ip4 := dstIP.To4(); ip4 != nil {
		pkt := make([]byte, 10+len(payload))
		pkt[3] = 0x01 // IPv4
		copy(pkt[4:8], ip4)
		binary.BigEndian.PutUint16(pkt[8:10], dstPort)
		copy(pkt[10:], payload)
		return pkt
	}
	ip16 := dstIP.To16()
	if ip16 == nil {
		ip16 = net.IPv6zero
	}
	pkt := make([]byte, 22+len(payload))
	pkt[3] = 0x04 // IPv6
	copy(pkt[4:20], ip16)
	binary.BigEndian.PutUint16(pkt[20:22], dstPort)
	copy(pkt[22:], payload)
	return pkt
}

// DecodeSOCKS5UDPPacket 解包 SOCKS5 UDP 响应数据报（支持 IPv4 与 IPv6）。
func DecodeSOCKS5UDPPacket(pkt []byte) (net.IP, uint16, []byte, error) {
	if len(pkt) < 10 {
		return nil, 0, nil, fmt.Errorf("socks5 udp packet too short: %d", len(pkt))
	}
	if pkt[2] != 0x00 {
		return nil, 0, nil, fmt.Errorf("fragmented socks5 udp not supported")
	}
	switch pkt[3] {
	case 0x01:
		ip := net.IP(append([]byte(nil), pkt[4:8]...))
		port := binary.BigEndian.Uint16(pkt[8:10])
		return ip, port, pkt[10:], nil
	case 0x04:
		if len(pkt) < 22 {
			return nil, 0, nil, fmt.Errorf("socks5 ipv6 udp packet too short: %d", len(pkt))
		}
		ip := net.IP(append([]byte(nil), pkt[4:20]...))
		port := binary.BigEndian.Uint16(pkt[20:22])
		return ip, port, pkt[22:], nil
	case 0x03:
		if len(pkt) < 7 {
			return nil, 0, nil, fmt.Errorf("socks5 domain udp packet too short: %d", len(pkt))
		}
		dlen := int(pkt[4])
		if len(pkt) < 5+dlen+2 {
			return nil, 0, nil, fmt.Errorf("socks5 domain udp packet truncated: %d < %d", len(pkt), 5+dlen+2)
		}
		host := string(pkt[5 : 5+dlen])
		port := binary.BigEndian.Uint16(pkt[5+dlen : 7+dlen])
		ip := net.ParseIP(host)
		if ip == nil {
			return nil, 0, nil, fmt.Errorf("socks5 udp domain reply not an IP literal: %q", host)
		}
		return ip, port, pkt[7+dlen:], nil
	default:
		return nil, 0, nil, fmt.Errorf("unsupported socks5 udp ATYP: %d", pkt[3])
	}
}

func socks5Handshake(conn net.Conn) error {
	if _, err := conn.Write([]byte{0x05, 0x01, 0x00}); err != nil {
		return err
	}
	resp := make([]byte, 2)
	if _, err := io.ReadFull(conn, resp); err != nil {
		return err
	}
	if resp[0] != 0x05 || resp[1] != 0x00 {
		return fmt.Errorf("socks5 auth failed: %v", resp)
	}
	return nil
}

func readSOCKS5Reply(conn net.Conn) error {
	hdr := make([]byte, 4)
	if _, err := io.ReadFull(conn, hdr); err != nil {
		return err
	}
	if hdr[1] != 0x00 {
		return fmt.Errorf("socks5 connect failed: rep=%d", hdr[1])
	}
	var addrLen int
	switch hdr[3] {
	case 0x01:
		addrLen = 4
	case 0x04:
		addrLen = 16
	case 0x03:
		l := make([]byte, 1)
		if _, err := io.ReadFull(conn, l); err != nil {
			return err
		}
		addrLen = int(l[0])
	default:
		return fmt.Errorf("invalid socks5 ATYP: %d", hdr[3])
	}
	discard := make([]byte, addrLen+2)
	_, err := io.ReadFull(conn, discard)
	return err
}
