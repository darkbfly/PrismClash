//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	winDivertLayerNetwork      = 0
	winDivertParamQueueLength  = 0
	winDivertParamQueueTime    = 1
	winDivertParamQueueSize    = 2
	defaultDivertQueueLength   = 16384
	defaultDivertQueueTimeMs   = 4000
	defaultDivertQueueSizeByte = 33554432 // 32 MiB
)

// Address 对应 WinDivert 2.2 的 WINDIVERT_ADDRESS 结构（64位下共 80 字节）。
type Address struct {
	Timestamp int64
	Flags     uint32
	Reserved2 uint32
	Data      [64]byte
}

func (a *Address) SetOutbound(v bool) {
	if v {
		a.Flags |= 1 << 17
	} else {
		a.Flags &^= 1 << 17
	}
}

func (a *Address) IPv6() bool {
	return (a.Flags & (1 << 20)) != 0
}

func (a *Address) SetIPv6(v bool) {
	if v {
		a.Flags |= 1 << 20
	} else {
		a.Flags &^= 1 << 20
	}
}

func (a *Address) SetChecksumFlags(ip, tcp, udp bool) {
	a.Flags &^= (1 << 21) | (1 << 22) | (1 << 23)
	if ip {
		a.Flags |= 1 << 21
	}
	if tcp {
		a.Flags |= 1 << 22
	}
	if udp {
		a.Flags |= 1 << 23
	}
}

type WinDivertDLL struct {
	dll          *windows.LazyDLL
	procOpen     *windows.LazyProc
	procRecv     *windows.LazyProc
	procSend     *windows.LazyProc
	procClose    *windows.LazyProc
	procSetParam *windows.LazyProc
}

var (
	wdMu   sync.Mutex
	wdInst *WinDivertDLL
)

func LoadWinDivert() (*WinDivertDLL, error) {
	wdMu.Lock()
	defer wdMu.Unlock()
	if wdInst != nil {
		return wdInst, nil
	}
	dllPath, err := locateWinDivertDLL()
	if err != nil {
		return nil, err
	}
	dll := windows.NewLazyDLL(dllPath)
	if err := dll.Load(); err != nil {
		return nil, fmt.Errorf("load %s: %w", dllPath, err)
	}
	wdInst = &WinDivertDLL{
		dll:          dll,
		procOpen:     dll.NewProc("WinDivertOpen"),
		procRecv:     dll.NewProc("WinDivertRecv"),
		procSend:     dll.NewProc("WinDivertSend"),
		procClose:    dll.NewProc("WinDivertClose"),
		procSetParam: dll.NewProc("WinDivertSetParam"),
	}
	return wdInst, nil
}

func locateWinDivertDLL() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", fmt.Errorf("locate executable: %w", err)
	}
	dir := filepath.Dir(exe)
	candidates := []string{
		filepath.Join(dir, "WinDivert.dll"),
		filepath.Join(dir, "assets", "WinDivert.dll"),
	}
	for _, p := range candidates {
		if _, err := os.Stat(p); err == nil {
			return p, nil
		}
	}
	return "", fmt.Errorf("WinDivert.dll not found")
}

func (w *WinDivertDLL) Open(filter string, layer uint32, priority int16, flags uint64) (windows.Handle, error) {
	fPtr, err := syscall.BytePtrFromString(filter)
	if err != nil {
		return 0, err
	}
	r1, _, callErr := w.procOpen.Call(
		uintptr(unsafe.Pointer(fPtr)),
		uintptr(layer),
		uintptr(uint16(priority)),
		uintptr(flags),
	)
	h := windows.Handle(r1)
	if h == windows.InvalidHandle || h == 0 {
		return 0, fmt.Errorf("WinDivertOpen failed: %w", callErr)
	}
	return h, nil
}

func (w *WinDivertDLL) Recv(h windows.Handle, buf []byte, addr *Address) (int, error) {
	var recvLen uint32
	r1, _, callErr := w.procRecv.Call(
		uintptr(h),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)),
		uintptr(unsafe.Pointer(&recvLen)),
		uintptr(unsafe.Pointer(addr)),
	)
	if r1 == 0 {
		return 0, callErr
	}
	return int(recvLen), nil
}

func (w *WinDivertDLL) Send(h windows.Handle, pkt []byte, addr *Address) (int, error) {
	var sendLen uint32
	r1, _, callErr := w.procSend.Call(
		uintptr(h),
		uintptr(unsafe.Pointer(&pkt[0])),
		uintptr(len(pkt)),
		uintptr(unsafe.Pointer(&sendLen)),
		uintptr(unsafe.Pointer(addr)),
	)
	if r1 == 0 {
		return 0, callErr
	}
	return int(sendLen), nil
}

func (w *WinDivertDLL) SetParam(h windows.Handle, param uint32, value uint64) error {
	r1, _, callErr := w.procSetParam.Call(
		uintptr(h),
		uintptr(param),
		uintptr(value),
	)
	if r1 == 0 {
		return callErr
	}
	return nil
}

func (w *WinDivertDLL) Close(h windows.Handle) error {
	r1, _, callErr := w.procClose.Call(uintptr(h))
	if r1 == 0 {
		return callErr
	}
	return nil
}
