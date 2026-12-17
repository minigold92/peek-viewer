package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"time"
)

var version = "0.5.1"

type streams struct {
	in       io.Reader
	out, err io.Writer
}

func main() {
	os.Exit(run(os.Args[1:], streams{os.Stdin, os.Stdout, os.Stderr}))
}

func run(argv []string, s streams) int {
	o, err := parse(argv)
	if err != nil {
		return printError(s, wantsJSON(argv), failure("bad_request", 2, err.Error()))
	}
	if runtime.GOOS == "linux" {
		return forwardWSL(o, s)
	}
	return runNative(o, s)
}

func wantsJSON(args []string) bool {
	for _, arg := range args {
		if arg == "--" {
			return false
		}
		if arg == "--json" {
			return true
		}
	}
	return false
}

func printError(s streams, asJSON bool, e *cliError) int {
	if asJSON {
		_ = json.NewEncoder(s.out).Encode(struct {
			Error *cliError `json:"error"`
		}{e})
	} else {
		fmt.Fprintf(s.err, "peek: %s\n", oneLine(e.Message))
	}
	return e.exit
}

type showArgs struct {
	Items   []item  `json:"items"`
	Title   *string `json:"title,omitempty"`
	Session session `json:"session"`
	Focus   bool    `json:"focus"`
	Root    string  `json:"root,omitempty"`
	Wait    bool    `json:"wait"`
}

func makeShowArgs(o options, home string, input io.Reader) (showArgs, *cliError) {
	a := showArgs{Focus: o.has("--focus"), Wait: o.has("--wait")}
	if o.has("--title") {
		title := o.flags["--title"]
		a.Title = &title
	}
	if o.has("--root") {
		root, e := checkedPath(o.flags["--root"], true)
		if e != nil {
			return a, e
		}
		a.Root = root
	}
	if o.stdin() {
		p, e := saveStdin(home, o.flags["--name"], input)
		if e == nil {
			a.Items = []item{{Path: p}}
		}
		return a, e
	}
	a.Items = make([]item, 0, len(o.args))
	for _, arg := range o.args {
		source, e := itemSource(arg)
		if e != nil {
			return a, e
		}
		if source.URL == "" {
			source.Path, e = checkedPath(source.Path, false)
			if e != nil {
				return a, e
			}
		}
		a.Items = append(a.Items, source)
	}
	return a, nil
}

func runNative(o options, s streams) int {
	asJSON := o.has("--json")
	fail := func(e *cliError) int { return printError(s, asJSON, e) }
	switch o.cmd {
	case "help", "version":
		text := usage
		key := "usage"
		if o.cmd == "version" {
			text, key = version, "version"
		}
		if asJSON {
			_ = json.NewEncoder(s.out).Encode(map[string]string{key: text})
		} else {
			fmt.Fprintln(s.out, text)
		}
		return 0
	}
	home, err := peekHome()
	if err != nil {
		return fail(internal(err))
	}
	cwd, err := os.Getwd()
	if err != nil {
		return fail(internal(err))
	}
	client := ipcClient{home: home, stderr: s.err}
	sessionFlag := o.flags["--session"]
	timeout := 10 * time.Second
	command := o.cmd
	var args any
	switch o.cmd {
	case "show":
		a, e := makeShowArgs(o, home, s.in)
		if e != nil {
			return fail(e)
		}
		a.Session = resolveSession(cwd, sessionFlag)
		args = a
		if a.Wait {
			timeout = 40 * time.Second
		}
	case "list":
		a := make(map[string]any, 1)
		if o.has("--all") {
			a["all"] = true
		} else {
			a["session"] = sessionID(cwd, sessionFlag, detectAgent())
		}
		args = a
	case "notes":
		noteTimeout := o.noteTimeout()
		a := map[string]any{"wait": o.has("--wait"), "timeout": noteTimeout}
		if len(o.args) != 0 {
			a["id"] = o.args[0]
		} else if sessionFlag != "" || os.Getenv("PEEK_SESSION") != "" {
			a["session"] = sessionID(cwd, sessionFlag, detectAgent())
		}
		if o.has("--after") {
			after, _ := strconv.ParseInt(o.flags["--after"], 10, 64)
			a["after"] = after
		}
		if o.has("--wait") {
			timeout = time.Duration(noteTimeout)*time.Second + 10*time.Second
		}
		args = a
	case "shot":
		timeout = 45 * time.Second
		out, err := filepath.Abs(o.flags["-o"])
		if err != nil {
			return fail(internal(err))
		}
		a := map[string]string{"out": out}
		if len(o.args) != 0 {
			a["id"] = o.args[0]
		}
		args = a
	case "open":
		args = map[string]bool{"focus": true}
	case "mobile":
		action := "status"
		if len(o.args) != 0 {
			action = o.args[0]
		}
		args = map[string]string{"action": action}
		timeout = 45 * time.Second
	case "dock":
		a := map[string]any{"toggle": o.has("--toggle"), "off": o.has("--off")}
		if v, ok := o.flags["--app"]; ok {
			a["app"] = v
		}
		if v, ok := o.flags["--side"]; ok {
			a["side"] = v
		}
		if v, ok := o.flags["--ratio"]; ok {
			r, _ := strconv.ParseFloat(v, 64)
			a["ratio"] = r
		}
		result, e := client.dockLocal(a, 25*time.Second)
		if e != nil {
			return fail(e)
		}
		return printResult(s, asJSON, command, result)
	case "pull":
		file, root, e := pull(home, o.args[0], o.has("--dir"))
		if e != nil {
			return fail(e)
		}
		command = "show"
		args = showArgs{Items: []item{{Path: file}}, Session: resolveSession(cwd, ""), Root: root}
	case "ping":
		args = struct{}{}
	}
	result, e := client.exchange(command, args, timeout)
	if e != nil {
		return fail(e)
	}
	return printResult(s, asJSON, command, result)
}
