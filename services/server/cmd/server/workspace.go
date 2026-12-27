package main

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

func (a *app) projectDir(id string) (string, error) {
	var dir string
	if err := a.db.QueryRow("SELECT path FROM projects WHERE id=?", id).Scan(&dir); err != nil {
		return "", errors.New("项目不存在")
	}
	actual, err := filepath.EvalSymlinks(dir)
	if err != nil || actual != dir {
		return "", errors.New("项目目录已移动，请重新打开")
	}
	return dir, nil
}

// Read only the expanded directory. Root prevents following links outside the project.
func (a *app) tree(id, path string) (any, error) {
	dir, err := a.projectDir(id)
	if err != nil {
		return nil, err
	}
	if path == "" {
		path = "."
	}
	if !filepath.IsLocal(path) {
		return nil, errors.New("无效目录")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	info, err := root.Lstat(path)
	if err != nil || !info.IsDir() {
		return nil, errors.New("目录不可用")
	}
	entries, err := fs.ReadDir(root.FS(), filepath.ToSlash(path))
	if err != nil {
		return nil, err
	}
	slices.SortStableFunc(entries, func(x, y os.DirEntry) int {
		if x.IsDir() == y.IsDir() {
			return 0
		}
		if x.IsDir() {
			return -1
		}
		return 1
	})
	files := make([]object, 0, len(entries))
	for _, e := range entries {
		files = append(files, object{"name": e.Name(), "folder": e.IsDir(), "link": e.Type()&os.ModeSymlink != 0})
	}
	return files, nil
}

var ignoredSearchDirs = map[string]bool{
	".git":         true,
	"node_modules": true,
	".next":        true,
	".nuxt":        true,
	"dist":         true,
	"build":        true,
	"target":       true,
	".build":       true,
	".venv":        true,
	"venv":         true,
	"__pycache__":  true,
	".turbo":       true,
	".cache":       true,
	"Pods":         true,
	"DerivedData":  true,
	".one":         true,
}

type searchEntry struct {
	path      string
	name      string
	dir       string
	lowerName string
	lowerPath string
	folder    bool
	hidden    bool
}

type searchIndex struct {
	entries   []searchEntry
	truncated bool
	expires   time.Time
}

var (
	searchCacheMu sync.Mutex
	searchCache   = map[string]searchIndex{}
)

func loadSearchIndex(ctx context.Context, dir string) searchIndex {
	now := time.Now()
	searchCacheMu.Lock()
	if cached, ok := searchCache[dir]; ok && now.Before(cached.expires) {
		searchCacheMu.Unlock()
		return cached
	}
	searchCacheMu.Unlock()

	const maxEntries = 8000
	deadline := now.Add(250 * time.Millisecond)
	var entries []searchEntry
	truncated := false
	scanned := 0

	_ = filepath.WalkDir(dir, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil || p == dir {
			return nil
		}
		name := d.Name()
		if name == ".DS_Store" {
			return nil
		}
		if d.IsDir() && ignoredSearchDirs[name] {
			return filepath.SkipDir
		}
		scanned++
		if scanned > maxEntries || (scanned&255 == 0 && (ctx.Err() != nil || time.Now().After(deadline))) {
			truncated = true
			return fs.SkipAll
		}
		rel, err := filepath.Rel(dir, p)
		if err != nil {
			return nil
		}
		relSlash := filepath.ToSlash(rel)
		parent := filepath.ToSlash(filepath.Dir(rel))
		if parent == "." {
			parent = ""
		}
		hidden := strings.HasPrefix(name, ".") || strings.Contains(relSlash, "/.")
		entries = append(entries, searchEntry{
			path:      relSlash,
			name:      name,
			dir:       parent,
			lowerName: strings.ToLower(name),
			lowerPath: strings.ToLower(relSlash),
			folder:    d.IsDir(),
			hidden:    hidden,
		})
		return nil
	})

	idx := searchIndex{entries: entries, truncated: truncated, expires: time.Now().Add(3 * time.Second)}
	if ctx.Err() == nil {
		searchCacheMu.Lock()
		if len(searchCache) > 16 {
			clear(searchCache)
		}
		searchCache[dir] = idx
		searchCacheMu.Unlock()
	}
	return idx
}

func isSubsequenceRunes(nr []rune, haystack string) bool {
	if len(nr) == 0 {
		return true
	}
	ni := 0
	for _, r := range haystack {
		if r == nr[ni] {
			ni++
			if ni == len(nr) {
				return true
			}
		}
	}
	return false
}

func (a *app) searchFiles(ctx context.Context, projectID, cwd, query string) (any, error) {
	dir, err := a.workspace(projectID, cwd)
	if err != nil {
		return nil, err
	}
	q := strings.ToLower(strings.TrimSpace(query))
	includeHidden := strings.HasPrefix(q, ".") || strings.Contains(q, "/.")

	type match struct {
		path   string
		name   string
		dir    string
		folder bool
		score  int
	}
	const maxResults = 30
	truncated := false
	var matches []match

	if q == "" {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return nil, errors.New("目录不可用")
		}
		for _, e := range entries {
			name := e.Name()
			if name == ".DS_Store" || (strings.HasPrefix(name, ".") && !includeHidden) || ignoredSearchDirs[name] {
				continue
			}
			matches = append(matches, match{
				path:   name,
				name:   name,
				dir:    "",
				folder: e.IsDir(),
			})
		}
		slices.SortFunc(matches, func(x, y match) int {
			if x.folder != y.folder {
				if x.folder {
					return -1
				}
				return 1
			}
			return cmp.Compare(strings.ToLower(x.name), strings.ToLower(y.name))
		})
	} else {
		idx := loadSearchIndex(ctx, dir)
		truncated = idx.truncated
		needleRunes := []rune(q)
		for _, e := range idx.entries {
			if e.hidden && !includeHidden {
				continue
			}
			score := 0
			switch {
			case e.lowerName == q:
				score = 1
			case strings.HasPrefix(e.lowerName, q):
				score = 2
			case strings.Contains(e.lowerName, q):
				score = 3
			case strings.Contains(e.lowerPath, q):
				score = 4
			case isSubsequenceRunes(needleRunes, e.lowerName):
				score = 5
			case isSubsequenceRunes(needleRunes, e.lowerPath):
				score = 6
			default:
				continue
			}
			matches = append(matches, match{
				path:   e.path,
				name:   e.name,
				dir:    e.dir,
				folder: e.folder,
				score:  score,
			})
		}
		slices.SortFunc(matches, func(x, y match) int {
			if c := cmp.Compare(x.score, y.score); c != 0 {
				return c
			}
			if c := cmp.Compare(len(x.path), len(y.path)); c != 0 {
				return c
			}
			return cmp.Compare(strings.ToLower(x.path), strings.ToLower(y.path))
		})
	}
	if len(matches) > maxResults {
		matches = matches[:maxResults]
		truncated = true
	}
	items := make([]object, 0, len(matches))
	for _, m := range matches {
		items = append(items, object{
			"path":   m.path,
			"name":   m.name,
			"dir":    m.dir,
			"folder": m.folder,
		})
	}
	return object{"items": items, "truncated": truncated}, nil
}

type task struct {
	ID          string `json:"id"`
	Operation   string `json:"operation"`
	Module      string `json:"module"`
	Interactive bool   `json:"interactive"`
}

func (a *app) tasks(ctx context.Context, id string) ([]task, string, error) {
	dir, err := a.projectDir(id)
	if err != nil {
		return nil, "", err
	}
	info, err := os.Lstat(filepath.Join(dir, "one.manifest.toml"))
	if os.IsNotExist(err) {
		return nil, dir, nil
	}
	if err != nil || !info.Mode().IsRegular() {
		return nil, "", errors.New("无法读取 one.manifest.toml")
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	var result struct {
		Schema string
		Tasks  []struct {
			Name, Operation, Project string
			Interactive              bool
		}
	}
	if err := oneJSON(ctx, dir, &result, "run", "--list"); err != nil {
		return nil, "", err
	}
	if result.Schema != "one-cli/tasks/v1" {
		return nil, "", errors.New("无法识别 One CLI 任务列表")
	}
	out := make([]task, 0, len(result.Tasks))
	for _, row := range result.Tasks {
		if row.Name == "" || row.Operation == "" || strings.HasPrefix(row.Operation, "-") || strings.HasPrefix(row.Project, "-") {
			continue
		}
		out = append(out, task{row.Name, row.Operation, row.Project, row.Interactive})
	}
	return out, dir, nil
}

type runKey struct{ project, id string }
type taskRun struct {
	cmd      *exec.Cmd
	cancel   context.CancelFunc
	done     chan struct{}
	status   string
	exitCode int
	started  int64
	mu       sync.Mutex
	tail     []byte
}

// Keep only the latest local output. Never write task output to SQLite or the server log.
func (r *taskRun) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	const limit = 32 << 10
	if len(p) >= limit {
		if cap(r.tail) < limit {
			r.tail = make([]byte, limit)
		} else {
			r.tail = r.tail[:limit]
		}
		copy(r.tail, p[len(p)-limit:])
	} else if len(r.tail)+len(p) <= limit {
		r.tail = append(r.tail, p...)
	} else {
		excess := len(r.tail) + len(p) - limit
		copy(r.tail, r.tail[excess:])
		r.tail = append(r.tail[:len(r.tail)-excess], p...)
	}
	return len(p), nil
}

var ansi = regexp.MustCompile("\\x1b(?:\\[[0-?]*[ -/]*[@-~]|\\][^\\x07]*\\x07)")

func trimLeadingUTF8(b []byte) string {
	for len(b) > 0 && !utf8.RuneStart(b[0]) {
		b = b[1:]
	}
	return string(b)
}

func (a *app) runStatus(project string) []object {
	type snap struct {
		id       string
		status   string
		exitCode int
		started  int64
		raw      []byte
	}
	a.mu.Lock()
	snaps := make([]snap, 0, len(a.runs))
	for k, r := range a.runs {
		if k.project != project {
			continue
		}
		r.mu.Lock()
		raw := bytes.Clone(r.tail)
		r.mu.Unlock()
		snaps = append(snaps, snap{id: k.id, status: r.status, exitCode: r.exitCode, started: r.started, raw: raw})
	}
	a.mu.Unlock()
	slices.SortFunc(snaps, func(a, b snap) int {
		if c := cmp.Compare(b.started, a.started); c != 0 {
			return c
		}
		return cmp.Compare(a.id, b.id)
	})
	out := make([]object, 0, len(snaps))
	for _, s := range snaps {
		out = append(out, object{
			"id":       s.id,
			"status":   s.status,
			"exitCode": s.exitCode,
			"started":  s.started,
			"output":   ansi.ReplaceAllString(trimLeadingUTF8(s.raw), ""),
		})
	}
	return out
}

func (a *app) startTask(ctx context.Context, k runKey) error {
	// Resolve the ID again at launch, never accept shell text or a working directory from the UI.
	tasks, dir, err := a.tasks(ctx, k.project)
	if err != nil {
		return err
	}
	idx := slices.IndexFunc(tasks, func(t task) bool { return t.ID == k.id })
	if idx < 0 {
		return errors.New("未找到该命令，请刷新项目结构")
	}
	t := tasks[idx]
	if t.Interactive {
		return errors.New("交互式命令需要在终端运行")
	}
	args := []string{"run", t.Operation, "--ui", "stream", "-o", "text"}
	if t.Module != "" {
		args = append(args, "-p", t.Module)
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closing {
		return errors.New("应用正在退出")
	}
	if current := a.runs[k]; current != nil && current.cancel != nil {
		return errors.New("该命令正在运行")
	}
	runCtx, cancel := context.WithCancel(context.Background())
	cmd := exec.CommandContext(runCtx, "one", args...)
	isolate(cmd)
	r := &taskRun{cmd: cmd, cancel: cancel, done: make(chan struct{}), status: "running", started: time.Now().UnixMilli()}
	cmd.Dir, cmd.Stdout, cmd.Stderr = dir, r, r
	cmd.WaitDelay = 2 * time.Second
	if err := cmd.Start(); err != nil {
		cancel()
		return err
	}
	pid := cmd.Process.Pid
	a.runs[k] = r
	go func() {
		err := cmd.Wait()
		cancel()
		// Ensure no detached grandchild processes survive in the isolated process group.
		killGroup(pid)
		a.mu.Lock()
		r.cancel = nil
		r.cmd = nil
		switch {
		case r.status == "stopping":
			r.status = "stopped"
		case err != nil:
			r.status = "failed"
			r.exitCode = cmd.ProcessState.ExitCode()
		default:
			r.status = "completed"
		}
		close(r.done)
		a.mu.Unlock()
		a.notify()
	}()
	return nil
}

// Give One and Process Compose time to stop their services before killing the group.
func (r *taskRun) stop() {
	if r.cancel == nil || r.status == "stopping" {
		return
	}
	r.status = "stopping"
	cancel := r.cancel
	if err := interruptGroup(r.cmd); err != nil {
		cancel()
		return
	}
	go func() {
		select {
		case <-r.done:
		case <-time.After(4 * time.Second):
			cancel()
		}
	}()
}

func (a *app) stopTask(k runKey) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	r := a.runs[k]
	if r == nil {
		return errors.New("命令未运行")
	}
	r.stop()
	return nil
}

func (a *app) shutdownTasks() {
	a.mu.Lock()
	a.closing = true
	var pending []chan struct{}
	for _, r := range a.runs {
		r.stop()
		pending = append(pending, r.done)
	}
	a.mu.Unlock()
	if len(pending) == 0 {
		return
	}
	deadline := time.NewTimer(5 * time.Second)
	defer deadline.Stop()
	for _, done := range pending {
		select {
		case <-done:
		case <-deadline.C:
			return
		}
	}
}
