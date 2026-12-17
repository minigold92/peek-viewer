//go:build !windows

package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type wireRequest struct {
	Version        int `json:"v"`
	Token, ID, Cmd string
	Args           json.RawMessage
}

type capture struct {
	req wireRequest
	err error
}

func listener(t *testing.T) (string, *net.UnixListener) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("PEEK_HOME", home)
	for _, key := range []string{"PEEK_SESSION", "PEEK_AGENT", "OMPCODE", "PI_SESSION_ID", "PI_SESSION_FILE", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "CODEX_HOME", "CLAUDECODE", "HC_TERMINAL_ID"} {
		t.Setenv(key, "")
	}
	shortDir, err := os.MkdirTemp("/tmp", "peek-") // Keep Darwin's sockaddr_un path short.
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shortDir) })
	endpoint := filepath.Join(shortDir, "test.sock")
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: endpoint, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	for name, content := range map[string]string{"endpoint": endpoint + "\n", "token": " \n" + strings.Repeat("a", 64) + "\r\n"} {
		if err := os.WriteFile(filepath.Join(home, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return home, l
}

func fakeIPC(t *testing.T, body string) (string, func() wireRequest) {
	t.Helper()
	home, l := listener(t)
	received := make(chan capture, 1)
	go func() {
		var req wireRequest
		conn, err := l.AcceptUnix()
		if err == nil {
			defer conn.Close()
			_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
			err = json.NewDecoder(conn).Decode(&req)
			if err == nil {
				_, err = fmt.Fprintf(conn, "{\"id\":%q,%s}\n", req.ID, body)
			}
		}
		received <- capture{req, err}
	}()
	return home, func() wireRequest {
		t.Helper()
		select {
		case r := <-received:
			if r.err != nil {
				t.Fatal(r.err)
			}
			return r.req
		case <-time.After(3 * time.Second):
			t.Fatal("did not receive an IPC request")
			return wireRequest{}
		}
	}
}

func invoke(t *testing.T, input string, wantCode int, argv ...string) string {
	t.Helper()
	var out, stderr bytes.Buffer
	// Exercise the same native command surface even when tests run on plain Linux.
	o, err := parse(argv)
	if err != nil {
		t.Fatal(err)
	}
	s := streams{strings.NewReader(input), &out, &stderr}
	if code := runNative(o, s); code != wantCode {
		t.Fatalf("%v: exit %d, want %d; stdout %q stderr %q", argv, code, wantCode, out.String(), stderr.String())
	}
	return out.String()
}

const shown = `"ok":true,"result":{"items":[{"id":"ab12cd","path":"/tmp/report.html","kind":"html","status":"accepted","shown":true}]}`

func TestShowWaitStatuses(t *testing.T) {
	for _, tc := range []struct {
		status, verb string
		code         int
	}{
		{"timeout", "timed out loading", 5},
		{"superseded", "replaced before it loaded", 0},
		{"error", "could not show", 1},
	} {
		for _, asJSON := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/json=%t", tc.status, asJSON), func(t *testing.T) {
				// Include an accepted item before the interesting outcome.
				result := fmt.Sprintf(`{"items":[{"id":"first","url":"https://example.test/first","kind":"url","status":"accepted","shown":false},{"id":"second","url":"https://example.test/second","kind":"url","status":%q,"shown":false}]}`, tc.status)
				_, receive := fakeIPC(t, `"ok":true,"result":`+result)
				args := []string{"https://example.test/first", "--wait", "https://example.test/second"}
				want := tc.verb + " https://example.test/second (url) [id second]\n1 more artifact(s); use --json for details.\n"
				if asJSON {
					args = append(args, "--json")
					want = result + "\n"
				}
				if out := invoke(t, "", tc.code, args...); out != want {
					t.Fatalf("stdout = %q, want %q", out, want)
				}
				receive()
			})
		}
	}
}

func TestMobile(t *testing.T) {
	for _, tc := range []struct {
		argv []string
		want string
	}{
		{[]string{"mobile"}, "status"},
		{[]string{"mobile", "status", "--json"}, "status"},
		{[]string{"mobile", "on"}, "on"},
		{[]string{"mobile", "off"}, "off"},
	} {
		enabled := tc.want != "off"
		result := `{"enabled":false,"url":null,"owner":null,"error":null}`
		wantOut := "Mobile access is off."
		if enabled {
			result = `{"enabled":true,"url":"https://peek.test/peek/","owner":"owner@example.test","error":null}`
			wantOut = "Mobile access is on · https://peek.test/peek/"
		}
		if tc.argv[len(tc.argv)-1] == "--json" {
			wantOut = result
		}
		_, receive := fakeIPC(t, `"ok":true,"result":`+result)
		if got := invoke(t, "", 0, tc.argv...); got != wantOut+"\n" {
			t.Fatalf("%v: stdout = %q, want %q", tc.argv, got, wantOut)
		}
		if args := decodeArgs[map[string]string](t, receive(), "mobile"); args["action"] != tc.want {
			t.Fatalf("%v: action = %q; want %q", tc.argv, args["action"], tc.want)
		}
	}
	if _, err := parse([]string{"mobile", "toggle"}); err == nil {
		t.Fatal("accepted an unsupported mobile action")
	}
}

func TestShowPrintsMobileLink(t *testing.T) {
	const url = "https://peek.test/peek/i/ab12cd"
	result := strings.Replace(shown, `"shown":true`, `"shown":true,"mobile_url":"`+url+`"`, 1)
	_, receive := fakeIPC(t, result)
	const want = "shown report.html (html) [id ab12cd] · phone: " + url + "\n"
	if got := invoke(t, "", 0, "show", "https://example.test/report"); got != want {
		t.Fatalf("stdout = %q; want %q", got, want)
	}
	receive()
}

func TestShowPrintsEachMobileLink(t *testing.T) {
	const result = `"ok":true,"result":{"items":[` +
		`{"id":"one","path":"/tmp/one.html","kind":"html","shown":true,"mobile_url":"https://peek.test:8443/i/one"},` +
		`{"id":"two","path":"/tmp/two.html","kind":"html","status":"timeout","mobile_url":"https://peek.test:8443/i/two"},` +
		`{"id":"three","path":"/tmp/three.html","kind":"html","shown":true,"mobile_url":"https://peek.test:8443/i/three"}` +
		`]}`
	_, receive := fakeIPC(t, result)
	want := "timed out loading two.html (html) [id two] · phone: https://peek.test:8443/i/two\n" +
		"one.html (html) [id one] · phone: https://peek.test:8443/i/one\n" +
		"three.html (html) [id three] · phone: https://peek.test:8443/i/three\n"
	if out := invoke(t, "", 5, "show", "--wait", "https://example.test/one", "https://example.test/two", "https://example.test/three"); out != want {
		t.Fatalf("stdout = %q; want %q", out, want)
	}
	receive()
}

func TestShowSanitizesPageErrors(t *testing.T) {
	for _, tc := range []struct {
		name, raw, plain string
	}{
		{"console", `"\u001b]0;hidden\u0007\u001b[31m오류\u001b[0m\b!\tmsg\u0000\u0085\u007f\r\nnext"`, "오류!\tmsg next"},
		{"request", `"failed \u009b2K\u001b(B\u009d8;;hidden\u001b\\GET\u001bPpayload\u009c /main.css"`, "failed GET /main.css"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result := `{"items":[{"id":"ab12cd","path":"/tmp/report.html","kind":"html","shown":true,"errors":[` + tc.raw + `]}]}`
			_, receive := fakeIPC(t, `"ok":true,"result":`+result)
			want := "shown report.html (html) [id ab12cd]\n" + tc.plain + "\n"
			if out := invoke(t, "", 0, "show", "https://example.test/report", "--wait"); out != want {
				t.Fatalf("stdout = %q; want %q", out, want)
			}
			receive()
		})
	}
}

func TestShowEscapesLiteralC1InJSON(t *testing.T) {
	const result = `{"items":[{"id":"ab12cd","shown":true,"errors":["` + "\u009b2K failed" + `"]}]}`
	_, receive := fakeIPC(t, `"ok":true,"result":`+result)
	want := strings.Replace(result, "\u009b", `\u009b`, 1) + "\n"
	if out := invoke(t, "", 0, "show", "https://example.test/report", "--wait", "--json"); out != want {
		t.Fatalf("stdout = %q; want %q", out, want)
	}
	receive()
}

func decodeArgs[T any](t *testing.T, req wireRequest, cmd string) T {
	t.Helper()
	if req.Version != 1 || req.Cmd != cmd {
		t.Fatalf("unexpected request: v%d %s", req.Version, req.Cmd)
	}
	var args T
	if err := json.Unmarshal(req.Args, &args); err != nil {
		t.Fatal(err)
	}
	return args
}

func TestShowPathAndToken(t *testing.T) {
	_, receive := fakeIPC(t, shown)
	t.Chdir(t.TempDir())
	if err := os.WriteFile("report.html", nil, 0o600); err != nil {
		t.Fatal(err)
	}
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	out := invoke(t, "", 0, "--root", ".", "report.html", "--focus", "--title=Report")
	if out != "shown report.html (html) [id ab12cd]\n" {
		t.Fatalf("stdout = %q", out)
	}
	req := receive()
	if req.Token != strings.Repeat("a", 64) {
		t.Fatal("token was not read and trimmed")
	}
	if id, err := hex.DecodeString(req.ID); err != nil || len(id) == 0 {
		t.Fatalf("request ID is not random hex: %q", req.ID)
	}
	a := decodeArgs[showArgs](t, req, "show")
	if len(a.Items) != 1 || a.Items[0].Path != filepath.Join(cwd, "report.html") || a.Root != cwd || !a.Focus || a.Title == nil || *a.Title != "Report" {
		t.Fatalf("show args = %+v", a)
	}
}

func TestMissingPathDoesNotConnect(t *testing.T) {
	home, l := listener(t)
	if err := l.SetDeadline(time.Now().Add(100 * time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	connected := make(chan bool, 1)
	go func() {
		conn, err := l.AcceptUnix()
		if err == nil {
			_ = conn.Close()
		}
		connected <- err == nil
	}()
	out := invoke(t, "", 4, filepath.Join(home, "missing.html"), "--json")
	if !strings.Contains(out, `"code":"not_found"`) {
		t.Fatalf("stdout = %q", out)
	}
	if <-connected {
		t.Fatal("CLI contacted app for a missing file")
	}
}

func TestShowSessionPriority(t *testing.T) {
	for _, tc := range []struct {
		name, flag, env, id string
		vars                map[string]string
		agent               agent
	}{
		{"flag", "explicit", "configured", "explicit", map[string]string{"PI_SESSION_ID": "pi", "HC_TERMINAL_ID": "t1"}, agent{Kind: "omp", Label: "omp", SessionID: "pi", Terminal: "t1"}},
		{"env", "", "configured", "configured", map[string]string{"PI_SESSION_ID": "pi", "HC_TERMINAL_ID": "t1"}, agent{Kind: "omp", Label: "omp", SessionID: "pi", Terminal: "t1"}},
		{"omp-before-claude", "", "", "omp:pi", map[string]string{"OMPCODE": "1", "PI_SESSION_ID": "pi", "CLAUDECODE": "1", "HC_TERMINAL_ID": "t1"}, agent{Kind: "omp", Label: "omp", SessionID: "pi", Terminal: "t1"}},
		{"omp-marker-only", "", "", "herdr:t1", map[string]string{"OMPCODE": "1", "CLAUDECODE": "1", "HC_TERMINAL_ID": "t1"}, agent{Kind: "omp", Label: "omp", Terminal: "t1"}},
		{"codex-before-claude", "", "", "codex:thread", map[string]string{"CODEX_THREAD_ID": "thread", "CODEX_SESSION_ID": "session", "CLAUDECODE": "1"}, agent{Kind: "codex", Label: "Codex", SessionID: "thread"}},
		{"codex-session", "", "", "codex:session", map[string]string{"CODEX_SESSION_ID": "session"}, agent{Kind: "codex", Label: "Codex", SessionID: "session"}},
		{"custom-over-omp", "", "", "herdr:t1", map[string]string{"PEEK_AGENT": "Reviewer", "PI_SESSION_ID": "pi", "HC_TERMINAL_ID": "t1"}, agent{Kind: "custom", Label: "Reviewer", Terminal: "t1"}},
		{"claude", "", "", "herdr:t1", map[string]string{"CLAUDECODE": "1", "HC_TERMINAL_ID": "t1"}, agent{Kind: "claude", Label: "Claude Code", Terminal: "t1"}},
		{"herdr", "", "", "herdr:t1", map[string]string{"HC_TERMINAL_ID": "t1"}, agent{Kind: "terminal", Label: "터미널", Terminal: "t1"}},
		{"cwd", "", "", "", nil, agent{Kind: "cli", Label: "CLI"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, receive := fakeIPC(t, shown)
			t.Setenv("PATH", t.TempDir()) // No host hc or git.
			t.Setenv("PEEK_SESSION", tc.env)
			for key, value := range tc.vars {
				t.Setenv(key, value)
			}
			t.Chdir(t.TempDir())
			cwd, err := os.Getwd()
			if err != nil {
				t.Fatal(err)
			}
			argv := []string{"https://example.test/report"}
			project := filepath.Base(cwd)
			want := session{ID: tc.id, Name: tc.agent.Label + " · " + project, Cwd: cwd, Project: project, Agent: tc.agent}
			if tc.agent.Terminal != "" {
				want.Name += " · " + tc.agent.Terminal
			}
			if tc.flag != "" {
				argv = append(argv, "--session", tc.flag)
				want.Name = tc.flag
			}
			if want.ID == "" {
				want.ID = cwd
			}
			invoke(t, "", 0, argv...)
			if a := decodeArgs[showArgs](t, receive(), "show"); a.Session != want || len(a.Items) != 1 || a.Items[0].URL != argv[0] {
				t.Fatalf("show args = %+v; wanted session %+v", a, want)
			}
		})
	}
}

func TestShowUsesNearestProjectAndTerminalPlace(t *testing.T) {
	_, receive := fakeIPC(t, shown)
	t.Setenv("HC_TERMINAL_ID", "t42")
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	script := `#!/bin/sh
[ "$#" -eq 3 ] && [ "$1" = get ] && [ "$2" = t42 ] && [ "$3" = --json ] || exit 1
printf '%s\n' '{"labels":{"where":"website / 2"}}'
`
	if err := os.WriteFile(filepath.Join(bin, "hc"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	outer := filepath.Join(t.TempDir(), "outer")
	inner := filepath.Join(outer, "worktree")
	cwd := filepath.Join(inner, "nested", "leaf")
	for _, dir := range []string{filepath.Join(outer, ".git"), cwd} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if got := projectName(cwd); got != "outer" {
		t.Fatalf("project for .git directory = %q", got)
	}
	if err := os.WriteFile(filepath.Join(inner, ".git"), []byte("gitdir: elsewhere\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(cwd)
	invoke(t, "", 0, "https://example.test/report")
	a := decodeArgs[showArgs](t, receive(), "show")
	if a.Session.Project != "worktree" || a.Session.Name != "터미널 · worktree · website / 2" || a.Session.Agent.Place != "website / 2" {
		t.Fatalf("session = %+v", a.Session)
	}
}

func TestListUsesResolvedSession(t *testing.T) {
	for _, tc := range []struct {
		args []string
		key  string
		want any
	}{
		{[]string{"list"}, "session", "codex:thread"},
		{[]string{"list", "--session", "explicit"}, "session", "explicit"},
		{[]string{"list", "--all"}, "all", true},
	} {
		_, receive := fakeIPC(t, `"ok":true,"result":{"items":[]}`)
		t.Setenv("CODEX_THREAD_ID", "thread")
		invoke(t, "", 0, tc.args...)
		a := decodeArgs[map[string]any](t, receive(), "list")
		if len(a) != 1 || a[tc.key] != tc.want {
			t.Fatalf("%v: list args = %+v", tc.args, a)
		}
	}
}

func TestUnauthorizedJSON(t *testing.T) {
	_, receive := fakeIPC(t, `"ok":false,"error":{"code":"unauthorized","message":"bad token"}`)
	if out := invoke(t, "", 6, "ping", "--json"); out != `{"error":{"code":"unauthorized","message":"bad token"}}`+"\n" {
		t.Fatalf("stdout = %q", out)
	}
	receive()
}

func TestNotesWaitTimeout(t *testing.T) {
	_, receive := fakeIPC(t, `"ok":true,"result":{"status":"timeout","cursor":14,"notes":[]}`)
	t.Setenv("HC_TERMINAL_ID", "inherited")
	t.Setenv("PI_SESSION_ID", "pi")
	out := invoke(t, "", 5, "--timeout", "1", "notes", "--wait", "--after=14")
	if out != "Timed out waiting for notes.\n" {
		t.Fatalf("stdout = %q", out)
	}
	a := decodeArgs[map[string]any](t, receive(), "notes")
	if len(a) != 3 || a["wait"] != true || a["timeout"] != float64(1) || a["after"] != float64(14) {
		t.Fatalf("notes args = %+v", a)
	}
}

func TestNotesSessionOnlyWhenExplicit(t *testing.T) {
	for _, tc := range []struct {
		name            string
		flags           []string
		env, key, value string
	}{
		{"environment", nil, "configured", "session", "configured"},
		{"flag", []string{"--session", "explicit"}, "configured", "session", "explicit"},
		{"id", []string{"ab12cd", "--session", "explicit"}, "configured", "id", "ab12cd"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, receive := fakeIPC(t, `"ok":true,"result":{"status":"empty","cursor":0,"notes":[]}`)
			t.Setenv("PEEK_SESSION", tc.env)
			invoke(t, "", 0, append([]string{"notes"}, tc.flags...)...)
			a := decodeArgs[map[string]any](t, receive(), "notes")
			if len(a) != 3 || a[tc.key] != tc.value || a["wait"] != false || a["timeout"] != float64(600) {
				t.Fatalf("notes args = %+v", a)
			}
		})
	}
}

func TestAppVersionWarning(t *testing.T) {
	const result = `{"version":"server-version","pid":123}`
	const different = "99.0.0"
	warning := "peek: the app (v" + different + ") and this command (v" + version + ") differ; quit and reopen peek\n"
	for _, tc := range []struct {
		name, appVersion string
		reply, out, err  string
		exit             int
	}{
		{"old app", "", `"ok":true,"result":` + result, result, "", 0},
		{"matching app", version, `"ok":true,"result":` + result, result, "", 0},
		{"different app", different, `"ok":true,"result":` + result, result, warning, 0},
		{"error envelope", different, `"ok":false,"error":{"code":"unauthorized","message":"bad token"}`,
			`{"error":{"code":"unauthorized","message":"bad token"}}`, warning, 6},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reply := tc.reply
			if tc.appVersion != "" {
				reply += fmt.Sprintf(`,"app_version":%q`, tc.appVersion)
			}
			_, receive := fakeIPC(t, reply)
			var out, stderr bytes.Buffer
			o, err := parse([]string{"ping", "--json"})
			if err != nil {
				t.Fatal(err)
			}
			if code := runNative(o, streams{strings.NewReader(""), &out, &stderr}); code != tc.exit {
				t.Fatalf("exit = %d; want %d", code, tc.exit)
			}
			if got := out.String(); got != tc.out+"\n" {
				t.Fatalf("stdout = %q; want %q", got, tc.out+"\n")
			}
			if got := stderr.String(); got != tc.err {
				t.Fatalf("stderr = %q; want %q", got, tc.err)
			}
			receive()
		})
	}
}

func TestJSONResultPassthrough(t *testing.T) {
	const result = `{ "version": "server-version", "pid": 123, "future": { "x": 5 } }`
	_, receive := fakeIPC(t, `"ok":true,"result":`+result)
	if out := invoke(t, "", 0, "--json", "ping"); out != result+"\n" {
		t.Fatalf("stdout = %q", out)
	}
	receive()
}

func TestStdinSavedAndShown(t *testing.T) {
	home, receive := fakeIPC(t, shown)
	const input = "# stdin report\n\nHello!\n"
	invoke(t, input, 0, "--name", "page.md", "-")
	a := decodeArgs[showArgs](t, receive(), "show")
	if len(a.Items) != 1 {
		t.Fatalf("show args = %+v", a)
	}
	p := a.Items[0].Path
	if filepath.Dir(p) != filepath.Join(home, "stdin") || !strings.HasSuffix(p, "-page.md") {
		t.Fatalf("stdin path = %q", p)
	}
	if data, err := os.ReadFile(p); err != nil || string(data) != input {
		t.Fatalf("stdin file = %q, %v", data, err)
	}
}

func TestPullCopiesRemoteFilesAndAssets(t *testing.T) {
	const server = "/usr/libexec/sftp-server"
	if _, err := os.Stat(server); err != nil {
		t.Skip("system SFTP server not available for a local SCP integration test")
	}
	remote := filepath.Join(t.TempDir(), "project")
	if err := os.Mkdir(remote, 0o700); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{"report [draft].html": "<html>", "style.css": "html {color: red}"} {
		if err := os.WriteFile(filepath.Join(remote, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "scp"), []byte("#!/bin/sh\nexec /usr/bin/scp -D "+server+" \"$@\"\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name  string
		args  []string
		asset bool
	}{
		{"file", nil, false},
		{"directory", []string{"--dir"}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			home, receive := fakeIPC(t, shown)
			t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
			invoke(t, "", 0, append([]string{"pull", "user@example.test:" + filepath.Join(remote, "report [draft].html")}, tc.args...)...)
			a := decodeArgs[showArgs](t, receive(), "show")
			root := filepath.Join(home, "remote", "example.test")
			if filepath.Dir(a.Root) != root || len(filepath.Base(a.Root)) != 12 || len(a.Items) != 1 || a.Items[0].Path != filepath.Join(a.Root, "report [draft].html") {
				t.Fatalf("show args = %+v", a)
			}
			if data, err := os.ReadFile(a.Items[0].Path); err != nil || string(data) != "<html>" {
				t.Fatalf("copied file = %q, %v", data, err)
			}
			if data, err := os.ReadFile(filepath.Join(a.Root, "style.css")); tc.asset && (err != nil || string(data) != "html {color: red}") || !tc.asset && !os.IsNotExist(err) {
				t.Fatalf("copied asset = %q, %v", data, err)
			}
		})
	}
}
