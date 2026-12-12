//go:build windows

package main

import (
	"net"
	"os/exec"
	"syscall"
	"time"
	"unsafe"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func dialEndpoint(endpoint string, timeout time.Duration) (net.Conn, error) {
	return winio.DialPipe(endpoint, &timeout)
}

var getNamedPipeServerProcessID = windows.NewLazySystemDLL("kernel32.dll").NewProc("GetNamedPipeServerProcessId")

func authenticateEndpoint(conn net.Conn) *cliError {
	if !pipeOwnedByCurrentUser(conn) {
		return failure("unauthorized", 6, "peek pipe is not owned by you")
	}
	return nil
}

func pipeOwnedByCurrentUser(conn net.Conn) bool {
	pipe, ok := conn.(interface{ Fd() uintptr })
	if !ok || getNamedPipeServerProcessID.Find() != nil {
		return false
	}
	var pid uint32
	result, _, _ := getNamedPipeServerProcessID.Call(pipe.Fd(), uintptr(unsafe.Pointer(&pid)))
	if result == 0 {
		return false
	}
	process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(process)

	var token windows.Token
	if err := windows.OpenProcessToken(process, windows.TOKEN_QUERY, &token); err != nil {
		return false
	}
	defer token.Close()

	server, err := token.GetTokenUser()
	if err != nil {
		return false
	}
	current, err := windows.GetCurrentProcessToken().GetTokenUser()
	return err == nil && server.User.Sid.Equals(current.User.Sid)
}

func launchApp(appPath string, _ time.Time) error {
	const (
		detachedProcess       = 0x00000008
		createNewProcessGroup = 0x00000200
	)
	cmd := exec.Command(appPath)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: detachedProcess | createNewProcessGroup,
		HideWindow:    true,
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}
