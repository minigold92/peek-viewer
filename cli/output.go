package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

type resultItem struct {
	item
	ID        string   `json:"id"`
	Kind      string   `json:"kind"`
	Status    string   `json:"status"`
	Shown     bool     `json:"shown"`
	Errors    []string `json:"errors"`
	MobileURL string   `json:"mobile_url"`
}

func (i resultItem) label() string {
	name := i.URL
	if i.Path != "" {
		name = filepath.Base(i.Path)
	}
	return fmt.Sprintf("%s (%s) [id %s]", oneLine(name), oneLine(i.Kind), oneLine(i.ID))
}

// A multi-item show reports an error before a timeout, and a timeout before a replacement.
func (i resultItem) showOutcome() (verb string, code, priority int) {
	switch i.Status {
	case "error":
		return "could not show", 1, 3
	case "timeout":
		return "timed out loading", 5, 2
	case "superseded":
		return "replaced before it loaded", 0, 1
	default:
		if i.Shown {
			return "shown", 0, 0
		}
		return "accepted", 0, 0
	}
}

func delOrC1(r rune) bool { return r >= '\x7f' && r <= '\u009f' }

func terminalControl(r rune) bool {
	return r < ' ' && r != '\t' || delOrC1(r)
}

func oneLine(s string) string {
	at := strings.IndexFunc(s, terminalControl)
	if at < 0 {
		return s
	}
	var text strings.Builder
	for at >= 0 {
		text.WriteString(s[:at])
		control, size := utf8.DecodeRuneInString(s[at:])
		s = s[at+size:]
		switch control {
		case '\r', '\n':
			if control == '\r' && strings.HasPrefix(s, "\n") {
				s = s[1:]
			}
			text.WriteByte(' ')
		case '\x1b':
			if len(s) == 0 {
				break
			}
			switch s[0] {
			case '[':
				s = skipCSI(s[1:])
			case ']', 'P', 'X', '^', '_':
				s = skipControlString(s[1:], s[0] == ']')
			default:
				// ESC sequences can have intermediate bytes before the final byte.
				i := 0
				for i < len(s) && s[i] >= 0x20 && s[i] <= 0x2f {
					i++
				}
				if i < len(s) && s[i] >= 0x30 && s[i] <= 0x7e {
					i++
				}
				s = s[i:]
			}
		case '\u009b':
			s = skipCSI(s)
		case '\u009d', '\u0090', '\u0098', '\u009e', '\u009f':
			s = skipControlString(s, control == '\u009d')
		}
		at = strings.IndexFunc(s, terminalControl)
	}
	text.WriteString(s)
	return text.String()
}

func skipCSI(s string) string {
	i := 0
	for i < len(s) && s[i] >= 0x20 && s[i] <= 0x3f {
		i++
	}
	if i < len(s) && s[i] >= 0x40 && s[i] <= 0x7e {
		i++
	}
	return s[i:]
}

func skipControlString(s string, osc bool) string {
	for i, r := range s {
		switch {
		case r == '\u009c':
			return s[i+2:]
		case r == '\x1b' && i+1 < len(s) && s[i+1] == '\\':
			return s[i+2:]
		case r == '\a' && osc:
			return s[i+1:]
		}
	}
	return ""
}

// JSON already escapes C0 in strings, but permits literal DEL and C1 characters.
func printJSONResult(w io.Writer, result json.RawMessage) {
	for {
		at := bytes.IndexFunc(result, delOrC1)
		if at < 0 {
			break
		}
		_, _ = w.Write(result[:at])
		control, size := utf8.DecodeRune(result[at:])
		fmt.Fprintf(w, "\\u%04x", control)
		result = result[at+size:]
	}
	_, _ = w.Write(result)
	_, _ = io.WriteString(w, "\n")
}

func printResult(s streams, asJSON bool, command string, result json.RawMessage) int {
	var lines []string
	exit := 0
	read := func(v any) bool { return json.Unmarshal(result, v) == nil }
	badResult := func() int { return printError(s, asJSON, failure("internal", 1, "invalid result from the peek app")) }
	switch command {
	case "show", "list":
		if asJSON && command == "list" {
			break
		}
		var r struct {
			Items []resultItem `json:"items"`
		}
		if !read(&r) {
			return badResult()
		}
		if len(r.Items) == 0 {
			lines = append(lines, "No artifacts.")
			break
		}
		reported := 1
		hasError := false
		if command == "show" {
			primary := 0
			verb, code, priority := r.Items[primary].showOutcome()
			for i := 1; i < len(r.Items); i++ {
				if nextVerb, nextCode, nextPriority := r.Items[i].showOutcome(); nextPriority > priority {
					primary, verb, code, priority = i, nextVerb, nextCode, nextPriority
				}
			}
			exit = code
			if asJSON {
				break
			}
			first := r.Items[primary]
			line := verb + " " + first.label()
			if first.MobileURL != "" {
				line += " · phone: " + oneLine(first.MobileURL)
			}
			lines = append(lines, line)
			if len(first.Errors) > 0 {
				hasError = true
				lines = append(lines, oneLine(first.Errors[0]))
			}
			for i, item := range r.Items {
				if i != primary && item.MobileURL != "" {
					lines = append(lines, item.label()+" · phone: "+oneLine(item.MobileURL))
					reported++
				}
			}
		} else {
			lines = append(lines, r.Items[0].label())
		}
		if !hasError && reported < len(r.Items) {
			lines = append(lines, fmt.Sprintf("%d more artifact(s); use --json for details.", len(r.Items)-reported))
		}
	case "notes":
		var r struct {
			Status string `json:"status"`
			Cursor int64  `json:"cursor"`
			Notes  []struct {
				Text string `json:"text"`
			} `json:"notes"`
		}
		if !read(&r) {
			return badResult()
		}
		switch {
		case r.Status == "timeout":
			exit = 5
			lines = append(lines, "Timed out waiting for notes.")
		case len(r.Notes) == 0:
			lines = append(lines, fmt.Sprintf("No notes (cursor %d).", r.Cursor))
		default:
			lines = append(lines, fmt.Sprintf("%d note(s) (cursor %d): %s", len(r.Notes), r.Cursor, oneLine(r.Notes[0].Text)))
			if len(r.Notes) > 1 {
				lines = append(lines, "Use --json for all notes.")
			}
		}
	case "shot":
		if asJSON {
			break
		}
		var r struct {
			Path          string
			Width, Height int
		}
		if !read(&r) {
			return badResult()
		}
		lines = append(lines, fmt.Sprintf("Saved %s (%d×%d).", oneLine(r.Path), r.Width, r.Height))
	case "open":
		lines = append(lines, "Opened peek.")
	case "dock":
		var r struct {
			Docked  bool `json:"docked"`
			Target  bool `json:"target"`
			Overlap bool `json:"overlap"`
		}
		if !read(&r) {
			return badResult()
		}
		switch {
		case !r.Docked:
			lines = append(lines, "Undocked peek.")
		case !r.Target:
			lines = append(lines, "Docked peek at the screen edge (window to dock beside not found).")
		case r.Overlap:
			lines = append(lines, "Docked peek over the window's edge (could not resize it; on macOS allow the app you ran peek from, e.g. Herdr or the terminal, under Accessibility).")
		default:
			lines = append(lines, "Docked peek beside the window.")
		}
	case "mobile":
		if asJSON {
			break
		}
		var r struct {
			Enabled bool
			URL     string
			Error   string
		}
		if !read(&r) {
			return badResult()
		}
		if r.Enabled {
			lines = append(lines, "Mobile access is on · "+oneLine(r.URL))
		} else {
			lines = append(lines, "Mobile access is off.")
		}
		if r.Error != "" {
			lines = append(lines, oneLine(r.Error))
		}
	case "ping":
		if asJSON {
			break
		}
		var r struct {
			Version string
			PID     int
		}
		if !read(&r) {
			return badResult()
		}
		lines = append(lines, fmt.Sprintf("peek %s is running (PID %d).", oneLine(r.Version), r.PID))
	}
	if asJSON {
		printJSONResult(s.out, result)
	} else {
		for _, line := range lines {
			fmt.Fprintln(s.out, line)
		}
	}
	return exit
}
