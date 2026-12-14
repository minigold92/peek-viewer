package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

func forwardWSL(o options, s streams) int {
	fail := func(e *cliError) int { return printError(s, o.has("--json"), e) }
	if _, err := os.Stat("/proc/sys/fs/binfmt_misc/WSLInterop"); err != nil {
		return fail(unavailable("native Linux is not supported; use peek on macOS, Windows, or WSL"))
	}
	exe, err := exec.LookPath("peek.exe")
	if err != nil {
		return fail(unavailable("peek.exe is not on PATH; install the peek CLI in Windows first"))
	}
	argv, e := wslArgs(o, wslPath)
	if e != nil {
		return fail(e)
	}
	cmd := exec.Command(exe, argv...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = s.in, s.out, s.err
	if err := cmd.Run(); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() >= 0 {
			return exit.ExitCode()
		}
		return fail(unavailable(fmt.Sprintf("cannot run peek.exe: %v", err)))
	}
	return 0
}

func wslPath(p string) (string, *cliError) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", internal(err)
	}
	out, err := exec.Command("wslpath", "-w", abs).Output()
	if err != nil {
		return "", failure("unsupported", 4, fmt.Sprintf("cannot convert path %q with wslpath: %v", p, err))
	}
	return strings.TrimRight(string(out), "\r\n"), nil
}

func wslArgs(o options, convert func(string) (string, *cliError)) ([]string, *cliError) {
	argv := []string{o.cmd}
	if o.cmd == "help" {
		if o.has("--json") {
			argv = append(argv, "--json")
		}
		return argv, nil
	}
	for flag, value := range o.flags {
		switch flag {
		case "--root", "-o":
			var e *cliError
			value, e = convert(value)
			if e != nil {
				return nil, e
			}
			argv = append(argv, flag+"="+value)
		case "--session", "--title", "--name", "--after", "--timeout", "--app", "--side", "--ratio":
			argv = append(argv, flag+"="+value)
		default:
			argv = append(argv, flag)
		}
	}
	argv = append(argv, "--")
	for _, arg := range o.args {
		if o.cmd == "show" && !o.stdin() {
			source, e := itemSource(arg)
			if e != nil {
				return nil, e
			}
			if source.URL == "" {
				arg, e = convert(source.Path)
				if e != nil {
					return nil, e
				}
			}
		}
		argv = append(argv, arg)
	}
	return argv, nil
}
