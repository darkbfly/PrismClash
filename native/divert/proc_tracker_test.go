//go:build windows

package main

import (
	"net"
	"testing"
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
