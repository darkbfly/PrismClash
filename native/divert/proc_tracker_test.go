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
