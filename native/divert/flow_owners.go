package main

import (
	"fmt"
	"sync"
	"time"
)

const flowOwnerCloseGrace = 90 * time.Second

// FlowOwnerInfo 记录发往 Mihomo 的回环代理连接对应的真实来源进程信息。
type FlowOwnerInfo struct {
	Process     string `json:"process"`
	ProcessPath string `json:"processPath"`
	PID         uint32 `json:"pid"`
	RuleID      string `json:"ruleId,omitempty"`
	RuleName    string `json:"ruleName,omitempty"`
}

type flowOwnerEntry struct {
	info     FlowOwnerInfo
	closedAt time.Time
}

// FlowOwnerRegistry 维护 "tcp:<localPort>" / "udp:<localPort>" -> 真实进程归属映射。
type FlowOwnerRegistry struct {
	mu      sync.RWMutex
	entries map[string]flowOwnerEntry
}

func NewFlowOwnerRegistry() *FlowOwnerRegistry {
	return &FlowOwnerRegistry{
		entries: make(map[string]flowOwnerEntry, 256),
	}
}

func flowOwnerKey(proto string, localPort uint16) string {
	return fmt.Sprintf("%s:%d", proto, localPort)
}

func (r *FlowOwnerRegistry) Register(proto string, localPort uint16, info FlowOwnerInfo) {
	if localPort == 0 || (info.Process == "" && info.ProcessPath == "") {
		return
	}
	key := flowOwnerKey(proto, localPort)
	r.mu.Lock()
	r.entries[key] = flowOwnerEntry{info: info}
	r.mu.Unlock()
}

func (r *FlowOwnerRegistry) MarkClosed(proto string, localPort uint16) {
	if localPort == 0 {
		return
	}
	key := flowOwnerKey(proto, localPort)
	now := time.Now()
	r.mu.Lock()
	if ent, ok := r.entries[key]; ok {
		ent.closedAt = now
		r.entries[key] = ent
	}
	r.mu.Unlock()
}

func (r *FlowOwnerRegistry) Snapshot() map[string]FlowOwnerInfo {
	now := time.Now()
	r.mu.RLock()
	out := make(map[string]FlowOwnerInfo, len(r.entries))
	for k, ent := range r.entries {
		if !ent.closedAt.IsZero() && now.Sub(ent.closedAt) > flowOwnerCloseGrace {
			continue
		}
		out[k] = ent.info
	}
	r.mu.RUnlock()
	return out
}

func (r *FlowOwnerRegistry) Prune() {
	now := time.Now()
	r.mu.Lock()
	for k, ent := range r.entries {
		if !ent.closedAt.IsZero() && now.Sub(ent.closedAt) > flowOwnerCloseGrace {
			delete(r.entries, k)
		}
	}
	r.mu.Unlock()
}

func (r *FlowOwnerRegistry) Reset() {
	r.mu.Lock()
	r.entries = make(map[string]flowOwnerEntry, 256)
	r.mu.Unlock()
}
