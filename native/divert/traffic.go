package main

import (
	"io"
	"sync"
	"sync/atomic"
	"time"
)

type ruleCounter struct {
	up       atomic.Uint64
	down     atomic.Uint64
	lastUp   uint64
	lastDown uint64
	speedUp  uint64
	speedDn  uint64
}

// RuleTrafficTracker 按规则 ID 实时统计上传/下载字节数与速率。
type RuleTrafficTracker struct {
	mu         sync.RWMutex
	counters   map[string]*ruleCounter
	lastSample time.Time
}

func NewRuleTrafficTracker() *RuleTrafficTracker {
	return &RuleTrafficTracker{
		counters:   make(map[string]*ruleCounter),
		lastSample: time.Now(),
	}
}

func (t *RuleTrafficTracker) getOrCreate(ruleID string) *ruleCounter {
	if ruleID == "" {
		return nil
	}
	t.mu.RLock()
	c, ok := t.counters[ruleID]
	t.mu.RUnlock()
	if ok {
		return c
	}

	t.mu.Lock()
	defer t.mu.Unlock()
	if c, ok = t.counters[ruleID]; ok {
		return c
	}
	c = &ruleCounter{}
	t.counters[ruleID] = c
	return c
}

func (t *RuleTrafficTracker) Add(ruleID string, upload, download uint64) {
	c := t.getOrCreate(ruleID)
	if c == nil {
		return
	}
	if upload > 0 {
		c.up.Add(upload)
	}
	if download > 0 {
		c.down.Add(download)
	}
}

func (t *RuleTrafficTracker) Reset() {
	t.mu.Lock()
	t.counters = make(map[string]*ruleCounter)
	t.lastSample = time.Now()
	t.mu.Unlock()
}

func (t *RuleTrafficTracker) Snapshot() map[string]RuleTrafficStat {
	t.mu.Lock()
	defer t.mu.Unlock()

	now := time.Now()
	elapsed := now.Sub(t.lastSample).Seconds()
	shouldCalcSpeed := elapsed >= 0.25
	if shouldCalcSpeed {
		t.lastSample = now
	}

	out := make(map[string]RuleTrafficStat, len(t.counters))
	for id, c := range t.counters {
		up := c.up.Load()
		down := c.down.Load()
		if shouldCalcSpeed {
			var dup, ddn uint64
			if up >= c.lastUp {
				dup = up - c.lastUp
			}
			if down >= c.lastDown {
				ddn = down - c.lastDown
			}
			c.speedUp = uint64(float64(dup) / elapsed)
			c.speedDn = uint64(float64(ddn) / elapsed)
			c.lastUp = up
			c.lastDown = down
		}
		out[id] = RuleTrafficStat{
			UploadBytes:   up,
			DownloadBytes: down,
			UploadSpeed:   c.speedUp,
			DownloadSpeed: c.speedDn,
		}
	}
	return out
}

type countingWriter struct {
	w       io.Writer
	onBytes func(n uint64)
}

func (cw *countingWriter) Write(p []byte) (int, error) {
	n, err := cw.w.Write(p)
	if n > 0 && cw.onBytes != nil {
		cw.onBytes(uint64(n))
	}
	return n, err
}
