package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"sync/atomic"
	"time"
)

type memoryWorker struct {
	cancel    context.CancelFunc
	input     io.WriteCloser
	stdout    *os.File
	output    *json.Decoder
	processes []<-chan struct{}
	env       []string
	dead      atomic.Bool
}

func (w *memoryWorker) close() {
	if w.input != nil {
		w.input.Close()
	}
	w.cancel()
	for _, done := range w.processes {
		<-done
	}
	if w.stdout != nil {
		w.stdout.Close()
		w.stdout = nil
	}
}
func (w *memoryWorker) start(cmd *exec.Cmd) (<-chan struct{}, error) {
	wait, err := startGroup(cmd)
	if err != nil {
		return nil, err
	}
	done := make(chan struct{})
	w.processes = append(w.processes, done)
	go func() {
		_ = wait()
		w.dead.Store(true)
		close(done)
		w.cancel()
	}()
	return done, nil
}
func (w *memoryWorker) exchange(ctx context.Context, raw json.RawMessage) (json.RawMessage, error) {
	// The upstream stdio protocol is sequential. A timeout must retire the
	// process so a delayed response can never be delivered to another goal.
	stop := context.AfterFunc(ctx, w.cancel)
	defer stop()
	var reply json.RawMessage
	if err := json.NewEncoder(w.input).Encode(raw); err != nil {
		log.Print("MemoryH 写入失败: ", err)
		return nil, errors.New("MemoryH 服务未响应，请检查模型配置")
	}
	if err := w.output.Decode(&reply); err != nil {
		log.Print("MemoryH 读取失败: ", err)
		return nil, errors.New("MemoryH 服务未响应，请检查模型配置")
	}
	return reply, nil
}

func memoryBaseEnv() []string {
	env := []string{"HOME=" + os.Getenv("HOME"), "TMPDIR=" + os.TempDir(), "PATH=/usr/bin:/bin"}
	if runtime.GOOS == "windows" {
		env = []string{"USERPROFILE=" + os.Getenv("USERPROFILE"), "TEMP=" + os.TempDir(),
			"TMP=" + os.TempDir(), "PATH=" + filepath.Join(os.Getenv("SystemRoot"), "System32")}
	}
	for _, key := range []string{
		"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
		"http_proxy", "https_proxy", "all_proxy", "no_proxy",
		"SSL_CERT_FILE", "SSL_CERT_DIR",
	} {
		if val := os.Getenv(key); val != "" {
			env = append(env, key+"="+val)
		}
	}
	return env
}

func (m *memoryService) open(ctx context.Context, c memorySettings, keys memoryKeys, from string) (*memoryWorker, error) {
	lifetime, cancel := context.WithCancel(m.ctx)
	w := &memoryWorker{cancel: cancel, env: memoryBaseEnv()}
	stop := context.AfterFunc(ctx, cancel)
	defer stop()
	ok := false
	defer func() {
		if !ok {
			w.close()
		}
	}()
	needLocalLLM := false
	root := filepath.Join(m.dir, "models")
	if c.Mode == "full" {
		if c.Rank.Source == "local" || c.Embed.Source == "local" {
			if err := m.linkWorker(root); err != nil {
				return nil, err
			}
		}
		rankDir := "yuanbao"
		if c.Rank.Source == "api" && c.Rank.Dialect == "rerank_score" {
			rankDir = "remote-rank"
		}
		w.env = append(w.env, "MEMORYH_ENCODER_DIR="+filepath.Join(root, "qwen"), "MEMORYH_RERANKER_DIR="+filepath.Join(root, rankDir))
		for i, v := range c.models() {
			role := []string{"EMBED", "RERANK", "LLM"}[i]
			if v.Source == "local" {
				switch i {
				case 0:
					w.env = append(w.env, "MEMORYH_ENCODER_GGML_DIR="+root)
				case 1:
					w.env = append(w.env, "MEMORYH_RERANKER_GGML_DIR="+root)
				case 2:
					needLocalLLM = true
				}
				continue
			}
			prefix := "MEMORYH_" + role + "_"
			w.env = append(w.env, prefix+"BASE_URL="+v.URL, prefix+"MODEL="+v.Model)
			if keys[i] != "" {
				w.env = append(w.env, prefix+"API_KEY="+keys[i])
			}
			if i == 0 {
				w.env = append(w.env, prefix+"DIMENSION="+strconv.Itoa(v.Dimension), prefix+"SPACE="+c.space())
			}
			if i == 1 {
				w.env = append(w.env, prefix+"DIALECT="+v.Dialect)
			}
		}
	}
	path := filepath.Join(m.dir, c.Store)
	if from != "" {
		cmd := exec.CommandContext(lifetime, filepath.Join(m.bin, "memoryh-migrate"), from, path)
		isolate(cmd)
		cmd.Env = append(append([]string(nil), w.env...), "MEMORYH_DERIVED_VIEWS=0")
		if out, err := cmd.CombinedOutput(); err != nil {
			if msg := truncateRunes(string(out), 240); msg != "" {
				log.Print("memoryh-migrate 失败: ", msg)
			}
			return nil, errors.New("无法迁移记忆，请检查模型和连接。原库已保留。")
		}
	}
	if needLocalLLM {
		if err := w.generator(lifetime, m.bin, root); err != nil {
			return nil, err
		}
	}
	cmd := exec.CommandContext(lifetime, filepath.Join(m.bin, "memoryh-mcp"), "--dir", path, "--namespace", "personal")
	cmd.Env = w.env
	var err error
	if w.input, err = cmd.StdinPipe(); err != nil {
		return nil, err
	}
	readPipe, writePipe, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	cmd.Stdout = writePipe
	w.stdout = readPipe
	w.output = json.NewDecoder(readPipe)
	if _, err = w.start(cmd); err != nil {
		writePipe.Close()
		return nil, errors.New("无法启动 MemoryH，请重新构建或安装 One IDE")
	}
	writePipe.Close()
	check, end := context.WithTimeout(ctx, 90*time.Second)
	defer end()
	reply, err := w.exchange(check, json.RawMessage(`{"jsonrpc":"2.0","id":0,"method":"tools/call","params":{"name":"memory_audit","arguments":{}}}`))
	if err != nil {
		return nil, err
	}
	var health struct {
		Result struct {
			IsError           bool
			StructuredContent *struct {
				ReadOnly bool `json:"read_only"`
			}
		}
	}
	if json.Unmarshal(reply, &health) != nil || health.Result.IsError || health.Result.StructuredContent == nil || health.Result.StructuredContent.ReadOnly {
		return nil, errors.New("记忆库不可写，请检查配置")
	}
	ok = true
	return w, nil
}

func (w *memoryWorker) generator(ctx context.Context, bin, root string) error {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	addr := ln.Addr().String()
	port := strconv.Itoa(ln.Addr().(*net.TCPAddr).Port)
	ln.Close()
	key := rand.Text() + rand.Text()
	cmd := exec.CommandContext(ctx, filepath.Join(bin, "llama-server"), "-m", filepath.Join(root, genFile), "-a", "memoryh-qwen3.5-2b", "--host", "127.0.0.1", "--port", port, "-ngl", "99", "-fa", "on", "-t", "2", "-tb", "2", "-np", "4", "-c", "16384", "--reasoning", "off", "--cache-prompt", "--cache-ram", "512", "--no-webui")
	cmd.Env = []string{"LLAMA_API_KEY=" + key, "HOME=" + os.Getenv("HOME"), "TMPDIR=" + os.TempDir()}
	done, err := w.start(cmd)
	if err != nil {
		return errors.New("无法启动本地生成模型")
	}
	wait, end := context.WithTimeout(ctx, 90*time.Second)
	defer end()
	client := http.Client{Timeout: time.Second}
	for {
		select {
		case <-done:
			return errors.New("本地生成模型已停止")
		case <-wait.Done():
			return errors.New("本地生成模型启动超时")
		case <-time.After(300 * time.Millisecond):
			req, _ := http.NewRequestWithContext(wait, "GET", "http://"+addr+"/health", nil)
			res, e := client.Do(req)
			if e != nil {
				continue
			}
			res.Body.Close()
			if res.StatusCode == 200 {
				w.env = append(w.env, "MEMORYH_LLM_BASE_URL=http://"+addr+"/v1", "MEMORYH_LLM_DIALECT=llama_cpp", "MEMORYH_LLM_MODEL=memoryh-qwen3.5-2b", "MEMORYH_LLM_API_KEY="+key)
				return nil
			}
		}
	}
}
