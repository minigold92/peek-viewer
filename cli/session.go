package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

type session struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Title   string `json:"title,omitempty"` // what the agent says the session is doing, when it keeps one
	Cwd     string `json:"cwd"`
	Project string `json:"project"`
	Agent   agent  `json:"agent"`
}

type agent struct {
	Kind      string `json:"kind"`
	Label     string `json:"label"`
	SessionID string `json:"session_id,omitempty"`
	Terminal  string `json:"terminal,omitempty"`
	Place     string `json:"place,omitempty"`
}

func detectAgent() agent {
	a := agent{Terminal: os.Getenv("HC_TERMINAL_ID")}
	custom, pi := os.Getenv("PEEK_AGENT"), os.Getenv("PI_SESSION_ID")
	codex := os.Getenv("CODEX_THREAD_ID")
	if codex == "" {
		codex = os.Getenv("CODEX_SESSION_ID")
	}
	switch {
	case custom != "":
		a.Kind, a.Label = "custom", custom
	case os.Getenv("OMPCODE") == "1" || pi != "":
		a.Kind, a.Label, a.SessionID = "omp", "omp", pi
	case codex != "":
		a.Kind, a.Label, a.SessionID = "codex", "Codex", codex
	case os.Getenv("CLAUDECODE") == "1":
		a.Kind, a.Label = "claude", "Claude Code"
	case a.Terminal != "":
		a.Kind, a.Label = "terminal", "터미널"
	default:
		a.Kind, a.Label = "cli", "CLI"
	}
	return a
}

func sessionID(cwd, flag string, a agent) string {
	if flag != "" {
		return flag
	}
	if configured := os.Getenv("PEEK_SESSION"); configured != "" {
		return configured
	}
	if a.SessionID != "" {
		return a.Kind + ":" + a.SessionID
	}
	if a.Terminal != "" {
		return "herdr:" + a.Terminal
	}
	return cwd
}

func resolveSession(cwd, flag string) session {
	a := detectAgent()
	if a.Terminal != "" {
		a.Place = terminalPlace(a.Terminal)
	}
	project := projectName(cwd)
	name := flag
	if name == "" {
		name = a.Label + " · " + project
		if a.Place != "" {
			name += " · " + a.Place
		} else if a.Terminal != "" {
			name += " · " + a.Terminal
		}
	}
	return session{ID: sessionID(cwd, flag, a), Name: name, Title: agentTitle(a), Cwd: cwd, Project: project, Agent: a}
}

// agentTitle reads the title the agent keeps for its own session: omp writes it as the first line of
// its session file, Codex keeps thread names in session_index.jsonl. Claude Code keeps none we can read.
// Read again on every call, so the list follows the title as the agent renames the session.
func agentTitle(a agent) string {
	switch a.Kind {
	case "omp":
		return ompTitle(os.Getenv("PI_SESSION_FILE"))
	case "codex":
		codexHome := os.Getenv("CODEX_HOME")
		if codexHome == "" {
			home, err := os.UserHomeDir()
			if err != nil {
				return ""
			}
			codexHome = filepath.Join(home, ".codex")
		}
		return codexTitle(filepath.Join(codexHome, "session_index.jsonl"), a.SessionID)
	}
	return ""
}

func cleanTitle(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if r := []rune(s); len(r) > 160 {
		s = string(r[:160])
	}
	return s
}

// ompTitle: {"type":"title","title":"🖼️ PREV: Improve vertical layout"} on the file's first line.
func ompTitle(file string) string {
	if file == "" {
		return ""
	}
	f, err := os.Open(file)
	if err != nil {
		return ""
	}
	defer f.Close()
	line, err := bufio.NewReader(io.LimitReader(f, 16<<10)).ReadBytes('\n')
	if err != nil && len(line) == 0 {
		return ""
	}
	var head struct {
		Type  string `json:"type"`
		Title string `json:"title"`
	}
	if json.Unmarshal(line, &head) != nil || head.Type != "title" {
		return ""
	}
	return cleanTitle(head.Title)
}

// codexTitle: the last {"id":<thread>,"thread_name":...} line wins (renames append). Only the file's tail is read.
func codexTitle(file, id string) string {
	if id == "" {
		return ""
	}
	f, err := os.Open(file)
	if err != nil {
		return ""
	}
	defer f.Close()
	const tail = 1 << 20
	if st, err := f.Stat(); err == nil && st.Size() > tail {
		if _, err := f.Seek(st.Size()-tail, io.SeekStart); err != nil {
			return ""
		}
	}
	data, err := io.ReadAll(io.LimitReader(f, tail))
	if err != nil {
		return ""
	}
	needle := []byte(`"` + id + `"`)
	title := ""
	for _, line := range bytes.Split(data, []byte{'\n'}) {
		if !bytes.Contains(line, needle) {
			continue
		}
		var e struct {
			ID   string `json:"id"`
			Name string `json:"thread_name"`
		}
		if json.Unmarshal(line, &e) == nil && e.ID == id && strings.TrimSpace(e.Name) != "" {
			title = e.Name
		}
	}
	return cleanTitle(title)
}

func projectName(cwd string) string {
	for dir := cwd; ; dir = filepath.Dir(dir) {
		if info, err := os.Stat(filepath.Join(dir, ".git")); err == nil && (info.IsDir() || info.Mode().IsRegular()) {
			return filepath.Base(dir)
		}
		if dir == filepath.Dir(dir) {
			return filepath.Base(cwd)
		}
	}
}

func terminalPlace(terminal string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, "hc", "get", terminal, "--json")
	// Don't wait on inherited stdout if hc exits or is killed before a child.
	cmd.WaitDelay = time.Millisecond
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	var result struct {
		Labels struct {
			Where string `json:"where"`
		} `json:"labels"`
	}
	if err := json.Unmarshal(out, &result); err != nil {
		return ""
	}
	return result.Labels.Where
}
