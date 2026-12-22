//go:build windows
// +build windows

package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

var (
	user32          = syscall.NewLazyDLL("user32.dll")
	procMessageBoxW = user32.NewProc("MessageBoxW")
	mbOk            = uintptr(0)
	mbIconError     = uintptr(0x10)
	messageBoxFlags = mbOk | mbIconError
	messageBoxTitle = "PrismClash Runner"
	paramFileName   = "param.txt"
)

func main() {
	if err := run(); err != nil {
		showError("Error: " + err.Error())
	}
}

func run() error {
	args := os.Args
	if len(args) != 2 {
		return errors.New("invalid arguments")
	}

	exePath, err := os.Executable()
	if err != nil {
		return err
	}

	exeDir := filepath.Dir(exePath)
	paramPath := filepath.Join(exeDir, paramFileName)

	contentBytes, err := os.ReadFile(paramPath)
	if err != nil {
		contentBytes = []byte{}
	}
	content := strings.TrimSpace(string(contentBytes))

	var cmdArgs []string
	if content != "" {
		cmdArgs = append(cmdArgs, content)
	}
	cmd := exec.Command(args[1], cmdArgs...)
	err = cmd.Start()
	if err != nil {
		errorMessage := "Failed to start program\n" + args[1] + "\n" + err.Error() + "\n请尝试以管理员权限启动软件"
		return errors.New(errorMessage)
	}

	return nil
}

func showError(message string) {
	titlePtr, _ := syscall.UTF16PtrFromString(messageBoxTitle)
	msgPtr, _ := syscall.UTF16PtrFromString(message)
	procMessageBoxW.Call(0,
		uintptr(unsafe.Pointer(msgPtr)),
		uintptr(unsafe.Pointer(titlePtr)),
		messageBoxFlags)
}
