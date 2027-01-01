//go:build windows

package main

import (
	"crypto/subtle"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
)

func main() {
	listenAddr := flag.String("listen", "127.0.0.1:0", "control server listen address")
	token := flag.String("token", "", "auth token")
	parentPID := flag.Int("parent-pid", 0, "parent process PID to watch")
	readyFile := flag.String("ready-file", "", "optional path to write READY json for UAC-elevated launch")
	elevated := flag.Bool("elevated", false, "running via UAC elevation without inherited stdin pipe")
	flag.Parse()

	mgr := NewManager()
	defer mgr.Stop()

	ln, err := net.Listen("tcp4", *listenAddr)
	if err != nil {
		log.Fatalf("listen %s failed: %v", *listenAddr, err)
	}
	defer ln.Close()

	mux := http.NewServeMux()
	authWrap := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if *token != "" {
				got := r.Header.Get("X-PrismClash-Token")
				if subtle.ConstantTimeCompare([]byte(got), []byte(*token)) != 1 {
					http.Error(w, "unauthorized", http.StatusUnauthorized)
					return
				}
			}
			next(w, r)
		}
	}

	mux.HandleFunc("GET /status", authWrap(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Query().Get("lite") == "1" {
			_ = json.NewEncoder(w).Encode(mgr.LiteStatus())
			return
		}
		_ = json.NewEncoder(w).Encode(mgr.Status())
	}))

	mux.HandleFunc("GET /flow-owners", authWrap(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(mgr.FlowOwners())
	}))

	mux.HandleFunc("GET /metrics", authWrap(func(w http.ResponseWriter, r *http.Request) {
		raw := strings.TrimSpace(r.URL.Query().Get("pids"))
		var pids []uint32
		if raw != "" {
			for _, part := range strings.Split(raw, ",") {
				p, err := strconv.ParseUint(strings.TrimSpace(part), 10, 32)
				if err == nil && p > 0 {
					pids = append(pids, uint32(p))
				}
			}
		}
		metrics := collectProcessMetrics(pids)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(metrics)
	}))

	mux.HandleFunc("POST /config", authWrap(func(w http.ResponseWriter, r *http.Request) {
		var cfg DivertConfig
		if err := json.NewDecoder(io.LimitReader(r.Body, 4*1024*1024)).Decode(&cfg); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := mgr.ApplyConfig(cfg); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(mgr.Status())
	}))

	mux.HandleFunc("POST /stop", authWrap(func(w http.ResponseWriter, r *http.Request) {
		mgr.Stop()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(mgr.Status())
	}))

	srv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	done := make(chan struct{})

	mux.HandleFunc("POST /shutdown", authWrap(func(w http.ResponseWriter, r *http.Request) {
		mgr.Stop()
		w.WriteHeader(http.StatusOK)
		select {
		case <-done:
		default:
			close(done)
		}
	}))

	go func() {
		if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
			log.Printf("http server error: %v", err)
		}
	}()

	// 非 UAC 提权模式下监听 stdin EOF；提权模式无继承 stdin 管道，仅依靠 --parent-pid 退出监测和 /shutdown。
	if !*elevated {
		go func() {
			_, _ = io.Copy(io.Discard, os.Stdin)
			select {
			case <-done:
			default:
				close(done)
			}
		}()
	}

	if *parentPID > 0 {
		go watchParentPID(uint32(*parentPID), done)
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)

	readyPayload, _ := json.Marshal(map[string]any{
		"addr": ln.Addr().String(),
		"pid":  os.Getpid(),
	})
	if *readyFile != "" {
		tmpPath := *readyFile + ".tmp"
		if writeErr := os.WriteFile(tmpPath, readyPayload, 0o600); writeErr == nil {
			_ = os.Rename(tmpPath, *readyFile)
		} else {
			log.Printf("write ready file failed: %v", writeErr)
		}
	}
	fmt.Printf("READY %s\n", string(readyPayload))

	select {
	case <-done:
	case <-sigCh:
	}

	mgr.Stop()
	_ = srv.Close()
}

func watchParentPID(pid uint32, done chan struct{}) {
	h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return
	}
	defer windows.CloseHandle(h)
	_, _ = windows.WaitForSingleObject(h, windows.INFINITE)
	select {
	case <-done:
	default:
		close(done)
	}
}
