//go:build windows

package main

import (
	"encoding/binary"
	"net"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	afInet              = 2
	afInet6             = 23
	tcpTableOwnerPIDAll = 5
	udpTableOwnerPID    = 1
	maxAncestorDepth    = 16
	procRefreshTTL      = 2 * time.Second
)

var (
	modIphlpapi             = windows.NewLazySystemDLL("iphlpapi.dll")
	procGetExtendedTcpTable = modIphlpapi.NewProc("GetExtendedTcpTable")
	procGetExtendedUdpTable = modIphlpapi.NewProc("GetExtendedUdpTable")
)

type mibTCPRowOwnerPID struct {
	State      uint32
	LocalAddr  uint32
	LocalPort  uint32
	RemoteAddr uint32
	RemotePort uint32
	OwningPID  uint32
}

type mibTCP6RowOwnerPID struct {
	LocalAddr     [16]byte
	LocalScopeID  uint32
	LocalPort     uint32
	RemoteAddr    [16]byte
	RemoteScopeID uint32
	RemotePort    uint32
	State         uint32
	OwningPID     uint32
}

type mibUDPRowOwnerPID struct {
	LocalAddr uint32
	LocalPort uint32
	OwningPID uint32
}

type mibUDP6RowOwnerPID struct {
	LocalAddr    [16]byte
	LocalScopeID uint32
	LocalPort    uint32
	OwningPID    uint32
}

type ProcInfo struct {
	PID  uint32
	PPID uint32
	Name string
	Path string
}

type ProcTracker struct {
	mu          sync.RWMutex
	procs       map[uint32]ProcInfo
	lastRefresh time.Time
}

func NewProcTracker() *ProcTracker {
	return &ProcTracker{
		procs: make(map[uint32]ProcInfo),
	}
}

func MatchRule(info ProcInfo, rule ProcessRule) bool {
	if !rule.Enabled || strings.TrimSpace(rule.Pattern) == "" {
		return false
	}
	for _, rawTok := range splitRuleTokens(rule.Pattern) {
		tok := strings.Trim(strings.TrimSpace(rawTok), `"'`)
		if tok == "" {
			continue
		}
		if matchSingleAppToken(info, tok, rule.MatchType) {
			return true
		}
	}
	return false
}

func matchSingleAppToken(info ProcInfo, token, matchType string) bool {
	hasPathSep := strings.ContainsAny(token, `\/`)
	mode := strings.ToLower(strings.TrimSpace(matchType))

	if mode == "path" || (mode != "name" && hasPathSep) {
		if info.Path == "" {
			return false
		}
		cleanInfo := strings.ToLower(filepath.Clean(info.Path))
		rawPat := strings.TrimSpace(token)
		isDirPrefix := strings.HasSuffix(rawPat, `\`) || strings.HasSuffix(rawPat, `/`)
		cleanPat := strings.ToLower(filepath.Clean(rawPat))
		if isDirPrefix {
			return matchGlobPath(cleanPat+`\**`, cleanInfo)
		}
		if strings.ContainsAny(cleanPat, "*?") {
			if strings.Contains(cleanPat, "**") {
				return matchGlobPath(cleanPat, cleanInfo)
			}
			ok, _ := filepath.Match(cleanPat, cleanInfo)
			return ok
		}
		return cleanInfo == cleanPat
	}

	if info.Name == "" {
		return false
	}
	nameLower := strings.ToLower(info.Name)
	patLower := strings.ToLower(token)
	if strings.ContainsAny(patLower, "*?") {
		ok, _ := filepath.Match(patLower, nameLower)
		return ok
	}
	return nameLower == patLower
}

func matchGlobPath(pattern, target string) bool {
	pat := strings.ReplaceAll(strings.ToLower(pattern), `\`, `/`)
	tgt := strings.ReplaceAll(strings.ToLower(target), `\`, `/`)
	if strings.HasSuffix(pat, "/") {
		pat += "**"
	}

	var re strings.Builder
	re.WriteByte('^')
	for i := 0; i < len(pat); i++ {
		if pat[i] == '*' {
			if i+1 < len(pat) && pat[i+1] == '*' {
				if i+2 < len(pat) && pat[i+2] == '/' {
					re.WriteString("(?:.*/)?")
					i += 2
				} else {
					re.WriteString(".*")
					i++
				}
			} else {
				re.WriteString("[^/]*")
			}
		} else if pat[i] == '?' {
			re.WriteString("[^/]")
		} else {
			re.WriteString(regexp.QuoteMeta(string(pat[i])))
		}
	}
	re.WriteByte('$')

	matched, err := regexp.MatchString(re.String(), tgt)
	return err == nil && matched
}

func splitRuleTokens(input string) []string {
	var tokens []string
	var cur strings.Builder
	inQuote := false
	for _, r := range input {
		switch r {
		case '"':
			inQuote = !inQuote
		case ';', '\n', '\r':
			if inQuote {
				cur.WriteRune(r)
			} else {
				if s := strings.TrimSpace(cur.String()); s != "" {
					tokens = append(tokens, s)
				}
				cur.Reset()
			}
		default:
			cur.WriteRune(r)
		}
	}
	if s := strings.TrimSpace(cur.String()); s != "" {
		tokens = append(tokens, s)
	}
	return tokens
}

func MatchTargetEndpoint(rule ProcessRule, dstIP net.IP, dstPort uint16) bool {
	if !matchTargetHosts(rule.TargetHosts, dstIP) {
		return false
	}
	return matchTargetPorts(rule.TargetPorts, dstPort)
}

func matchTargetPorts(expr string, port uint16) bool {
	s := strings.TrimSpace(expr)
	if s == "" || strings.EqualFold(s, "Any") || s == "*" {
		return true
	}
	for _, tok := range splitRuleTokens(s) {
		if strings.Contains(tok, "-") {
			parts := strings.SplitN(tok, "-", 2)
			lo, err1 := strconv.Atoi(strings.TrimSpace(parts[0]))
			hi, err2 := strconv.Atoi(strings.TrimSpace(parts[1]))
			if err1 == nil && err2 == nil && int(port) >= lo && int(port) <= hi {
				return true
			}
			continue
		}
		if p, err := strconv.Atoi(tok); err == nil && int(port) == p {
			return true
		}
	}
	return false
}

func matchTargetHosts(expr string, dstIP net.IP) bool {
	s := strings.TrimSpace(expr)
	if s == "" || strings.EqualFold(s, "Any") || s == "*" {
		return true
	}
	ipStr := dstIP.String()
	ip4 := dstIP.To4()

	for _, tok := range splitRuleTokens(s) {
		if strings.Contains(tok, "/") {
			if _, cidrNet, err := net.ParseCIDR(tok); err == nil && cidrNet.Contains(dstIP) {
				return true
			}
			continue
		}
		if strings.Contains(tok, "-") && ip4 != nil {
			parts := strings.SplitN(tok, "-", 2)
			a := net.ParseIP(strings.TrimSpace(parts[0])).To4()
			b := net.ParseIP(strings.TrimSpace(parts[1])).To4()
			if a != nil && b != nil {
				v := binary.BigEndian.Uint32(ip4)
				va := binary.BigEndian.Uint32(a)
				vb := binary.BigEndian.Uint32(b)
				if v >= va && v <= vb {
					return true
				}
			}
			continue
		}
		if strings.ContainsAny(tok, "*?") {
			if ok, _ := filepath.Match(tok, ipStr); ok {
				return true
			}
			continue
		}
		if target := net.ParseIP(tok); target != nil && target.Equal(dstIP) {
			return true
		}
	}
	return false
}

func matchProtocol(ruleProto, pktProto string) bool {
	if ruleProto == "" || strings.EqualFold(ruleProto, "all") {
		return true
	}
	return strings.EqualFold(ruleProto, pktProto)
}

func (t *ProcTracker) MatchProcessRules(pid uint32, rules []ProcessRule, protoName string, dstIP net.IP, dstPort uint16) (ProcessRule, bool) {
	if pid == 0 {
		return ProcessRule{}, false
	}
	t.ensureFreshForPID(pid)

	t.mu.RLock()
	defer t.mu.RUnlock()
	return matchRulesWithMap(pid, rules, t.procs, protoName, dstIP, dstPort)
}

// MatchAllPIDs 按规则返回当前系统中所有匹配（含启用了 IncludeChildren 的子进程）的运行中 PID 列表。
func (t *ProcTracker) MatchAllPIDs(rules []ProcessRule) map[string][]uint32 {
	if len(rules) == 0 {
		return nil
	}
	t.mu.RLock()
	stale := len(t.procs) == 0 || time.Since(t.lastRefresh) >= procRefreshTTL
	t.mu.RUnlock()
	if stale {
		_ = t.Refresh()
	}

	t.mu.RLock()
	defer t.mu.RUnlock()

	out := make(map[string][]uint32)
	for pid, info := range t.procs {
		if pid == 0 {
			continue
		}
		matchedForPID := make(map[string]struct{})
		for _, rule := range rules {
			if rule.ID == "" || !rule.Enabled {
				continue
			}
			if MatchRule(info, rule) {
				matchedForPID[rule.ID] = struct{}{}
			}
		}

		cur := info
		visited := map[uint32]struct{}{pid: {}}
		for depth := 0; depth < maxAncestorDepth; depth++ {
			if cur.PPID == 0 {
				break
			}
			if _, seen := visited[cur.PPID]; seen {
				break
			}
			visited[cur.PPID] = struct{}{}
			parent, exists := t.procs[cur.PPID]
			if !exists {
				break
			}
			for _, rule := range rules {
				if rule.ID == "" || !rule.Enabled || !rule.IncludeChildren {
					continue
				}
				if _, already := matchedForPID[rule.ID]; already {
					continue
				}
				if MatchRule(parent, rule) {
					matchedForPID[rule.ID] = struct{}{}
				}
			}
			cur = parent
		}

		for ruleID := range matchedForPID {
			out[ruleID] = append(out[ruleID], pid)
		}
	}
	return out
}

func matchRulesWithMap(pid uint32, rules []ProcessRule, procs map[uint32]ProcInfo, protoName string, dstIP net.IP, dstPort uint16) (ProcessRule, bool) {
	info, ok := procs[pid]
	if !ok {
		return ProcessRule{}, false
	}

	for _, rule := range rules {
		if matchProtocol(rule.Protocol, protoName) && MatchRule(info, rule) && MatchTargetEndpoint(rule, dstIP, dstPort) {
			return rule, true
		}
	}

	cur := info
	visited := map[uint32]struct{}{pid: {}}
	for depth := 0; depth < maxAncestorDepth; depth++ {
		if cur.PPID == 0 {
			break
		}
		if _, seen := visited[cur.PPID]; seen {
			break
		}
		visited[cur.PPID] = struct{}{}

		parent, exists := procs[cur.PPID]
		if !exists {
			break
		}
		for _, rule := range rules {
			if rule.IncludeChildren && matchProtocol(rule.Protocol, protoName) && MatchRule(parent, rule) && MatchTargetEndpoint(rule, dstIP, dstPort) {
				return rule, true
			}
		}
		cur = parent
	}

	return ProcessRule{}, false
}

func (t *ProcTracker) ensureFreshForPID(pid uint32) {
	t.mu.RLock()
	_, exists := t.procs[pid]
	fresh := exists && time.Since(t.lastRefresh) < procRefreshTTL
	t.mu.RUnlock()
	if fresh {
		return
	}
	_ = t.Refresh()
}

func (t *ProcTracker) Refresh() error {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(snap)

	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))

	nextProcs := make(map[uint32]ProcInfo, 256)
	if err := windows.Process32First(snap, &entry); err != nil {
		return err
	}
	for {
		pid := entry.ProcessID
		name := windows.UTF16ToString(entry.ExeFile[:])
		path := queryProcessPath(pid)
		nextProcs[pid] = ProcInfo{
			PID:  pid,
			PPID: entry.ParentProcessID,
			Name: name,
			Path: path,
		}
		if err := windows.Process32Next(snap, &entry); err != nil {
			break
		}
	}

	t.mu.Lock()
	t.procs = nextProcs
	t.lastRefresh = time.Now()
	t.mu.Unlock()
	return nil
}

func queryProcessPath(pid uint32) string {
	if pid == 0 || pid == 4 {
		return ""
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(h)

	buf := make([]uint16, windows.MAX_PATH*2)
	size := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(h, 0, &buf[0], &size); err != nil {
		return ""
	}
	return windows.UTF16ToString(buf[:size])
}

// ResolvePIDByPort 根据传输层协议、IP 族及本地源端口查询所属 PID。
func (t *ProcTracker) ResolvePIDByPort(protocol string, isIPv6 bool, srcPort uint16) (uint32, bool) {
	return t.ResolvePIDByEndpoint(protocol, isIPv6, nil, nil, srcPort, 0)
}

// ResolvePIDByEndpoint 根据五元组（优先精确匹配，其次源端口回退）查询所属 PID。
func (t *ProcTracker) ResolvePIDByEndpoint(protocol string, isIPv6 bool, srcIP, dstIP net.IP, srcPort, dstPort uint16) (uint32, bool) {
	af := uint32(afInet)
	if isIPv6 {
		af = afInet6
	}
	switch strings.ToLower(protocol) {
	case "tcp":
		return resolveTCPPID(af, srcIP, dstIP, srcPort, dstPort)
	case "udp":
		return resolveUDPPID(af, srcIP, srcPort)
	default:
		return 0, false
	}
}

func resolveTCPPID(af uint32, srcIP, dstIP net.IP, srcPort, dstPort uint16) (uint32, bool) {
	var size uint32
	r1, _, _ := procGetExtendedTcpTable.Call(0, uintptr(unsafe.Pointer(&size)), 0, uintptr(af), tcpTableOwnerPIDAll, 0)
	if r1 != uintptr(syscall.ERROR_INSUFFICIENT_BUFFER) && size == 0 {
		return 0, false
	}

	buf := make([]byte, size)
	r1, _, _ = procGetExtendedTcpTable.Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)), 0, uintptr(af), tcpTableOwnerPIDAll, 0)
	if r1 != 0 || len(buf) < 4 {
		return 0, false
	}

	count := binary.LittleEndian.Uint32(buf[:4])
	offset := uintptr(4)
	var fallbackPortPID uint32
	var fallbackRemotePID uint32

	if af == afInet6 {
		src16 := srcIP.To16()
		dst16 := dstIP.To16()
		rowSize := unsafe.Sizeof(mibTCP6RowOwnerPID{})
		for i := uint32(0); i < count; i++ {
			if offset+rowSize > uintptr(len(buf)) {
				break
			}
			row := (*mibTCP6RowOwnerPID)(unsafe.Pointer(&buf[offset]))
			if ntohsUint32(row.LocalPort) == srcPort {
				if dstPort != 0 && ntohsUint32(row.RemotePort) == dstPort && dst16 != nil && net.IP(row.RemoteAddr[:]).Equal(dst16) {
					if src16 != nil && net.IP(row.LocalAddr[:]).Equal(src16) {
						return row.OwningPID, true
					}
					if fallbackRemotePID == 0 {
						fallbackRemotePID = row.OwningPID
					}
				}
				if fallbackPortPID == 0 {
					fallbackPortPID = row.OwningPID
				}
			}
			offset += rowSize
		}
		if fallbackRemotePID != 0 {
			return fallbackRemotePID, true
		}
		if fallbackPortPID != 0 {
			return fallbackPortPID, true
		}
		return 0, false
	}

	src4 := srcIP.To4()
	dst4 := dstIP.To4()
	rowSize := unsafe.Sizeof(mibTCPRowOwnerPID{})
	for i := uint32(0); i < count; i++ {
		if offset+rowSize > uintptr(len(buf)) {
			break
		}
		row := (*mibTCPRowOwnerPID)(unsafe.Pointer(&buf[offset]))
		if ntohsUint32(row.LocalPort) == srcPort {
			rowLocal := uint32ToIPv4(row.LocalAddr)
			rowRemote := uint32ToIPv4(row.RemoteAddr)
			if dstPort != 0 && ntohsUint32(row.RemotePort) == dstPort && dst4 != nil && rowRemote.Equal(dst4) {
				if src4 != nil && rowLocal.Equal(src4) {
					return row.OwningPID, true
				}
				if fallbackRemotePID == 0 {
					fallbackRemotePID = row.OwningPID
				}
			}
			if fallbackPortPID == 0 {
				fallbackPortPID = row.OwningPID
			}
		}
		offset += rowSize
	}
	if fallbackRemotePID != 0 {
		return fallbackRemotePID, true
	}
	if fallbackPortPID != 0 {
		return fallbackPortPID, true
	}
	return 0, false
}

func resolveUDPPID(af uint32, srcIP net.IP, srcPort uint16) (uint32, bool) {
	var size uint32
	r1, _, _ := procGetExtendedUdpTable.Call(0, uintptr(unsafe.Pointer(&size)), 0, uintptr(af), udpTableOwnerPID, 0)
	if r1 != uintptr(syscall.ERROR_INSUFFICIENT_BUFFER) && size == 0 {
		return 0, false
	}

	buf := make([]byte, size)
	r1, _, _ = procGetExtendedUdpTable.Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)), 0, uintptr(af), udpTableOwnerPID, 0)
	if r1 != 0 || len(buf) < 4 {
		return 0, false
	}

	count := binary.LittleEndian.Uint32(buf[:4])
	offset := uintptr(4)
	var fallbackPID uint32

	if af == afInet6 {
		src16 := srcIP.To16()
		rowSize := unsafe.Sizeof(mibUDP6RowOwnerPID{})
		for i := uint32(0); i < count; i++ {
			if offset+rowSize > uintptr(len(buf)) {
				break
			}
			row := (*mibUDP6RowOwnerPID)(unsafe.Pointer(&buf[offset]))
			if ntohsUint32(row.LocalPort) == srcPort {
				if src16 != nil && net.IP(row.LocalAddr[:]).Equal(src16) {
					return row.OwningPID, true
				}
				if fallbackPID == 0 {
					fallbackPID = row.OwningPID
				}
			}
			offset += rowSize
		}
		if fallbackPID != 0 {
			return fallbackPID, true
		}
		return 0, false
	}

	src4 := srcIP.To4()
	rowSize := unsafe.Sizeof(mibUDPRowOwnerPID{})
	for i := uint32(0); i < count; i++ {
		if offset+rowSize > uintptr(len(buf)) {
			break
		}
		row := (*mibUDPRowOwnerPID)(unsafe.Pointer(&buf[offset]))
		if ntohsUint32(row.LocalPort) == srcPort {
			if src4 != nil && uint32ToIPv4(row.LocalAddr).Equal(src4) {
				return row.OwningPID, true
			}
			if fallbackPID == 0 {
				fallbackPID = row.OwningPID
			}
		}
		offset += rowSize
	}
	if fallbackPID != 0 {
		return fallbackPID, true
	}
	return 0, false
}

func uint32ToIPv4(v uint32) net.IP {
	return net.IPv4(byte(v), byte(v>>8), byte(v>>16), byte(v>>24))
}

func ntohsUint32(port uint32) uint16 {
	p := uint16(port)
	return (p>>8)&0xff | (p<<8)&0xff00
}
