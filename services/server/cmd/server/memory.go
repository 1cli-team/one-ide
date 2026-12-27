package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const localModels = runtime.GOOS != "windows"

// All goal sessions use one owner of the MemoryH directory. No model
// credentials or directory handles are passed to ACP adapters.
type memoryService struct {
	dir, bin string
	db       *sql.DB
	ctx      context.Context
	stop     context.CancelFunc
	active   atomic.Pointer[memorySettings]
	stage    atomic.Pointer[string]
	saving   sync.Mutex
	reqSem   chan struct{}
	worker   *memoryWorker
}
type modelConfig struct {
	Source    string `json:"source"`
	URL       string `json:"url"`
	Model     string `json:"model"`
	Dialect   string `json:"dialect,omitempty"`
	Dimension int    `json:"dimension,omitempty"`
	Key       string `json:"key,omitempty"`
	HasKey    bool   `json:"hasKey,omitempty"`
	Clear     bool   `json:"clear,omitempty"`
}
type memoryConfig struct {
	Enabled bool        `json:"enabled"`
	Mode    string      `json:"mode"`
	Embed   modelConfig `json:"embed"`
	Rank    modelConfig `json:"rank"`
	LLM     modelConfig `json:"llm"`
}
type memorySettings struct {
	memoryConfig
	Store  string
	Secret string
}

func (m *memoryService) init(a *app, bin string) error {
	m.ctx, m.stop = context.WithCancel(context.Background())
	m.dir, m.bin, m.db = filepath.Join(a.home, "memoryh"), filepath.Dir(bin), a.db
	m.reqSem = make(chan struct{}, 1)
	local := modelConfig{Source: "local"}
	cfg := memorySettings{memoryConfig: memoryConfig{Mode: "full", Embed: local, Rank: local, LLM: local}}
	cfg.Embed.Dimension = 1024
	cfg.Rank.Dialect = "rerank_score"
	if !localModels {
		cfg.Mode = "basic"
		for _, model := range cfg.models() {
			model.Source = "api"
		}
	}
	var raw []byte
	err := m.db.QueryRow("SELECT config FROM memory_settings WHERE id=1").Scan(&raw)
	if err == nil {
		if err = json.Unmarshal(raw, &cfg); err != nil {
			return err
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	m.active.Store(&cfg)
	return nil
}

func (m *memoryService) lockRequests(ctx context.Context) error {
	select {
	case m.reqSem <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (m *memoryService) unlockRequests() { <-m.reqSem }

func (m *memoryService) close() {
	m.stop()
	m.saving.Lock()
	defer m.saving.Unlock()
	m.reqSem <- struct{}{}
	defer m.unlockRequests()
	m.release()
}
func (m *memoryService) release() {
	if m.worker != nil {
		m.worker.close()
		m.worker = nil
	}
}
func (m *memoryService) progress(s string) { m.stage.Store(&s) }
func (m *memoryService) status() object {
	s := m.active.Load()
	return object{"config": s.memoryConfig, "stage": m.stage.Load(), "hasData": s.Store != "", "localModels": localModels}
}
func (c memoryConfig) space() string {
	if c.Mode == "basic" {
		return "store"
	}
	if c.Embed.Source == "local" {
		return "qwen-local-q8"
	}
	return fmt.Sprintf("api-%x", sha256.Sum256([]byte(fmt.Sprintf("%s\n%s\n%d", c.Embed.URL, c.Embed.Model, c.Embed.Dimension))))
}
func (c *memoryConfig) models() []*modelConfig { return []*modelConfig{&c.Embed, &c.Rank, &c.LLM} }
func validModelURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || u.Fragment != "" {
		return false
	}
	if u.Scheme == "https" {
		return true
	}
	if u.Scheme != "http" {
		return false
	}
	host := strings.ToLower(u.Hostname())
	if host == "localhost" || strings.HasSuffix(host, ".local") {
		return true
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		return ip.IsLoopback() || ip.IsPrivate() || overlay.Contains(ip)
	}
	return false
}
func (c *memoryConfig) validate() error {
	if c.Mode != "basic" && c.Mode != "full" {
		return errors.New("无效记忆模式")
	}
	for _, v := range c.models() {
		if !localModels && c.Enabled && c.Mode == "full" && v.Source == "local" {
			return errors.New("未安装本地推理组件")
		}
		if v.Source != "local" && v.Source != "api" {
			return errors.New("无效模型来源")
		}
		v.URL = strings.TrimRight(strings.TrimSpace(v.URL), "/")
		v.Model = strings.TrimSpace(v.Model)
		if len(v.Key) > 4096 || strings.ContainsAny(v.Key+v.Model, "\x00\r\n") {
			return errors.New("无效模型配置")
		}
		if c.Enabled && c.Mode == "full" && v.Source == "api" && (!validModelURL(v.URL) || v.Model == "") {
			return errors.New("请填写模型名称和 HTTPS 地址，本机可使用 HTTP")
		}
	}
	if c.Mode == "full" && c.Enabled {
		if c.Embed.Source == "api" && (c.Embed.Dimension <= 0 || c.Embed.Dimension > 65536) {
			return errors.New("请检查向量维度")
		}
		if c.Rank.Source == "api" && c.Rank.Dialect != "rerank_score" && c.Rank.Dialect != "vllm_completions" && c.Rank.Dialect != "sglang" {
			return errors.New("无效重排接口")
		}
	}
	return nil
}

type memoryKeys [3]string

func (s memorySettings) keys() (keys memoryKeys, err error) {
	if s.Secret == "" {
		return
	}
	raw, err := memorySecret(s.Secret, nil, false)
	if err == nil {
		err = json.Unmarshal(raw, &keys)
	}
	return
}

// Large model downloads and reindexing can outlast the WebView's idle
// timeout. Leading JSON whitespace keeps the response open and cancellable.
// After the first flush an error must travel in the response body.
func (m *memoryService) applySettings(w http.ResponseWriter, r *http.Request, c memoryConfig) {
	w.Header().Set("Content-Type", "application/json")
	done := make(chan error, 1)
	go func() { done <- m.configure(r.Context(), c) }()
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	started := false
	for {
		select {
		case err := <-done:
			if err != nil {
				if !started {
					w.WriteHeader(http.StatusBadRequest)
				}
				_ = json.NewEncoder(w).Encode(object{"error": err.Error()})
			} else {
				_ = json.NewEncoder(w).Encode(m.status())
			}
			return
		case <-ticker.C:
			started = true
			if _, err := w.Write([]byte("\n")); err != nil {
				return
			}
			w.(http.Flusher).Flush()
		case <-r.Context().Done():
			return
		}
	}
}

func (m *memoryService) configure(parent context.Context, c memoryConfig) error {
	if !m.saving.TryLock() {
		return errors.New("记忆设置正在应用中")
	}
	defer m.saving.Unlock()
	defer m.stage.Store(nil)
	old := *m.active.Load()
	if !c.Enabled || c.Mode == "basic" {
		// Basic mode never needs to read, write or validate API credentials.
		enabled := c.Enabled
		c = old.memoryConfig
		c.Enabled = enabled
		if enabled {
			c.Mode = "basic"
		}
	}
	if err := c.validate(); err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	defer context.AfterFunc(m.ctx, cancel)()
	next := memorySettings{memoryConfig: c, Secret: old.Secret, Store: old.Store}
	var keys memoryKeys
	if c.Enabled && c.Mode == "full" {
		var err error
		keys, err = old.keys()
		if err != nil {
			return err
		}
		previous := keys
		for i, v := range next.models() {
			if v.Clear || v.URL != old.models()[i].URL {
				keys[i] = ""
			}
			if v.Key != "" {
				keys[i] = v.Key
			}
			v.HasKey = keys[i] != ""
			v.Clear = false
			v.Key = ""
		}
		if keys != previous {
			next.Secret = ""
			if keys != (memoryKeys{}) {
				next.Secret = rand.Text()
				buf, _ := json.Marshal(keys)
				if _, err = memorySecret(next.Secret, buf, false); err != nil {
					return err
				}
				defer func() {
					if m.active.Load() != &next {
						memorySecret(next.Secret, nil, true)
					}
				}()
			}
		}
	}
	if c.Enabled {
		if err := os.MkdirAll(m.dir, 0700); err != nil {
			return err
		}
		if c.Mode == "full" {
			if err := m.prepare(ctx, next.memoryConfig); err != nil {
				return err
			}
		}
	}
	// Finish downloads before pausing the old service. A failed switch leaves
	// the old pointer and database untouched and it reopens on the next call.
	m.progress("starting")
	if err := m.lockRequests(ctx); err != nil {
		return err
	}
	defer m.unlockRequests()
	if err := ctx.Err(); err != nil {
		return err
	}
	m.release()
	if c.Enabled {
		migrate := old.Store != "" && old.space() != next.space()
		if migrate || old.Store == "" {
			next.Store = "store-" + rand.Text()
			defer func() {
				if m.active.Load() != &next {
					os.RemoveAll(filepath.Join(m.dir, next.Store))
				}
			}()
		}
		var from string
		if migrate {
			from = filepath.Join(m.dir, old.Store)
			m.progress("indexing")
		}
		worker, err := m.open(ctx, next, keys, from)
		if err != nil {
			return err
		}
		m.worker = worker
		defer func() {
			if m.active.Load() != &next {
				m.release()
			}
		}()
	}
	raw, err := json.Marshal(next)
	if err != nil {
		return err
	}
	if _, err = m.db.ExecContext(ctx, "INSERT OR REPLACE INTO memory_settings(id,config) VALUES(1,?)", raw); err != nil {
		return err
	}
	m.active.Store(&next)
	if old.Store != "" && old.Store != next.Store {
		_ = os.RemoveAll(filepath.Join(m.dir, old.Store))
	}
	if old.Secret != "" && old.Secret != next.Secret {
		memorySecret(old.Secret, nil, true)
	}
	return nil
}

// Forward the unmodified upstream protocol including tool schemas and instructions.
// Only active ACP goals can use this endpoint, never the desktop or phone token.
func (a *app) memoryMCP(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	var allowed bool
	for _, s := range a.sessions {
		if s.memory && r.Header.Get("Authorization") == "Bearer "+s.key {
			allowed = true
			break
		}
	}
	a.mu.Unlock()
	if !allowed {
		http.Error(w, "unauthorized", 403)
		return
	}
	var raw json.RawMessage
	var msg struct {
		ID     json.RawMessage
		Method string
	}
	if json.NewDecoder(r.Body).Decode(&raw) != nil || json.Unmarshal(raw, &msg) != nil {
		http.Error(w, "invalid request", 400)
		return
	}
	if isNotificationID(msg.ID) {
		w.WriteHeader(204)
		return
	}
	if msg.Method == "server/discover" {
		_ = json.NewEncoder(w).Encode(object{"jsonrpc": "2.0", "id": msg.ID, "error": object{"code": -32601, "message": "Unknown method"}})
		return
	}
	m := &a.memory
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Minute)
	defer cancel()
	reply, err := m.request(ctx, raw)
	if err != nil {
		_ = json.NewEncoder(w).Encode(object{"jsonrpc": "2.0", "id": msg.ID, "error": object{"code": -32000, "message": err.Error()}})
		return
	}
	_, _ = w.Write(append(reply, '\n'))
}

func (m *memoryService) request(ctx context.Context, raw json.RawMessage) (json.RawMessage, error) {
	if err := m.lockRequests(ctx); err != nil {
		return nil, err
	}
	defer m.unlockRequests()
	cfg := m.active.Load()
	if !cfg.Enabled {
		return nil, errors.New("MemoryH disabled")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if m.worker != nil && m.worker.dead.Load() {
		m.release()
	}
	if m.worker == nil {
		var keys memoryKeys
		var err error
		if cfg.Mode == "full" && (cfg.Embed.Source == "api" || cfg.Rank.Source == "api" || cfg.LLM.Source == "api") {
			keys, err = cfg.keys()
			if err != nil {
				return nil, err
			}
		}
		m.worker, err = m.open(ctx, *cfg, keys, "")
		if err != nil {
			return nil, err
		}
	}
	reply, err := m.worker.exchange(ctx, raw)
	if err != nil {
		m.release()
	}
	return reply, err
}
