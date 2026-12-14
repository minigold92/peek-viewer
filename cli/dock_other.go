//go:build !darwin

package main

import (
	"encoding/json"
	"time"
)

// Elsewhere the peek app moves the other window itself (Windows: user32, no permission needed).
func (c *ipcClient) dockLocal(args map[string]any, timeout time.Duration) (json.RawMessage, *cliError) {
	return c.exchange("dock", args, timeout)
}
