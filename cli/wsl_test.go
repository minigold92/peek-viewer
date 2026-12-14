package main

import "testing"

func TestWSLForwardsDockOptions(t *testing.T) {
	original, err := parse([]string{"dock", "--app", "Windows Terminal", "--side=left", "--ratio", "0.35", "--toggle"})
	if err != nil {
		t.Fatal(err)
	}
	argv, forwardErr := wslArgs(original, func(path string) (string, *cliError) {
		t.Fatalf("unexpected path conversion for %q", path)
		return "", nil
	})
	if forwardErr != nil {
		t.Fatal(forwardErr)
	}
	forwarded, err := parse(argv) // peek.exe parses this same argument list.
	if err != nil {
		t.Fatalf("forwarded arguments %q: %v", argv, err)
	}
	if forwarded.cmd != "dock" || forwarded.flags["--app"] != "Windows Terminal" ||
		forwarded.flags["--side"] != "left" || forwarded.flags["--ratio"] != "0.35" || !forwarded.has("--toggle") {
		t.Fatalf("dock options lost in forwarding: %q", argv)
	}
}
