package main

import (
	"crypto/sha1"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

func peekHome() (string, error) {
	if override := os.Getenv("PEEK_HOME"); override != "" {
		return filepath.Abs(override)
	}
	base, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "peek"), nil
}

type item struct {
	Path string `json:"path,omitempty"`
	URL  string `json:"url,omitempty"`
}

var uriScheme = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9+.-]*://`)

func itemSource(arg string) (item, *cliError) {
	if !uriScheme.MatchString(arg) {
		return item{Path: arg}, nil
	}
	u, err := url.Parse(arg)
	if err == nil {
		switch u.Scheme {
		case "http", "https":
			if u.Hostname() != "" {
				return item{URL: arg}, nil
			}
		case "file":
			if u.Path != "" && u.User == nil && u.RawQuery == "" && !u.ForceQuery && u.Fragment == "" {
				if u.Host == "" || strings.EqualFold(u.Host, "localhost") {
					p := filepath.FromSlash(u.Path)
					if runtime.GOOS == "windows" && strings.HasPrefix(u.Path, "/") && filepath.VolumeName(p[1:]) != "" {
						p = p[1:]
					}
					return item{Path: p}, nil
				}
				if runtime.GOOS == "windows" && u.Port() == "" && u.Host == u.Hostname() {
					return item{Path: filepath.FromSlash("//" + u.Host + u.Path)}, nil
				}
			}
		}
	}
	return item{}, failure("unsupported", 4, fmt.Sprintf("invalid or unsupported URL: %q", arg))
}

func checkedPath(p string, directory bool) (string, *cliError) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", internal(err)
	}
	stat, err := os.Stat(abs)
	if errors.Is(err, os.ErrNotExist) {
		return "", failure("not_found", 4, fmt.Sprintf("path not found: %q", abs))
	}
	if err != nil {
		return "", internal(err)
	}
	if (directory && !stat.IsDir()) || (!directory && !stat.Mode().IsRegular()) {
		kind := "regular file"
		if directory {
			kind = "directory"
		}
		return "", failure("unsupported", 4, fmt.Sprintf("not a %s: %q", kind, abs))
	}
	return abs, nil
}

func localFilename(name string) bool {
	return filepath.IsLocal(name) && name != "." && !strings.ContainsAny(name, "/\\\x00")
}

func saveStdin(home, name string, input io.Reader) (string, *cliError) {
	if name == "" {
		name = "stdin.txt"
	}
	if !localFilename(name) {
		return "", failure("bad_request", 2, "--name must be a file name without a directory")
	}
	dir := filepath.Join(home, "stdin")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", internal(err)
	}
	p := filepath.Join(dir, time.Now().UTC().Format("20060102T150405.000000000Z")+"-"+name)
	f, err := os.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", internal(err)
	}
	_, copyErr := io.Copy(f, input)
	if err := errors.Join(copyErr, f.Close()); err != nil {
		_ = os.Remove(p)
		return "", internal(err)
	}
	return p, nil
}

var remotePattern = regexp.MustCompile(`^((?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?([A-Za-z0-9_][A-Za-z0-9_.-]*|\[[0-9A-Fa-f:.]+\])):(.+)$`)
var escapeSCPGlob = strings.NewReplacer(`\`, `\\`, `*`, `\*`, `?`, `\?`, `[`, `\[`, `]`, `\]`, `{`, `\{`, `}`, `\}`)

func pull(home, source string, recursive bool) (file, root string, e *cliError) {
	match := remotePattern.FindStringSubmatch(source)
	if match == nil {
		return "", "", failure("bad_request", 2, "pull requires HOST:PATH")
	}
	authority, host, remote := match[1], match[2], match[3]
	separator := strings.LastIndexByte(remote, '/')
	name := remote[separator+1:]
	// scp expands a bare ~ or ~user into a directory, not a file.
	if !localFilename(name) || (separator == -1 && strings.HasPrefix(name, "~")) {
		return "", "", failure("bad_request", 2, "pull requires the path of a remote file")
	}
	hash := sha1.Sum([]byte(remote))
	root = filepath.Join(home, "remote", strings.ReplaceAll(host, ":", "%3A"), fmt.Sprintf("%x", hash[:6]))
	file = filepath.Join(root, name)
	if err := os.MkdirAll(root, 0o700); err != nil {
		return "", "", internal(err)
	}
	var args []string
	if recursive {
		// A source ending in /. puts the parent's contents directly in root,
		// also when this artifact has been pulled before.
		remote = remote[:separator+1] + "."
		args = append(args, "-r")
	}
	// Force SFTP so remote paths are never interpreted by a shell.
	args = append(args, "-s", "--", authority+":"+escapeSCPGlob.Replace(remote), root)
	cmd := exec.Command("scp", args...)
	cmd.Stdin = os.Stdin
	if _, err := cmd.Output(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && len(exitErr.Stderr) != 0 {
			message := strings.TrimSpace(string(exitErr.Stderr))
			if strings.Contains(message, "No such file or directory") {
				return "", "", failure("not_found", 4, message)
			}
			return "", "", internal(errors.New(message))
		}
		return "", "", internal(fmt.Errorf("scp: %w", err))
	}
	file, e = checkedPath(file, false)
	return file, root, e
}
