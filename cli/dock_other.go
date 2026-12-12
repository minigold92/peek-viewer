//go:build !darwin

package main

import (
	"encoding/json"
	"time"
)

// Elsewhere the peek app moves the other window itself (Windows: user32, no permission needed).
func dockLocal(home string, args map[string]any, timeout time.Duration) (json.RawMessage, *cliError) {
	return exchange(home, "dock", args, timeout)
}
