package main

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"
)

// Keep the existing SQLite and install directory key. The registry distributes
// Google's agy CLI as ./antigravity, with the native ACP subcommand.
const antigravityID = "AGY"
const antigravityBinary = "antigravity"
const opencodeID = "OpenCode"
const opencodeBinary = "opencode"

var antigravityArgs = []string{"acp", "--process-per-session"}
var opencodeArgs = []string{"acp"}

var names = []string{"Codex", "Claude", antigravityID, opencodeID}

func known(name string) bool { return slices.Contains(names, name) }
func adapter(name string) string {
	if name == "Claude" {
		return "claude-agent-acp"
	}
	return "codex-acp"
}
func (a *app) dir(name string) string { return filepath.Join(a.home, "agents", name) }

func (a *app) readVersionDisk(name string) string {
	b, _ := os.ReadFile(filepath.Join(a.dir(name), "version"))
	return strings.TrimSpace(string(b))
}

func (a *app) refreshVersions() {
	versions := make(map[string]string, len(names))
	for _, name := range names {
		versions[name] = a.readVersionDisk(name)
	}
	a.mu.Lock()
	a.versions = versions
	a.mu.Unlock()
}

func (a *app) version(name string) string {
	a.mu.Lock()
	v := a.versions[name]
	a.mu.Unlock()
	if v == "" && known(name) {
		// In case an agent was installed externally (e.g. smoke harness).
		if disk := a.readVersionDisk(name); disk != "" {
			a.mu.Lock()
			a.versions[name] = disk
			a.mu.Unlock()
			return disk
		}
	}
	return v
}

func (a *app) agentsLocked() []object {
	out := make([]object, 0, len(names))
	for _, name := range names {
		v := a.versions[name]
		if v == "" {
			v = a.readVersionDisk(name)
			if v != "" {
				a.versions[name] = v
			}
		}
		out = append(out, object{"name": name, "version": v, "installing": a.installing[name], "loggingIn": a.logins[name] != nil})
	}
	return out
}

func (a *app) command(ctx context.Context, name string, extraArgs ...string) (*exec.Cmd, error) {
	dir := a.dir(name)
	if !known(name) || a.version(name) == "" {
		if name == antigravityID {
			name = "Antigravity"
		}
		return nil, fmt.Errorf("请先在「设置」中安装 %s", name)
	}
	return adapterCommand(ctx, dir, name, extraArgs...)
}

func (a *app) manage(ctx context.Context, name, path string) error {
	if !known(name) {
		return errors.New("不支持该 Agent")
	}
	dir := a.dir(name)
	a.mu.Lock()
	if a.installing[name] || a.logins[name] != nil {
		a.mu.Unlock()
		return errors.New("正在安装或登录，请稍后再试")
	}
	if path == "/agents/login" {
		return a.loginLocked(ctx, name)
	}

	for _, s := range a.sessions {
		if s.agent == name && s.busy {
			a.mu.Unlock()
			return errors.New("请先暂停正在运行的目标")
		}
	}
	var stopped []<-chan struct{}
	for id, s := range a.sessions {
		if s.agent == name {
			if s.done != nil {
				stopped = append(stopped, s.done)
			}
			s.stop()
			delete(a.sessions, id)
		}
	}
	a.installing[name] = true
	delete(a.optionCache, name)
	a.mu.Unlock()
	a.notify()

	if len(stopped) > 0 {
		deadline := time.NewTimer(2 * time.Second)
		defer deadline.Stop()
	wait:
		for _, ch := range stopped {
			select {
			case <-ch:
			case <-deadline.C:
				break wait
			}
		}
	}

	defer func() {
		v := a.readVersionDisk(name)
		a.mu.Lock()
		a.versions[name] = v
		delete(a.installing, name)
		delete(a.optionCache, name)
		a.mu.Unlock()
		a.notify()
	}()
	if path == "/agents/remove" {
		return os.RemoveAll(dir)
	}
	parent := filepath.Dir(dir)
	if err := os.MkdirAll(parent, 0700); err != nil {
		return err
	}
	stage, err := os.MkdirTemp(parent, ".download-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	var version string
	switch name {
	case antigravityID:
		version, err = installAntigravity(ctx, stage)
	case opencodeID:
		version, err = installOpenCode(ctx, stage)
	default:
		version, err = installNPM(ctx, stage, name)
	}
	if err != nil {
		return err
	}
	if err = validateInstall(ctx, stage, name); err != nil {
		return fmt.Errorf("新版本未通过检查，未替换现有安装：%w", err)
	}
	if err = os.WriteFile(filepath.Join(stage, "version"), []byte(version), 0600); err != nil {
		return err
	}
	old := stage + ".previous"
	if err = os.Rename(dir, old); err != nil && !os.IsNotExist(err) {
		return err
	}
	if err = os.Rename(stage, dir); err != nil {
		_ = os.Rename(old, dir)
		return err
	}
	return os.RemoveAll(old)
}

func installNPM(ctx context.Context, stage, name string) (string, error) {
	pkg := "@agentclientprotocol/" + adapter(name)
	cmd := exec.CommandContext(ctx, "one", "mise", "exec", "node@24.21.0", "--", "npm", "install", "--prefix", stage, "--save-exact", "--include=optional", "--ignore-scripts", "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org", pkg+"@latest")
	cmd.Dir = stage
	isolate(cmd)
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("安装 %s 失败，请检查 One CLI 和 npm 网络连接：%w", pkg, err)
	}
	cmd = exec.CommandContext(ctx, "one", "mise", "exec", "node@24.21.0", "--", "node", "-p", "process.execPath")
	cmd.Dir = stage
	isolate(cmd)
	node, err := cmd.Output()
	if err != nil {
		return "", err
	}
	if err = os.WriteFile(filepath.Join(stage, "node"), node, 0600); err != nil {
		return "", err
	}
	var meta struct{ Version string }
	data, err := os.ReadFile(filepath.Join(stage, "node_modules", pkg, "package.json"))
	if err != nil {
		return "", err
	}
	err = json.Unmarshal(data, &meta)
	return meta.Version, err
}

var downloadClient = &http.Client{
	Timeout: 10 * time.Minute,
	Transport: func() *http.Transport {
		t := http.DefaultTransport.(*http.Transport).Clone()
		t.ResponseHeaderTimeout = 30 * time.Second
		return t
	}(),
}

func download(ctx context.Context, url string) (io.ReadCloser, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", url, nil)
	if err != nil {
		return nil, err
	}
	res, err := downloadClient.Do(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode != 200 {
		res.Body.Close()
		return nil, errors.New(res.Status)
	}
	return res.Body, nil
}

func installAntigravity(ctx context.Context, stage string) (string, error) {
	var manifest struct {
		ID, Version  string
		Distribution struct {
			Binary map[string]struct {
				Archive, SHA256, Cmd string
				Args                 []string
			}
		}
	}
	body, err := download(ctx, "https://raw.githubusercontent.com/agentclientprotocol/registry/main/antigravity-acp/agent.json")
	if err != nil {
		return "", err
	}
	defer body.Close()
	if err = json.NewDecoder(body).Decode(&manifest); err != nil {
		return "", err
	}
	arch := map[string]string{"arm64": "aarch64", "amd64": "x86_64"}[runtime.GOARCH]
	item := manifest.Distribution.Binary[runtime.GOOS+"-"+arch]
	command := "./" + antigravityBinary
	if runtime.GOOS == "windows" {
		command = "./cli_windows_" + map[string]string{"amd64": "x64", "arm64": "arm64"}[runtime.GOARCH] + ".exe"
	}
	if manifest.ID != "antigravity-acp" || manifest.Version == "" ||
		!strings.HasPrefix(item.Archive, "https://storage.googleapis.com/antigravity-public/antigravity-cli/") ||
		item.Cmd != command || !slices.Equal(item.Args, antigravityArgs) {
		return "", errors.New("当前平台没有符合 Antigravity 原生 ACP 启动要求的安装包")
	}
	data, err := download(ctx, item.Archive)
	if err != nil {
		return "", err
	}
	defer data.Close()
	f, err := os.CreateTemp(stage, "archive")
	if err != nil {
		return "", err
	}
	archive := f.Name()
	defer os.Remove(archive)
	defer f.Close()
	sum := sha256.New()
	if _, err = io.Copy(io.MultiWriter(f, sum), io.LimitReader(data, 1<<30)); err != nil {
		return "", err
	}
	if fmt.Sprintf("%x", sum.Sum(nil)) != item.SHA256 {
		return "", errors.New("Antigravity 安装包校验失败")
	}
	if runtime.GOOS == "windows" {
		// Windows distributes the checksum-verified executable directly.
		if err = f.Close(); err != nil {
			return "", err
		}
		return manifest.Version, os.Rename(archive, filepath.Join(stage, antigravityBinary+".exe"))
	}
	if _, err = f.Seek(0, 0); err != nil {
		return "", err
	}
	z, err := gzip.NewReader(f)
	if err != nil {
		return "", err
	}
	defer z.Close()
	t := tar.NewReader(z)
	for {
		h, err := t.Next()
		if errors.Is(err, io.EOF) {
			return "", errors.New("Antigravity 安装包校验失败")
		}
		if err != nil {
			return "", err
		}
		if filepath.Base(h.Name) != antigravityBinary || h.Typeflag != tar.TypeReg {
			continue
		}
		out, err := os.OpenFile(filepath.Join(stage, antigravityBinary), os.O_CREATE|os.O_WRONLY, 0700)
		if err != nil {
			return "", err
		}
		_, err = io.Copy(out, io.LimitReader(t, 512<<20))
		closeErr := out.Close()
		if err != nil {
			return "", err
		}
		return manifest.Version, closeErr
	}
}

func installOpenCode(ctx context.Context, stage string) (string, error) {
	var manifest struct {
		ID, Version  string
		Distribution struct {
			Binary map[string]struct {
				Archive, SHA256, Cmd string
				Args                 []string
			}
		}
	}
	body, err := download(ctx, "https://raw.githubusercontent.com/agentclientprotocol/registry/main/opencode/agent.json")
	if err != nil {
		return "", err
	}
	defer body.Close()
	if err = json.NewDecoder(body).Decode(&manifest); err != nil {
		return "", err
	}
	arch := map[string]string{"arm64": "aarch64", "amd64": "x86_64"}[runtime.GOARCH]
	item := manifest.Distribution.Binary[runtime.GOOS+"-"+arch]
	targetBin := opencodeBinary
	if runtime.GOOS == "windows" {
		targetBin += ".exe"
	}
	command := "./" + targetBin
	if manifest.ID != "opencode" || manifest.Version == "" ||
		!strings.HasPrefix(item.Archive, "https://github.com/anomalyco/opencode/releases/download/") ||
		item.SHA256 == "" || item.Cmd != command || !slices.Equal(item.Args, opencodeArgs) {
		return "", errors.New("当前平台没有符合 OpenCode 原生 ACP 启动要求的安装包")
	}
	data, err := download(ctx, item.Archive)
	if err != nil {
		return "", err
	}
	defer data.Close()
	f, err := os.CreateTemp(stage, "archive")
	if err != nil {
		return "", err
	}
	archive := f.Name()
	defer os.Remove(archive)
	defer f.Close()
	sum := sha256.New()
	if _, err = io.Copy(io.MultiWriter(f, sum), io.LimitReader(data, 1<<30)); err != nil {
		return "", err
	}
	if fmt.Sprintf("%x", sum.Sum(nil)) != item.SHA256 {
		return "", errors.New("OpenCode 安装包校验失败")
	}
	dest := filepath.Join(stage, targetBin)
	if strings.HasSuffix(item.Archive, ".zip") {
		info, err := f.Stat()
		if err != nil {
			return "", err
		}
		zr, err := zip.NewReader(f, info.Size())
		if err != nil {
			return "", err
		}
		for _, zf := range zr.File {
			if zf.FileInfo().IsDir() || filepath.Base(zf.Name) != targetBin {
				continue
			}
			rc, err := zf.Open()
			if err != nil {
				return "", err
			}
			out, err := os.OpenFile(dest, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0700)
			if err != nil {
				rc.Close()
				return "", err
			}
			_, copyErr := io.Copy(out, io.LimitReader(rc, 512<<20))
			closeOut := out.Close()
			closeIn := rc.Close()
			if copyErr != nil {
				return "", copyErr
			}
			if closeOut != nil {
				return "", closeOut
			}
			return manifest.Version, closeIn
		}
		return "", errors.New("OpenCode 安装包校验失败")
	}
	if _, err = f.Seek(0, 0); err != nil {
		return "", err
	}
	z, err := gzip.NewReader(f)
	if err != nil {
		return "", err
	}
	defer z.Close()
	t := tar.NewReader(z)
	for {
		h, err := t.Next()
		if errors.Is(err, io.EOF) {
			return "", errors.New("OpenCode 安装包校验失败")
		}
		if err != nil {
			return "", err
		}
		if filepath.Base(h.Name) != targetBin || h.Typeflag != tar.TypeReg {
			continue
		}
		out, err := os.OpenFile(dest, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0700)
		if err != nil {
			return "", err
		}
		_, err = io.Copy(out, io.LimitReader(t, 512<<20))
		closeErr := out.Close()
		if err != nil {
			return "", err
		}
		return manifest.Version, closeErr
	}
}
