package main

import (
	"encoding/binary"
	"fmt"
	"net"
)

const (
	ipProtoTCP = 6
	ipProtoUDP = 17
)

// PacketView 提供对 IPv4/IPv6 + TCP/UDP 数据包的解析视图。
type PacketView struct {
	Raw      []byte
	Version  uint8 // 4 or 6
	L4Offset int
	Protocol uint8
	SrcIP    net.IP
	DstIP    net.IP
	SrcPort  uint16
	DstPort  uint16
	TCPFlags uint8
	Payload  []byte
}

// ParsePacket 解析 IPv4 或 IPv6 的 TCP/UDP 数据包。
func ParsePacket(raw []byte) (*PacketView, error) {
	if len(raw) < 1 {
		return nil, fmt.Errorf("empty packet")
	}
	version := raw[0] >> 4
	switch version {
	case 4:
		return parseIPv4(raw)
	case 6:
		return parseIPv6(raw)
	default:
		return nil, fmt.Errorf("unsupported ip version: %d", version)
	}
}

func parseIPv4(raw []byte) (*PacketView, error) {
	if len(raw) < 20 {
		return nil, fmt.Errorf("ipv4 packet too short: %d", len(raw))
	}
	ihl := int(raw[0]&0x0f) * 4
	if ihl < 20 || len(raw) < ihl {
		return nil, fmt.Errorf("invalid ipv4 IHL: %d", ihl)
	}
	proto := raw[9]
	v := &PacketView{
		Raw:      raw,
		Version:  4,
		L4Offset: ihl,
		Protocol: proto,
		SrcIP:    net.IP(append([]byte(nil), raw[12:16]...)),
		DstIP:    net.IP(append([]byte(nil), raw[16:20]...)),
	}
	if err := parseL4(v, raw[ihl:]); err != nil {
		return nil, err
	}
	return v, nil
}

func parseIPv6(raw []byte) (*PacketView, error) {
	if len(raw) < 40 {
		return nil, fmt.Errorf("ipv6 packet too short: %d", len(raw))
	}
	nextHdr := raw[6]
	offset := 40

	// 跳过常见 IPv6 扩展首部（逐跳、路由、目的选项）
	for step := 0; step < 8; step++ {
		if nextHdr != 0 && nextHdr != 43 && nextHdr != 60 {
			break
		}
		if len(raw) < offset+2 {
			return nil, fmt.Errorf("truncated ipv6 extension header")
		}
		extNext := raw[offset]
		extLen := (int(raw[offset+1]) + 1) * 8
		if len(raw) < offset+extLen {
			return nil, fmt.Errorf("invalid ipv6 extension length")
		}
		nextHdr = extNext
		offset += extLen
	}

	v := &PacketView{
		Raw:      raw,
		Version:  6,
		L4Offset: offset,
		Protocol: nextHdr,
		SrcIP:    net.IP(append([]byte(nil), raw[8:24]...)),
		DstIP:    net.IP(append([]byte(nil), raw[24:40]...)),
	}
	if err := parseL4(v, raw[offset:]); err != nil {
		return nil, err
	}
	return v, nil
}

func parseL4(v *PacketView, l4 []byte) error {
	switch v.Protocol {
	case ipProtoTCP:
		if len(l4) < 20 {
			return fmt.Errorf("tcp header too short: %d", len(l4))
		}
		v.SrcPort = binary.BigEndian.Uint16(l4[0:2])
		v.DstPort = binary.BigEndian.Uint16(l4[2:4])
		dataOffset := int(l4[12]>>4) * 4
		if dataOffset < 20 || len(l4) < dataOffset {
			return fmt.Errorf("invalid tcp data offset: %d", dataOffset)
		}
		v.TCPFlags = l4[13]
		v.Payload = l4[dataOffset:]
		return nil
	case ipProtoUDP:
		if len(l4) < 8 {
			return fmt.Errorf("udp header too short: %d", len(l4))
		}
		v.SrcPort = binary.BigEndian.Uint16(l4[0:2])
		v.DstPort = binary.BigEndian.Uint16(l4[2:4])
		v.Payload = l4[8:]
		return nil
	default:
		return fmt.Errorf("unsupported transport protocol: %d", v.Protocol)
	}
}

// RewriteEndpoints 原地修改 IPv4 或 IPv6 数据包的源/目的地址与端口并重算校验和。
func RewriteEndpoints(raw []byte, v *PacketView, newSrcIP, newDstIP net.IP, newSrcPort, newDstPort uint16) {
	if v.Version == 4 {
		if s4 := newSrcIP.To4(); s4 != nil {
			copy(raw[12:16], s4)
		}
		if d4 := newDstIP.To4(); d4 != nil {
			copy(raw[16:20], d4)
		}
	} else if v.Version == 6 {
		if s16 := newSrcIP.To16(); s16 != nil {
			copy(raw[8:24], s16)
		}
		if d16 := newDstIP.To16(); d16 != nil {
			copy(raw[24:40], d16)
		}
	}

	l4 := raw[v.L4Offset:]
	binary.BigEndian.PutUint16(l4[0:2], newSrcPort)
	binary.BigEndian.PutUint16(l4[2:4], newDstPort)

	if v.Version == 4 {
		ComputeIPv4Checksums(raw, v.L4Offset, v.Protocol)
	} else if v.Version == 6 {
		ComputeIPv6Checksums(raw, v.L4Offset, v.Protocol)
	}
}

// BuildInboundUDPPacket 构造发往本机协议栈的 IPv4 或 IPv6 入站 UDP 数据包。
func BuildInboundUDPPacket(isIPv6 bool, srcIP, dstIP net.IP, srcPort, dstPort uint16, payload []byte) []byte {
	if !isIPv6 {
		s4 := srcIP.To4()
		d4 := dstIP.To4()
		if s4 == nil {
			s4 = net.IPv4zero.To4()
		}
		if d4 == nil {
			d4 = net.IPv4zero.To4()
		}
		totalLen := 20 + 8 + len(payload)
		pkt := make([]byte, totalLen)
		pkt[0] = 0x45
		binary.BigEndian.PutUint16(pkt[2:4], uint16(totalLen))
		pkt[8] = 64
		pkt[9] = ipProtoUDP
		copy(pkt[12:16], s4)
		copy(pkt[16:20], d4)

		udp := pkt[20:]
		binary.BigEndian.PutUint16(udp[0:2], srcPort)
		binary.BigEndian.PutUint16(udp[2:4], dstPort)
		binary.BigEndian.PutUint16(udp[4:6], uint16(8+len(payload)))
		copy(udp[8:], payload)

		ComputeIPv4Checksums(pkt, 20, ipProtoUDP)
		return pkt
	}

	s16 := srcIP.To16()
	d16 := dstIP.To16()
	if s16 == nil {
		s16 = net.IPv6zero
	}
	if d16 == nil {
		d16 = net.IPv6zero
	}
	udpLen := 8 + len(payload)
	pkt := make([]byte, 40+udpLen)
	pkt[0] = 0x60
	binary.BigEndian.PutUint16(pkt[4:6], uint16(udpLen))
	pkt[6] = ipProtoUDP
	pkt[7] = 64
	copy(pkt[8:24], s16)
	copy(pkt[24:40], d16)

	udp := pkt[40:]
	binary.BigEndian.PutUint16(udp[0:2], srcPort)
	binary.BigEndian.PutUint16(udp[2:4], dstPort)
	binary.BigEndian.PutUint16(udp[4:6], uint16(udpLen))
	copy(udp[8:], payload)

	ComputeIPv6Checksums(pkt, 40, ipProtoUDP)
	return pkt
}

// ComputeIPv4Checksums 计算 IPv4 首部及 TCP/UDP 软件校验和。
func ComputeIPv4Checksums(pkt []byte, ihl int, proto uint8) {
	pkt[10] = 0
	pkt[11] = 0
	ipSum := onesComplementSum(pkt[:ihl])
	binary.BigEndian.PutUint16(pkt[10:12], ^ipSum)

	l4 := pkt[ihl:]
	pseudo := pseudoHeaderSumV4(pkt[12:16], pkt[16:20], proto, uint16(len(l4)))
	writeL4Checksum(l4, proto, pseudo)
}

// ComputeIPv6Checksums 计算 IPv6 TCP/UDP 软件校验和。
func ComputeIPv6Checksums(pkt []byte, l4Offset int, proto uint8) {
	l4 := pkt[l4Offset:]
	pseudo := pseudoHeaderSumV6(pkt[8:24], pkt[24:40], proto, uint32(len(l4)))
	writeL4Checksum(l4, proto, pseudo)
}

func writeL4Checksum(l4 []byte, proto uint8, pseudo uint32) {
	switch proto {
	case ipProtoTCP:
		if len(l4) < 20 {
			return
		}
		l4[16] = 0
		l4[17] = 0
		sum := addBytesToSum(pseudo, l4)
		binary.BigEndian.PutUint16(l4[16:18], ^foldSum(sum))
	case ipProtoUDP:
		if len(l4) < 8 {
			return
		}
		l4[6] = 0
		l4[7] = 0
		sum := addBytesToSum(pseudo, l4)
		cs := ^foldSum(sum)
		if cs == 0 {
			cs = 0xffff
		}
		binary.BigEndian.PutUint16(l4[6:8], cs)
	}
}

func pseudoHeaderSumV4(srcIP, dstIP []byte, proto uint8, l4Len uint16) uint32 {
	var sum uint32
	for i := 0; i < 4; i += 2 {
		sum += uint32(binary.BigEndian.Uint16(srcIP[i : i+2]))
		sum += uint32(binary.BigEndian.Uint16(dstIP[i : i+2]))
	}
	sum += uint32(proto)
	sum += uint32(l4Len)
	return sum
}

func pseudoHeaderSumV6(srcIP, dstIP []byte, proto uint8, l4Len uint32) uint32 {
	var sum uint32
	for i := 0; i < 16; i += 2 {
		sum += uint32(binary.BigEndian.Uint16(srcIP[i : i+2]))
		sum += uint32(binary.BigEndian.Uint16(dstIP[i : i+2]))
	}
	sum += l4Len >> 16
	sum += l4Len & 0xffff
	sum += uint32(proto)
	return sum
}

func addBytesToSum(sum uint32, b []byte) uint32 {
	for i := 0; i+1 < len(b); i += 2 {
		sum += uint32(binary.BigEndian.Uint16(b[i : i+2]))
	}
	if len(b)%2 == 1 {
		sum += uint32(b[len(b)-1]) << 8
	}
	return sum
}

func foldSum(sum uint32) uint16 {
	for sum>>16 != 0 {
		sum = (sum & 0xffff) + (sum >> 16)
	}
	return uint16(sum)
}

func onesComplementSum(b []byte) uint16 {
	return foldSum(addBytesToSum(0, b))
}
