package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

// On macOS, Accessibility (needed to resize another app's window) belongs to the app the
// command runs in: Herdr, a terminal, an agent's host. So the CLI moves the window itself
// and the peek app only does the arithmetic and places its own window.

const axFrameScript = `on run argv
	tell application "System Events"
		set p to first process whose name is (item 1 of argv)
		set w to window 1 of p
		set {x, y} to position of w
		set {ww, hh} to size of w
		set fs to false
		try
			set fs to value of attribute "AXFullScreen" of w
		end try
		return (unix id of p as text) & " " & x & " " & y & " " & ww & " " & hh & " " & fs
	end tell
end run`

const axMoveScript = `on run argv
	set {p, x, y, w, h, exitFS} to argv
	tell application "System Events"
		set proc to first process whose unix id is (p as integer)
		if exitFS is "true" then set value of attribute "AXFullScreen" of window 1 of proc to false
		-- leaving full screen animates; the window can't be addressed until it lands
		repeat 40 times
			try
				set win to window 1 of proc
				set position of win to {x as integer, y as integer}
				set size of win to {w as integer, h as integer}
				delay 0.15
				set {nw, nh} to size of win
				if nw ≤ (w as integer) + 40 then return (nw as text) & " " & nh
			end try
			delay 0.1
		end repeat
		return "failed"
	end tell
end run`

const axFullScreenScript = `on run argv
	tell application "System Events"
		set value of attribute "AXFullScreen" of window 1 of (first process whose unix id is ((item 1 of argv) as integer)) to true
	end tell
end run`

type axFrame struct {
	PID        int  `json:"pid"`
	X          int  `json:"x"`
	Y          int  `json:"y"`
	Width      int  `json:"width"`
	Height     int  `json:"height"`
	FullScreen bool `json:"fullScreen"`
}

func osascript(script string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "osascript", append([]string{"-e", script}, args...)...).Output()
	return strings.TrimSpace(string(out)), err
}

func frameOf(app string) (*axFrame, error) {
	out, err := osascript(axFrameScript, app)
	if err != nil {
		return nil, err
	}
	f := strings.Fields(out)
	if len(f) != 6 {
		return nil, fmt.Errorf("unexpected frame %q", out)
	}
	n := make([]int, 5)
	for i := range n {
		if n[i], err = strconv.Atoi(f[i]); err != nil {
			return nil, err
		}
	}
	return &axFrame{PID: n[0], X: n[1], Y: n[2], Width: n[3], Height: n[4], FullScreen: f[5] == "true"}, nil
}

type windowMove struct {
	PID            int  `json:"pid"`
	X              int  `json:"x"`
	Y              int  `json:"y"`
	Width          int  `json:"width"`
	Height         int  `json:"height"`
	ExitFullScreen bool `json:"exitFullScreen"`
	FullScreen     bool `json:"fullScreen"`
}

func moveWindow(m windowMove) bool {
	out, err := osascript(axMoveScript, strconv.Itoa(m.PID), strconv.Itoa(m.X), strconv.Itoa(m.Y),
		strconv.Itoa(m.Width), strconv.Itoa(m.Height), strconv.FormatBool(m.ExitFullScreen))
	if err != nil {
		return false
	}
	// some apps clamp to their minimum size; count it as resized only if it really got narrower
	f := strings.Fields(out)
	if len(f) != 2 {
		return false
	}
	w, err := strconv.Atoi(f[0])
	return err == nil && w <= m.Width+40
}

func dockLocal(home string, args map[string]any, timeout time.Duration) (json.RawMessage, *cliError) {
	args["exec"] = true
	if args["off"] != true {
		app, _ := args["app"].(string)
		if app == "" {
			app = "Herdr"
		}
		if f, err := frameOf(app); err == nil {
			args["target"] = f
		}
	}
	result, e := exchange(home, "dock", args, timeout)
	if e != nil {
		return nil, e
	}
	var r struct {
		Move    *windowMove `json:"move"`
		Restore *windowMove `json:"restore"`
	}
	if json.Unmarshal(result, &r) != nil {
		return result, nil
	}
	switch {
	case r.Restore != nil:
		var err error
		if r.Restore.FullScreen {
			_, err = osascript(axFullScreenScript, strconv.Itoa(r.Restore.PID))
		} else {
			r.Restore.ExitFullScreen = false
			moveWindow(*r.Restore)
		}
		return json.RawMessage(fmt.Sprintf(`{"docked":false,"restored":%t}`, err == nil)), nil
	case r.Move != nil:
		return exchange(home, "dock-commit", map[string]bool{"resized": moveWindow(*r.Move)}, timeout)
	}
	return result, nil
}
