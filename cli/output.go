package main

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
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

var lineBreaks = strings.NewReplacer("\r\n", " ", "\r", " ", "\n", " ")

func oneLine(s string) string { return lineBreaks.Replace(s) }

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
		first := r.Items[0]
		if command == "show" {
			verb, code, priority := first.showOutcome()
			for _, i := range r.Items[1:] {
				if nextVerb, nextCode, nextPriority := i.showOutcome(); nextPriority > priority {
					first, verb, code, priority = i, nextVerb, nextCode, nextPriority
				}
			}
			exit = code
			line := verb + " " + first.label()
			if first.MobileURL != "" {
				line += " · phone: " + oneLine(first.MobileURL)
			}
			lines = append(lines, line)
			if len(first.Errors) > 0 {
				lines = append(lines, oneLine(first.Errors[0]))
			}
		} else {
			lines = append(lines, first.label())
		}
		if len(r.Items) > 1 && len(lines) < 2 {
			lines = append(lines, fmt.Sprintf("%d more artifact(s); use --json for details.", len(r.Items)-1))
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
		fmt.Fprintf(s.out, "%s\n", result)
	} else {
		for _, line := range lines {
			fmt.Fprintln(s.out, line)
		}
	}
	return exit
}
