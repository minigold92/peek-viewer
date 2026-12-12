package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

type session struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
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
	return session{ID: sessionID(cwd, flag, a), Name: name, Cwd: cwd, Project: project, Agent: a}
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
