//go:build windows

package main

import (
	"net"
	"testing"
	"time"
)

func TestMatchRulesWithChildAndIPv6(t *testing.T) {
	procs := map[uint32]ProcInfo{
		100: {PID: 100, PPID: 1, Name: "chrome.exe", Path: `C:\Program Files\Google\Chrome\Application\chrome.exe`},
		200: {PID: 200, PPID: 100, Name: "child_helper.exe", Path: `C:\Program Files\Google\Chrome\Application\child_helper.exe`},
	}

	rules := []ProcessRule{
		{
			ID:              "r1",
			Enabled:         true,
			MatchType:       "name",
			Pattern:         "chrome.exe",
			IncludeChildren: true,
			Protocol:        "tcp",
			Action:          "proxy",
			TargetPort:      20001,
			TargetHosts:     "2606:4700:4700::/48",
			TargetPorts:     "443",
		},
		{
			ID:              "r2",
			Enabled:         true,
			MatchType:       "name",
			Pattern:         "chrome.exe",
			IncludeChildren: true,
			Protocol:        "udp",
			Action:          "proxy",
			TargetPort:      20002,
		},
	}

	r, ok := matchRulesWithMap(200, rules, procs, "tcp", net.ParseIP("2606:4700:4700::1111"), 443)
	if !ok || r.ID != "r1" {
		t.Fatalf("expected child process to match r1, got ok=%v rule=%+v", ok, r)
	}

	r2, ok := matchRulesWithMap(200, rules, procs, "udp", net.ParseIP("1.1.1.1"), 53)
	if !ok || r2.ID != "r2" {
		t.Fatalf("expected child process udp to fall through to r2, got ok=%v rule=%+v", ok, r2)
	}
}

func TestMatchDirectoryWildcardPaths(t *testing.T) {
	codexDeep := ProcInfo{
		PID:  1,
		Name: "Codex.exe",
		Path: `C:\Program Files\WindowsApps\OpenAI.Codex_26.1215.5372.0_x64__2p2nqsd0c76g0\app\resources\Codex.exe`,
	}
	codexFlat := ProcInfo{
		PID:  2,
		Name: "Codex.exe",
		Path: `C:\Program Files\WindowsApps\OpenAI.Codex_26.1216.0.0_x64__2p2nqsd0c76g0\Codex.exe`,
	}
	otherApp := ProcInfo{
		PID:  3,
		Name: "Codex.exe",
		Path: `C:\Program Files\WindowsApps\OpenAI.Other_1.0.0_x64__abc\app\Codex.exe`,
	}

	cases := []struct {
		name string
		info ProcInfo
		pat  string
		want bool
	}{
		{
			name: "double star matches deep path",
			info: codexDeep,
			pat:  `C:\Program Files\WindowsApps\OpenAI.Codex_*\**\Codex.exe`,
			want: true,
		},
		{
			name: "double star matches zero intermediate dir",
			info: codexFlat,
			pat:  `C:\Program Files\WindowsApps\OpenAI.Codex_*\**\Codex.exe`,
			want: true,
		},
		{
			name: "double star suffix matches any exe under dir",
			info: codexDeep,
			pat:  `C:\Program Files\WindowsApps\OpenAI.Codex_*\**`,
			want: true,
		},
		{
			name: "trailing backslash acts as recursive directory wildcard",
			info: codexDeep,
			pat:  `C:\Program Files\WindowsApps\OpenAI.Codex_*\`,
			want: true,
		},
		{
			name: "does not match sibling package",
			info: otherApp,
			pat:  `C:\Program Files\WindowsApps\OpenAI.Codex_*\**\Codex.exe`,
			want: false,
		},
		{
			name: "single star does not cross directory separator",
			info: codexDeep,
			pat:  `C:\Program Files\WindowsApps\OpenAI.Codex_*\Codex.exe`,
			want: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := matchSingleAppToken(tc.info, tc.pat, "path")
			if got != tc.want {
				t.Fatalf("pat=%q path=%q: want %v, got %v", tc.pat, tc.info.Path, tc.want, got)
			}
		})
	}
}

func TestMatchRulesWithTombstoneHistory(t *testing.T) {
	now := time.Now()
	rules := []ProcessRule{
		{
			ID:              "cursor",
			Enabled:         true,
			MatchType:       "path",
			Pattern:         `D:\Program Files\cursor\**`,
			IncludeChildren: true,
			Protocol:        "all",
			Action:          "proxy",
			TargetPort:      7897,
		},
	}

	// 子进程是外部路径的 node.exe，中间父进程（如临时启动器）和 Cursor 主进程均已退出进入墓碑缓存
	procs := map[uint32]ProcInfo{
		300: {PID: 300, PPID: 200, Name: "node.exe", Path: `D:\nvm\v24.15.0\node.exe`, CreateTime: 3000},
	}
	tombstones := map[uint32]procTombstone{
		200: {
			info:     ProcInfo{PID: 200, PPID: 100, Name: "cmd.exe", Path: `C:\Windows\system32\cmd.exe`, CreateTime: 2000},
			exitedAt: now.Add(-1 * time.Minute),
		},
		100: {
			info:     ProcInfo{PID: 100, PPID: 1, Name: "Cursor.exe", Path: `D:\Program Files\cursor\Cursor.exe`, CreateTime: 1000},
			exitedAt: now.Add(-2 * time.Minute),
		},
	}

	r, ok := matchRulesWithHistory(300, rules, procs, tombstones, now, "tcp", net.ParseIP("104.18.18.125"), 443)
	if !ok || r.ID != "cursor" {
		t.Fatalf("expected orphan node.exe to inherit cursor rule via tombstones, got ok=%v rule=%+v", ok, r)
	}

	// 墓碑过期后不再继承
	expiredTombstones := map[uint32]procTombstone{
		200: {
			info:     tombstones[200].info,
			exitedAt: now.Add(-procTombstoneTTL - time.Second),
		},
		100: tombstones[100],
	}
	if _, ok := matchRulesWithHistory(300, rules, procs, expiredTombstones, now, "tcp", net.ParseIP("104.18.18.125"), 443); ok {
		t.Fatalf("expected expired tombstone to stop inheritance")
	}

	// 父进程 PID 被更晚创建的新进程复用（CreateTime > child.CreateTime），不能错误继承
	reusedProcs := map[uint32]ProcInfo{
		300: {PID: 300, PPID: 100, Name: "node.exe", Path: `D:\nvm\v24.15.0\node.exe`, CreateTime: 1500},
		100: {PID: 100, PPID: 1, Name: "Cursor.exe", Path: `D:\Program Files\cursor\Cursor.exe`, CreateTime: 5000},
	}
	if _, ok := matchRulesWithHistory(300, rules, reusedProcs, nil, now, "tcp", net.ParseIP("104.18.18.125"), 443); ok {
		t.Fatalf("expected reused parent PID with newer CreateTime not to match child")
	}
}

func TestTCPPIDCache(t *testing.T) {
	c := newTCPPIDCache()
	now := time.Now()
	key := makeTCPFlowKey(false, 51234, net.ParseIP("104.18.18.125"), 443)

	c.put(key, 47460, now)
	pid, ok := c.get(key, now.Add(5*time.Second))
	if !ok || pid != 47460 {
		t.Fatalf("expected cached pid 47460, got ok=%v pid=%d", ok, pid)
	}

	if _, ok := c.get(key, now.Add(5*time.Second+tcpPIDCacheTTL+time.Second)); ok {
		t.Fatalf("expected expired tcp pid cache entry to miss")
	}
}
