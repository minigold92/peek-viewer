package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	dialTimeout   = 100 * time.Millisecond
	launchTimeout = 15 * time.Second
	maxRequest    = 1 << 20
	maxResponse   = 64 << 20
)

type cliError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	exit    int
}

func failure(code string, exit int, message string) *cliError {
	return &cliError{Code: code, Message: message, exit: exit}
}

func internal(err error) *cliError { return failure("internal", 1, err.Error()) }

func unavailable(message string) *cliError { return failure("unavailable", 3, message) }

func deadlineError() *cliError { return failure("timeout", 5, "the request timed out") }

func appError(e *cliError) *cliError {
	switch e.Code {
	case "unauthorized":
		e.exit = 6
	case "bad_request":
		e.exit = 2
	case "not_found", "unsupported":
		e.exit = 4
	case "timeout":
		e.exit = 5
	default:
		e.exit = 1
	}
	return e
}

type request struct {
	Version int    `json:"v"`
	Token   string `json:"token"`
	ID      string `json:"id"`
	Command string `json:"cmd"`
	Args    any    `json:"args"`
}

type response struct {
	ID         string          `json:"id"`
	OK         bool            `json:"ok"`
	Result     json.RawMessage `json:"result"`
	Error      *cliError       `json:"error"`
	AppVersion string          `json:"app_version"`
}

type ipcClient struct {
	home          string
	stderr        io.Writer
	warnedVersion bool
}

func readHomeFile(home, name string) (string, error) {
	data, err := os.ReadFile(filepath.Join(home, name))
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(data)), nil
}

func connect(home string) (net.Conn, *cliError) {
	dial := func(timeout time.Duration) (net.Conn, error) {
		endpoint, err := readHomeFile(home, "endpoint")
		if err != nil {
			return nil, err
		}
		return dialEndpoint(endpoint, timeout)
	}
	if conn, err := dial(dialTimeout); err == nil {
		return conn, nil
	}
	appPath, err := readHomeFile(home, "app-path")
	if err != nil || appPath == "" {
		return nil, unavailable("cannot connect to peek; run the peek app once to set it up")
	}
	deadline := time.Now().Add(launchTimeout)
	if err := launchApp(appPath, deadline); err != nil {
		return nil, unavailable(fmt.Sprintf("cannot start the peek app: %v", err))
	}
	for remaining := time.Until(deadline); remaining > 0; remaining = time.Until(deadline) {
		next := time.Now().Add(dialTimeout)
		if conn, err := dial(min(remaining, dialTimeout)); err == nil {
			return conn, nil
		}
		if pause := time.Until(next); pause > 0 {
			time.Sleep(min(pause, time.Until(deadline)))
		}
	}
	return nil, unavailable("cannot connect to the peek app after starting it")
}

func (c *ipcClient) exchange(command string, args any, timeout time.Duration) (json.RawMessage, *cliError) {
	conn, e := connect(c.home)
	if e != nil {
		return nil, e
	}
	defer conn.Close()
	if e := authenticateEndpoint(conn); e != nil {
		return nil, e
	}
	token, err := readHomeFile(c.home, "token")
	if err != nil || token == "" {
		return nil, failure("unauthorized", 6, "cannot read the peek authentication token; restart the app")
	}
	var random [16]byte
	rand.Read(random[:])
	id := hex.EncodeToString(random[:])
	var line bytes.Buffer
	if err := json.NewEncoder(&line).Encode(request{Version: 1, Token: token, ID: id, Command: command, Args: args}); err != nil {
		return nil, internal(err)
	}
	if line.Len() > maxRequest {
		return nil, failure("bad_request", 2, "the request exceeds 1 MiB")
	}
	if err := conn.SetDeadline(time.Now().Add(timeout)); err != nil {
		return nil, internal(err)
	}
	if _, err := line.WriteTo(conn); err != nil {
		return nil, transportError(err)
	}
	data, err := bufio.NewReader(io.LimitReader(conn, maxResponse+1)).ReadBytes('\n')
	if len(data) > maxResponse {
		return nil, internal(errors.New("the peek response exceeds 64 MiB"))
	}
	if err != nil {
		return nil, transportError(err)
	}
	var reply response
	if err := json.Unmarshal(data, &reply); err != nil || reply.ID != id {
		return nil, internal(errors.New("invalid response from the peek app"))
	}
	if !c.warnedVersion && reply.AppVersion != "" && reply.AppVersion != version {
		fmt.Fprintf(c.stderr, "peek: the app (v%s) and this command (v%s) differ; quit and reopen peek\n",
			oneLine(reply.AppVersion), oneLine(version))
		c.warnedVersion = true
	}
	if !reply.OK && reply.Error != nil {
		return nil, appError(reply.Error)
	}
	if !reply.OK || len(reply.Result) == 0 {
		return nil, internal(errors.New("the peek response has no result"))
	}
	return reply.Result, nil
}

func transportError(err error) *cliError {
	var networkErr net.Error
	if errors.As(err, &networkErr) && networkErr.Timeout() {
		return deadlineError()
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, net.ErrClosed) {
		return failure("disconnected", 3, "the peek app closed the connection (it quit or restarted); run the command again")
	}
	return internal(fmt.Errorf("communicating with peek: %w", err))
}
