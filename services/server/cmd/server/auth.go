package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

func hasOpenCodeConfig() bool {
	var dirs []string
	if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
		dirs = append(dirs, filepath.Join(xdg, "opencode"))
	}
	if home := os.Getenv("HOME"); home != "" {
		dirs = append(dirs, filepath.Join(home, ".config", "opencode"))
	}
	if cfg, err := os.UserConfigDir(); err == nil && cfg != "" {
		dirs = append(dirs, filepath.Join(cfg, "opencode"))
	}
	for _, d := range dirs {
		for _, f := range []string{"opencode.json", "opencode.jsonc"} {
			path := filepath.Join(d, f)
			info, err := os.Stat(path)
			if err != nil || info.IsDir() || info.Size() > 1<<20 {
				continue
			}
			if data, err := os.ReadFile(path); err == nil && bytes.Contains(data, []byte(`"provider"`)) {
				return true
			}
		}
	}
	return false
}

// The vendor CLI owns the browser callback and credentials. Never capture login
// output: some CLIs include authorization URLs, codes, or account details.
func authCommand(ctx context.Context, dir, name string, status bool) (*exec.Cmd, error) {
	args := []string{"login"}
	if name == "Claude" || name == opencodeID {
		args = []string{"auth", "login"}
	}
	if status {
		switch name {
		case "Codex":
			args = []string{"login", "status"}
		case "Claude":
			args = []string{"auth", "status"}
		case antigravityID:
			args = []string{"login", "--status"}
		case cursorID:
			args = []string{"status", "--format", "json"}
		case opencodeID:
			args = []string{"auth", "list", "--format", "json"}
		}
	}
	return cliCommand(ctx, dir, name, args...)
}

func authStatus(ctx context.Context, dir, name string) string {
	cmd, err := authCommand(ctx, dir, name, true)
	if err != nil {
		return "unknown"
	}
	if name == cursorID {
		out, err := cmd.Output()
		if err != nil {
			return "unknown"
		}
		var state struct {
			Authenticated bool `json:"isAuthenticated"`
		}
		if json.Unmarshal(out, &state) != nil {
			return "unknown"
		}
		if state.Authenticated {
			return "signedIn"
		}
		return "signedOut"
	}
	if name == opencodeID {
		out, err := cmd.Output()
		if err != nil {
			return "unknown"
		}
		var entries []json.RawMessage
		if json.Unmarshal(out, &entries) != nil {
			return "unknown"
		}
		if len(entries) > 0 || hasOpenCodeConfig() {
			return "signedIn"
		}
		return "signedOut"
	}
	err = cmd.Run()
	if err == nil {
		return "signedIn"
	}
	var exited *exec.ExitError
	if errors.As(err, &exited) && exited.ExitCode() == 1 && ctx.Err() == nil {
		return "signedOut"
	}
	return "unknown"
}

func (a *app) agentStatus(parent context.Context, name string) (object, error) {
	a.mu.Lock()
	installing := a.installing[name]
	a.mu.Unlock()
	if installing {
		return nil, errors.New("正在安装或登录，请稍后再试")
	}
	if !known(name) || a.version(name) == "" {
		return nil, errors.New("请先安装 Agent")
	}
	ctx, cancel := context.WithTimeout(parent, 15*time.Second)
	defer cancel()
	dir := a.dir(name)
	version, err := cliVersion(ctx, dir, name)
	if err != nil {
		return nil, err
	}
	return object{"cliVersion": version, "auth": authStatus(ctx, dir, name)}, nil
}

// Called with a.mu held. Release it before waiting for browser authorization.
func (a *app) loginLocked(parent context.Context, name string) error {
	ctx, cancel := context.WithTimeout(parent, 5*time.Minute)
	a.logins[name] = cancel
	a.mu.Unlock()
	a.notify()
	defer func() {
		cancel()
		a.mu.Lock()
		delete(a.logins, name)
		delete(a.optionCache, name)
		a.mu.Unlock()
		a.notify()
	}()
	dir := a.dir(name)
	cmd, err := authCommand(ctx, dir, name, false)
	if err != nil {
		return err
	}
	wait, err := startGroup(cmd)
	if err == nil {
		err = wait()
	}
	if errors.Is(ctx.Err(), context.Canceled) {
		return nil
	}
	if ctx.Err() != nil {
		return errors.New("浏览器授权超时，请重新登录")
	}
	if err != nil {
		return errors.New("未能完成登录，请检查默认浏览器或更新 CLI 后重试")
	}
	if authStatus(ctx, dir, name) != "signedIn" {
		return errors.New("未能确认登录状态，请刷新后重试")
	}
	return nil
}
