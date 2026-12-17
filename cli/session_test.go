package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeFile(t *testing.T, name, body string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestOmpTitle(t *testing.T) {
	cases := []struct{ name, body, want string }{
		{"title first", `{"type":"title","v":1,"title":"🖼️ PREV:  Improve\n vertical layout","source":"auto"}` + "\n" + `{"type":"session","id":"x"}` + "\n", "🖼️ PREV: Improve vertical layout"},
		{"no title line", `{"type":"session","id":"x"}` + "\n" + `{"type":"title","title":"late"}` + "\n", ""},
		{"torn first line", `{"type":"title","tit`, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := ompTitle(writeFile(t, "s.jsonl", tc.body)); got != tc.want {
				t.Fatalf("ompTitle = %q, want %q", got, tc.want)
			}
		})
	}
	if got := ompTitle(filepath.Join(t.TempDir(), "missing.jsonl")); got != "" {
		t.Fatalf("missing file gave %q", got)
	}
	if got := ompTitle(writeFile(t, "long.jsonl", `{"type":"title","title":"`+strings.Repeat("가", 400)+`"}`+"\n")); len([]rune(got)) != 160 {
		t.Fatalf("long title kept %d runes", len([]rune(got)))
	}
}

func TestCodexTitle(t *testing.T) {
	index := strings.Join([]string{
		`{"id":"t1","thread_name":"first name","updated_at":"2026-12-01T00:00:00Z"}`,
		`{"id":"t2","thread_name":"other thread mentions \"t1\"","updated_at":"2026-12-02T00:00:00Z"}`,
		`{"id":"t1","thread_name":"renamed","updated_at":"2026-12-03T00:00:00Z"}`,
		`{"id":"t1","thread_name":"  ","updated_at":"2026-12-04T00:00:00Z"}`,
		`not json "t1"`,
	}, "\n") + "\n"
	file := writeFile(t, "session_index.jsonl", index)
	for id, want := range map[string]string{"t1": "renamed", "t2": `other thread mentions "t1"`, "t3": "", "": ""} {
		if got := codexTitle(file, id); got != want {
			t.Fatalf("codexTitle(%q) = %q, want %q", id, got, want)
		}
	}

	// Only the last MiB is read: an entry before it is not seen, one inside it is.
	big := `{"id":"old","thread_name":"too far back"}` + "\n" + strings.Repeat("x", 1<<20) + "\n" + `{"id":"new","thread_name":"recent"}` + "\n"
	file = writeFile(t, "big.jsonl", big)
	if got := codexTitle(file, "old"); got != "" {
		t.Fatalf("read past the tail: %q", got)
	}
	if got := codexTitle(file, "new"); got != "recent" {
		t.Fatalf("tail entry = %q", got)
	}
}

func TestAgentTitleFromEnvironment(t *testing.T) {
	t.Setenv("PI_SESSION_FILE", writeFile(t, "s.jsonl", `{"type":"title","title":"🧾 RCPT: 영수증"}`+"\n"))
	codexHome := t.TempDir()
	if err := os.WriteFile(filepath.Join(codexHome, "session_index.jsonl"), []byte(`{"id":"th","thread_name":"Fix CI"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CODEX_HOME", codexHome)
	for _, tc := range []struct {
		a    agent
		want string
	}{
		{agent{Kind: "omp", SessionID: "pi"}, "🧾 RCPT: 영수증"},
		{agent{Kind: "codex", SessionID: "th"}, "Fix CI"},
		{agent{Kind: "claude"}, ""},
		{agent{Kind: "custom", Label: "Reviewer"}, ""},
	} {
		if got := agentTitle(tc.a); got != tc.want {
			t.Fatalf("agentTitle(%s) = %q, want %q", tc.a.Kind, got, tc.want)
		}
	}
}
