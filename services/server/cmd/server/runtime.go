package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	acp "github.com/coder/acp-go-sdk"
)

// Resolve only packages under this installation. Never fall back to PATH or
// an inherited user override for either authentication or execution.
func cliPath(dir, name string) (string, error) {
	osName := runtime.GOOS
	if osName == "windows" {
		osName = "win32"
	}
	platform := osName + "-" + map[string]string{"amd64": "x64", "arm64": "arm64"}[runtime.GOARCH]
	modules := filepath.Join(dir, "node_modules")
	var path string
	switch name {
	case "Codex":
		if home := os.Getenv("CODEX_HOME"); home != "" {
			if info, err := os.Stat(home); err != nil || !info.IsDir() || !filepath.IsAbs(home) {
				return "", errors.New("CODEX_HOME 需要指向已存在的绝对目录，请检查配置")
			}
		}
		vendor := filepath.Join(modules, "@openai", "codex-"+platform, "vendor")
		entries, err := os.ReadDir(vendor)
		if err == nil && len(entries) == 1 {
			path = filepath.Join(vendor, entries[0].Name(), "bin", "codex")
		}
	case "Claude":
		path = filepath.Join(modules, "@anthropic-ai", "claude-agent-sdk-"+platform, "claude")
	case antigravityID:
		path = filepath.Join(dir, antigravityBinary)
	case cursorID:
		if runtime.GOOS == "windows" {
			path = filepath.Join(dir, "dist-package", cursorBinary+".cmd")
		} else {
			path = filepath.Join(dir, "dist-package", cursorBinary)
		}
	case opencodeID:
		path = filepath.Join(dir, opencodeBinary)
	}
	if path != "" && runtime.GOOS == "windows" && name != cursorID {
		path += ".exe"
	}
	file, err := os.Stat(path)
	if err != nil || !file.Mode().IsRegular() || (runtime.GOOS != "windows" && file.Mode().Perm()&0111 == 0) {
		return "", errors.New("找不到受管 CLI，请在设置中重新安装")
	}
	return path, nil
}

func managedEnv(name, bin string) []string {
	env := os.Environ()
	switch name {
	case "Codex":
		return append(env, "CODEX_PATH="+bin)
	case "Claude":
		return append(env, "CLAUDE_CODE_EXECUTABLE="+bin, "DISABLE_AUTOUPDATER=1")
	default:
		return append(env, "AGY_CLI_DISABLE_AUTO_UPDATE=true")
	}
}

func cliCommand(ctx context.Context, dir, name string, args ...string) (*exec.Cmd, error) {
	bin, err := cliPath(dir, name)
	if err != nil {
		return nil, err
	}
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Dir = dir
	cmd.Env = managedEnv(name, bin)
	isolate(cmd)
	return cmd, nil
}

func adapterCommand(ctx context.Context, dir, name string, extraArgs ...string) (*exec.Cmd, error) {
	if name == antigravityID {
		args := append(append([]string(nil), antigravityArgs...), extraArgs...)
		return cliCommand(ctx, dir, name, args...)
	}
	if name == cursorID {
		args := append(append([]string(nil), extraArgs...), cursorArgs...)
		return cliCommand(ctx, dir, name, args...)
	}
	if name == opencodeID {
		args := append(append([]string(nil), opencodeArgs...), extraArgs...)
		return cliCommand(ctx, dir, name, args...)
	}
	bin, err := cliPath(dir, name)
	if err != nil {
		return nil, err
	}
	runtimePath, err := os.ReadFile(filepath.Join(dir, "node"))
	node := strings.TrimSpace(string(runtimePath))
	if err != nil || !filepath.IsAbs(node) {
		return nil, errors.New("缺少受管 Node 运行环境，请重新安装")
	}
	cmd := exec.CommandContext(ctx, node, filepath.Join(dir, "node_modules", "@agentclientprotocol", adapter(name), "dist", "index.js"))
	cmd.Env = append(managedEnv(name, bin), "PATH="+filepath.Dir(node)+string(os.PathListSeparator)+os.Getenv("PATH"))
	cmd.Dir = dir
	return cmd, nil
}

var versionPattern = regexp.MustCompile(`(?:\b|v)([0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?)`)

func cliVersion(ctx context.Context, dir, name string) (string, error) {
	cmd, err := cliCommand(ctx, dir, name, "--version")
	if err != nil {
		return "", err
	}
	output, err := cmd.Output()
	var version string
	if m := versionPattern.FindStringSubmatch(string(output)); len(m) > 1 {
		version = m[1]
	}
	if err != nil || version == "" {
		return "", errors.New("无法读取 CLI 版本，请重新安装")
	}
	return version, nil
}

// Probe the staged pair before swapping directories. No session or prompt.
func validateInstall(parent context.Context, dir, name string) error {
	ctx, cancel := context.WithTimeout(parent, 45*time.Second)
	defer cancel()
	if _, err := cliVersion(ctx, dir, name); err != nil {
		return err
	}
	cmd, err := adapterCommand(ctx, dir, name)
	if err != nil {
		return err
	}
	in, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	wait, err := startGroup(cmd)
	if err != nil {
		return errors.New("无法启动 ACP 服务")
	}
	defer func() { cancel(); wait() }()
	probe := &session{a: &app{changed: make(chan struct{})}, ctx: ctx}
	conn := acp.NewClientSideConnection(probe, in, out)
	result, err := conn.Initialize(ctx, acp.InitializeRequest{ProtocolVersion: acp.ProtocolVersionNumber})
	if err != nil || result.ProtocolVersion != acp.ProtocolVersionNumber {
		return errors.New("ACP 初始化失败，请检查版本兼容性")
	}
	return nil
}
