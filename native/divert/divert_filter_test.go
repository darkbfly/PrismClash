//go:build windows

package main

import (
	"strings"
	"testing"
)

func TestBuildDivertFiltersDeterministic(t *testing.T) {
	ports := map[uint16]struct{}{
		7890:  {},
		20002: {},
		20001: {},
		1080:  {},
	}

	first, base1 := buildDivertFilters(40001, 40002, true, false, ports)
	for i := 0; i < 20; i++ {
		got, base := buildDivertFilters(40001, 40002, true, false, ports)
		if got != first || base != base1 {
			t.Fatalf("non-deterministic filter output:\nwant: %s\ngot:  %s", first, got)
		}
	}

	if !strings.Contains(first, "ip.DstAddr < 10.0.0.0") {
		t.Fatalf("expected private network bypass clause in filter: %s", first)
	}
	if strings.Contains(first, "udp.DstPort == 53") {
		t.Fatalf("did not expect DNS 53 exemption when dnsProxyEnabled=false: %s", first)
	}

	withDNS, _ := buildDivertFilters(40001, 40002, true, true, ports)
	if !strings.Contains(withDNS, "(udp and udp.DstPort == 53)") {
		t.Fatalf("expected DNS 53 exemption when dnsProxyEnabled=true: %s", withDNS)
	}

	noPrivate, _ := buildDivertFilters(40001, 40002, false, false, ports)
	if strings.Contains(noPrivate, "ip.DstAddr < 10.0.0.0") {
		t.Fatalf("did not expect private network bypass clause when disabled: %s", noPrivate)
	}
	if noPrivate == first {
		t.Fatal("expected filter to change when BypassPrivateNetwork toggles")
	}
}
