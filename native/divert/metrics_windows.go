//go:build windows

package main

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

type processMetric struct {
	MemoryBytes uint64  `json:"memoryBytes"`
	CPUSec      float64 `json:"cpuSec"`
}

// PROCESS_MEMORY_COUNTERS_EX 对应 Windows SDK psapi.h。
type processMemoryCountersEx struct {
	CB                         uint32
	PageFaultCount             uint32
	PeakWorkingSetSize         uintptr
	WorkingSetSize             uintptr
	QuotaPeakPagedPoolUsage    uintptr
	QuotaPagedPoolUsage        uintptr
	QuotaPeakNonPagedPoolUsage uintptr
	QuotaNonPagedPoolUsage     uintptr
	PagefileUsage              uintptr
	PeakPagefileUsage          uintptr
	PrivateUsage               uintptr
}

var (
	modKernel32                 = windows.NewLazySystemDLL("kernel32.dll")
	procK32GetProcessMemoryInfo = modKernel32.NewProc("K32GetProcessMemoryInfo")
)

func collectProcessMetrics(pids []uint32) map[uint32]processMetric {
	result := make(map[uint32]processMetric, len(pids))
	seen := make(map[uint32]struct{}, len(pids))

	for _, pid := range pids {
		if pid == 0 {
			continue
		}
		if _, dup := seen[pid]; dup {
			continue
		}
		seen[pid] = struct{}{}

		h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
		if err != nil {
			continue
		}

		var memBytes uint64
		var pmc processMemoryCountersEx
		pmc.CB = uint32(unsafe.Sizeof(pmc))
		if r1, _, _ := procK32GetProcessMemoryInfo.Call(
			uintptr(h),
			uintptr(unsafe.Pointer(&pmc)),
			uintptr(pmc.CB),
		); r1 != 0 {
			if pmc.PrivateUsage > 0 {
				memBytes = uint64(pmc.PrivateUsage)
			} else {
				memBytes = uint64(pmc.WorkingSetSize)
			}
		}

		var creation, exit, kernel, user windows.Filetime
		var cpuSec float64
		if err := windows.GetProcessTimes(h, &creation, &exit, &kernel, &user); err == nil {
			kTicks := (uint64(kernel.HighDateTime) << 32) | uint64(kernel.LowDateTime)
			uTicks := (uint64(user.HighDateTime) << 32) | uint64(user.LowDateTime)
			cpuSec = float64(kTicks+uTicks) / 1e7
		}

		_ = windows.CloseHandle(h)
		result[pid] = processMetric{
			MemoryBytes: memBytes,
			CPUSec:      cpuSec,
		}
	}

	return result
}
