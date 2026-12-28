package main

// ProcessRule 描述单条进程分流规则。
type ProcessRule struct {
	ID              string `json:"id"`
	Enabled         bool   `json:"enabled"`
	Name            string `json:"name,omitempty"`
	MatchType       string `json:"matchType"` // "path" | "name"
	Pattern         string `json:"pattern"`
	IncludeChildren bool   `json:"includeChildren"`
	Protocol        string `json:"protocol"` // "all" | "tcp" | "udp"
	Action          string `json:"action"`   // "proxy" | "direct" | "reject"
	TargetPort      int    `json:"targetPort,omitempty"`
	TargetHosts     string `json:"targetHosts,omitempty"`
	TargetPorts     string `json:"targetPorts,omitempty"`
}

// DivertConfig 描述由 Electron 主进程推送的分流运行时配置。
type DivertConfig struct {
	Enabled              bool          `json:"enabled"`
	BypassPrivateNetwork bool          `json:"bypassPrivateNetwork"`
	DNSProxyEnabled      bool          `json:"dnsProxyEnabled,omitempty"`
	DNSUpstreams         []string      `json:"dnsUpstreams,omitempty"`
	ExcludedPIDs         []uint32      `json:"excludedPids"`
	ExcludedPorts        []uint16      `json:"excludedPorts"`
	Rules                []ProcessRule `json:"rules"`
}

// RuleTrafficStat 记录单条分流规则的累计流量、实时速率（字节/秒）、活跃连接数与近期命中信息。
type RuleTrafficStat struct {
	UploadBytes       uint64   `json:"uploadBytes"`
	DownloadBytes     uint64   `json:"downloadBytes"`
	UploadSpeed       uint64   `json:"uploadSpeed"`
	DownloadSpeed     uint64   `json:"downloadSpeed"`
	ActiveTCPConns    int      `json:"activeTcpConns"`
	ActiveUDPSessions int      `json:"activeUdpSessions"`
	ActivePIDs        int      `json:"activePids"`
	MatchedPIDs       []uint32 `json:"matchedPids,omitempty"`
	RecentTargets     []string `json:"recentTargets,omitempty"`
}

// StatusReport 返回 WinDivert Sidecar 的当前运行状态。
type StatusReport struct {
	Running           bool                       `json:"running"`
	DriverLoaded      bool                       `json:"driverLoaded"`
	SidecarPID        int                        `json:"sidecarPid"`
	TCPRelayPort      uint16                     `json:"tcpRelayPort,omitempty"`
	TCPRelayPort6     uint16                     `json:"tcpRelayPort6,omitempty"`
	MatchedPackets    uint64                     `json:"matchedPackets"`
	ActiveUDPSessions int                        `json:"activeUdpSessions"`
	RuleStats         map[string]RuleTrafficStat `json:"ruleStats,omitempty"`
	Error             string                     `json:"error,omitempty"`
}
