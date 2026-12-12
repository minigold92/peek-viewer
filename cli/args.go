package main

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

const usage = `Usage: peek [show] PATH|URL ... [--session NAME] [--focus] [--root DIR] [--title TITLE] [--wait] [--json]
       peek - [--name FILE]
       peek list [--all] [--session NAME] [--json]
       peek notes [ID] [--session NAME] [--after N] [--wait] [--timeout SECONDS] [--json]
       peek shot [ID] -o OUTPUT.png [--json]
       peek dock [--app NAME] [--side right|left] [--ratio 0.4] [--toggle | --off]
       peek mobile [on|off|status] [--json]
       peek open | ping | version | help
       peek pull HOST:PATH [--dir]`

type options struct {
	cmd   string
	args  []string
	flags map[string]string
}

func (o options) has(flag string) bool {
	_, ok := o.flags[flag]
	return ok
}

func parse(args []string) (options, error) {
	o := options{cmd: "show", flags: make(map[string]string)}
	literal, explicit := false, false
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" && !literal {
			literal = true
			continue
		}
		if literal || arg == "-" || !strings.HasPrefix(arg, "-") {
			if len(o.args) == 0 && !literal && !explicit {
				switch arg {
				case "show", "list", "notes", "shot", "open", "dock", "mobile", "pull", "ping", "version", "help":
					o.cmd, explicit = arg, true
					continue
				}
			}
			o.args = append(o.args, arg)
			continue
		}
		flag, value, assigned := strings.Cut(arg, "=")
		switch flag {
		case "--session", "--root", "--title", "--name", "--after", "--timeout", "-o", "--app", "--side", "--ratio":
			if !assigned {
				i++
				if i == len(args) || strings.HasPrefix(args[i], "-") {
					return o, fmt.Errorf("%s requires a value", flag)
				}
				value = args[i]
			}
			if value == "" && flag != "--title" {
				return o, fmt.Errorf("%s requires a nonempty value", flag)
			}
		case "--focus", "--wait", "--json", "--all", "--dir", "--help", "-h", "--toggle", "--off":
			if assigned {
				return o, fmt.Errorf("%s does not take a value", flag)
			}
		default:
			return o, fmt.Errorf("unknown flag %s", flag)
		}
		o.flags[flag] = value
	}
	if o.has("--help") || o.has("-h") {
		o.cmd, o.args = "help", nil
		return o, nil
	}
	var allowed string
	minArgs, maxArgs := 0, 0
	switch o.cmd {
	case "show":
		minArgs, maxArgs = 1, len(o.args)
		allowed = "--session --focus --root --title --wait"
		if o.stdin() {
			allowed += " --name"
		}
	case "list":
		allowed = "--all --session"
	case "notes":
		maxArgs = 1
		allowed = "--session --after --wait --timeout"
	case "shot":
		maxArgs = 1
		allowed = "-o"
		if !o.has("-o") {
			return o, fmt.Errorf("shot requires -o OUTPUT.png")
		}
	case "pull":
		minArgs, maxArgs = 1, 1
		allowed = "--dir"
	case "mobile":
		maxArgs = 1
		if len(o.args) == 1 && o.args[0] != "on" && o.args[0] != "off" && o.args[0] != "status" {
			return o, fmt.Errorf("mobile action must be on, off or status")
		}
	case "dock":
		allowed = "--app --side --ratio --toggle --off"
		if s, ok := o.flags["--side"]; ok && s != "left" && s != "right" {
			return o, fmt.Errorf("--side must be left or right")
		}
		if r, ok := o.flags["--ratio"]; ok {
			if v, err := strconv.ParseFloat(r, 64); err != nil || v < 0.2 || v > 0.8 {
				return o, fmt.Errorf("--ratio must be between 0.2 and 0.8")
			}
		}
	}
	if len(o.args) < minArgs || len(o.args) > maxArgs {
		return o, fmt.Errorf("invalid arguments for %s; run peek help", o.cmd)
	}
	for _, flag := range strings.Fields(allowed) {
		if flag == "--after" && o.has(flag) {
			if _, err := strconv.ParseInt(o.flags[flag], 10, 64); err != nil || strings.HasPrefix(o.flags[flag], "-") {
				return o, fmt.Errorf("%s requires a nonnegative integer", flag)
			}
		}
		if flag == "--timeout" && o.has(flag) {
			n, err := strconv.ParseInt(o.flags[flag], 10, 64)
			if err != nil || n < 0 || n > int64((time.Duration(1<<63-1)-10*time.Second)/time.Second) {
				return o, fmt.Errorf("%s requires a nonnegative timeout in seconds", flag)
			}
		}
	}
	for flag := range o.flags {
		if flag != "--json" && !strings.Contains(" "+allowed+" ", " "+flag+" ") {
			return o, fmt.Errorf("%s is not supported by %s", flag, o.cmd)
		}
	}
	return o, nil
}

func (o options) stdin() bool { return o.cmd == "show" && len(o.args) == 1 && o.args[0] == "-" }

func (o options) noteTimeout() int64 {
	if !o.has("--timeout") {
		return 600
	}
	n, _ := strconv.ParseInt(o.flags["--timeout"], 10, 64)
	return n
}
