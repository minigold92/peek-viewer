//go:build !windows

package main

import (
	"context"
	"net"
	"os/exec"
	"time"
)

func dialEndpoint(endpoint string, timeout time.Duration) (net.Conn, error) {
	return net.DialTimeout("unix", endpoint, timeout)
}

func authenticateEndpoint(net.Conn) *cliError { return nil }

func launchApp(appPath string, deadline time.Time) error {
	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()
	return exec.CommandContext(ctx, "/usr/bin/open", "-g", appPath).Run()
}
