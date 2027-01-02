package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

type object = map[string]any
type app struct {
	memory           memoryService
	mobile           mobileServer
	db               *sql.DB
	rdb              *sql.DB
	home, url, token string
	ctx              context.Context
	cancel           context.CancelFunc
	mu               sync.Mutex
	changed          chan struct{}
	revision         string
	sessions         map[string]*session
	adapters         map[*session]struct{}
	versions         map[string]string
	installing       map[string]bool
	logins           map[string]context.CancelFunc
	optionCache      map[string]cachedOptions
	optionProbes     map[string]chan struct{}
	runs             map[runKey]*taskRun
	fileTickets      map[string]fileTicket
	closing          bool
}

const schemaVersion = 12

const schema = `
CREATE TABLE IF NOT EXISTS memory_settings(id INTEGER PRIMARY KEY CHECK(id=1),config BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS mobile_listener(id INTEGER PRIMARY KEY CHECK(id=1),address TEXT NOT NULL, enabled INTEGER NOT NULL, identity BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS mobile_devices(id TEXT PRIMARY KEY, name TEXT NOT NULL, digest BLOB NOT NULL UNIQUE, created INTEGER NOT NULL DEFAULT(unixepoch()),root TEXT NOT NULL DEFAULT '',commands INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS goals(
 id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, title TEXT NOT NULL,
 prompt TEXT NOT NULL, agent TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'resting' CHECK(status IN ('active','resting','archived')),
 execution TEXT NOT NULL DEFAULT '{}',
 attachments TEXT NOT NULL DEFAULT '[]',
 minutes INTEGER NOT NULL, reminder TEXT NOT NULL, next INTEGER NOT NULL DEFAULT 0,
 session TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL DEFAULT(unixepoch()));
CREATE TABLE IF NOT EXISTS turns(
 id TEXT PRIMARY KEY, goal TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE, turn INTEGER NOT NULL,
 source TEXT NOT NULL, prompt TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '',
 started INTEGER NOT NULL, firstReply INTEGER, ended INTEGER, status TEXT NOT NULL DEFAULT 'in_progress',
 commentId TEXT REFERENCES comments(id) ON DELETE SET NULL,
 UNIQUE(goal,turn));
CREATE TABLE IF NOT EXISTS comments(
 id TEXT PRIMARY KEY, goal TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE, turnId TEXT REFERENCES turns(id) ON DELETE SET NULL,
 quote TEXT, quoteStart INTEGER, body TEXT NOT NULL, author TEXT NOT NULL, created INTEGER NOT NULL DEFAULT(unixepoch()),
 thread TEXT REFERENCES comments(id) ON DELETE CASCADE, resolved INTEGER NOT NULL DEFAULT 0, delivery TEXT,
 attachments TEXT NOT NULL DEFAULT '[]');
CREATE TABLE IF NOT EXISTS turn_steps(
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 goal TEXT NOT NULL, turn INTEGER NOT NULL, seq INTEGER NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('thought','message','tool')),
 call TEXT, name TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '',
 toolKind TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'completed',
 summary TEXT NOT NULL DEFAULT '', input TEXT NOT NULL DEFAULT '', output TEXT NOT NULL DEFAULT '',
 started INTEGER NOT NULL, ended INTEGER,
 UNIQUE(goal,turn,seq),
 FOREIGN KEY(goal,turn) REFERENCES turns(goal,turn) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS turn_steps_goal_turn ON turn_steps(goal, turn, seq);
CREATE TABLE IF NOT EXISTS turn_events(
 id TEXT PRIMARY KEY,
 goal TEXT NOT NULL,
 turn INTEGER NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('action','decision','judgment','summary')),
 text TEXT NOT NULL,
 created INTEGER NOT NULL,
 FOREIGN KEY(goal,turn) REFERENCES turns(goal,turn) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS turn_events_goal_turn ON turn_events(goal, turn, created);
CREATE INDEX IF NOT EXISTS by_project ON goals(project);
CREATE INDEX IF NOT EXISTS goals_due ON goals(status, next);
CREATE INDEX IF NOT EXISTS comments_goal ON comments(goal);
CREATE TABLE IF NOT EXISTS goal_usage(
 goal TEXT PRIMARY KEY REFERENCES goals(id) ON DELETE CASCADE, turns INTEGER NOT NULL DEFAULT 0,
 elapsedMs INTEGER NOT NULL DEFAULT 0, timed INTEGER NOT NULL DEFAULT 0,
 tokens INTEGER NOT NULL DEFAULT 0, reported INTEGER NOT NULL DEFAULT 0);
`

const startupRecovery = `
UPDATE turns SET status='interrupted', ended=coalesce(ended, unixepoch()*1000) WHERE status='in_progress';
UPDATE turn_steps SET status='interrupted', ended=coalesce(ended, unixepoch()*1000) WHERE status IN ('pending','in_progress');
UPDATE comments SET delivery='failed' WHERE delivery IN ('queued','running');
UPDATE goals SET next=unixepoch()+minutes*60 WHERE status='active' AND session<>'' AND minutes>0 AND next=0;
`

func initDB(db *sql.DB, home string) error {
	var version int
	if err := db.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		return err
	}
	if version != 0 && version != 10 && version != 11 && version != schemaVersion {
		return fmt.Errorf("database schema version %d is incompatible with %d", version, schemaVersion)
	}
	if version == 10 {
		// Copy committed WAL contents as well. Keep a private, standalone rollback copy.
		backup, err := os.CreateTemp(home, "one-ide-v10-*.db")
		if err != nil {
			return err
		}
		if err = backup.Close(); err == nil {
			_, err = db.Exec("VACUUM INTO ?", backup.Name())
		}
		if err != nil {
			_ = os.Remove(backup.Name())
			return fmt.Errorf("backup before v11 upgrade: %w", err)
		}
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if version == 0 {
		if _, err = tx.Exec(schema); err != nil {
			return err
		}
	}
	if version < 11 {
		if _, err = tx.Exec(okrSchema); err != nil {
			return err
		}
	}
	if version < schemaVersion {
		if _, err = tx.Exec(artifactSchema + fmt.Sprintf("PRAGMA user_version = %d", schemaVersion)); err != nil {
			return err
		}
	}
	if version != 0 {
		if _, err = tx.Exec(startupRecovery); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "mcp" {
		bridge("/mcp")
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "memory-mcp" {
		bridge("/memory-mcp")
		return
	}
	user, err := os.UserHomeDir()
	must(err)
	desktop := len(os.Args) > 1 && os.Args[1] == "--desktop"
	home := filepath.Join(user, ".one-ide-test")
	switch {
	case desktop && slices.Contains(os.Args[2:], "--preview"):
		home = filepath.Join(user, ".one-ide-preview")
	case desktop && !slices.Contains(os.Args[2:], "--dev"):
		home = filepath.Join(user, ".one-ide")
	case !desktop && os.Getenv("ONE_IDE_HOME") != "":
		home = os.Getenv("ONE_IDE_HOME")
	}
	must(os.MkdirAll(home, 0700))
	bin, err := os.Executable()
	must(err)
	paths := []string{filepath.Dir(bin), os.Getenv("PATH")}
	if runtime.GOOS != "windows" {
		paths = append(paths, filepath.Join(user, ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin")
	}
	os.Setenv("PATH", strings.Join(paths, string(os.PathListSeparator)))
	dbPath := filepath.ToSlash(filepath.Join(home, "one-ide.db"))
	if runtime.GOOS == "windows" && !strings.HasPrefix(dbPath, "/") {
		dbPath = "/" + dbPath
	}
	dbURI := (&url.URL{
		Scheme:   "file",
		Path:     dbPath,
		RawQuery: "_journal_mode=WAL&_synchronous=NORMAL&_foreign_keys=on&_busy_timeout=5000&_txlock=immediate",
	}).String()
	db, err := sql.Open("sqlite3", dbURI)
	must(err)
	db.SetMaxOpenConns(4)
	defer db.Close()
	must(initDB(db, home))
	roURI := (&url.URL{
		Scheme:   "file",
		Path:     dbPath,
		RawQuery: "_busy_timeout=5000&_txlock=deferred&mode=ro",
	}).String()
	rdb, err := sql.Open("sqlite3", roURI)
	must(err)
	rdb.SetMaxOpenConns(4)
	defer rdb.Close()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	must(err)
	appCtx, appCancel := context.WithCancel(context.Background())
	a := &app{
		db:           db,
		rdb:          rdb,
		home:         home,
		url:          "http://" + ln.Addr().String(),
		token:        rand.Text() + rand.Text(),
		ctx:          appCtx,
		cancel:       appCancel,
		sessions:     map[string]*session{},
		adapters:     map[*session]struct{}{},
		versions:     map[string]string{},
		changed:      make(chan struct{}),
		revision:     rand.Text(),
		installing:   map[string]bool{},
		logins:       map[string]context.CancelFunc{},
		optionCache:  map[string]cachedOptions{},
		optionProbes: map[string]chan struct{}{},
		runs:         map[runKey]*taskRun{},
		fileTickets:  map[string]fileTicket{},
	}
	a.refreshVersions()
	must(a.memory.init(a, bin))
	defer a.memory.close()
	a.resumeMobile()
	srv := http.Server{Handler: http.HandlerFunc(a.serve), ReadHeaderTimeout: 5 * time.Second}
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-sig
		srv.Close()
	}()
	if desktop {
		go func() { _, _ = io.Copy(io.Discard, os.Stdin); srv.Close() }()
	}
	// Private startup pipe. The credential never appears in a URL or on the command line.
	must(json.NewEncoder(os.Stdout).Encode(object{"url": a.url, "token": a.token}))
	go a.remind()
	if err = srv.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
		log.Print(err)
	}
	a.cancel()
	a.stopMobile()
	a.shutdownTasks()
	a.mu.Lock()
	for _, cancel := range a.logins {
		cancel()
	}
	var stoppedGoals []string
	for id, s := range a.sessions {
		delete(a.sessions, id)
		stoppedGoals = append(stoppedGoals, s.goal)
		s.halted.Store(true)
		s.finishTurnLocked(nil, "interrupted", nil)
		s.stop()
	}
	pending := a.stopAdaptersLocked("")
	a.mu.Unlock()
	for _, goal := range stoppedGoals {
		_, _ = a.db.Exec("UPDATE goals SET next=unixepoch()+minutes*60 WHERE id=? AND status='active' AND session<>'' AND minutes>0 AND next=0", goal)
	}
	waitForAdapters(pending)
}
func must(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
func (a *app) notify() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.revision = rand.Text()
	close(a.changed)
	a.changed = make(chan struct{})
}

type rowQuerier interface {
	Query(query string, args ...any) (*sql.Rows, error)
}

func queryRows(q rowQuerier, query string, args ...any) ([]object, error) {
	rows, err := q.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	out := []object{}
	for rows.Next() {
		vals := make([]any, len(cols))
		refs := make([]any, len(cols))
		for i := range vals {
			refs[i] = &vals[i]
		}
		if err := rows.Scan(refs...); err != nil {
			return nil, err
		}
		r := object{}
		for i, k := range cols {
			r[k] = vals[i]
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (a *app) rows(q string, args ...any) ([]object, error) {
	return queryRows(a.db, q, args...)
}

type workspaceSnapshot struct {
	Projects []object `json:"projects"`
	Project  string   `json:"project"`
	Goals    []object `json:"goals"`
	Turns    []object `json:"turns"`
	Comments []object `json:"comments"`
	Agents   []object `json:"agents"`
}

func (a *app) state(ctx context.Context, pid string, overview bool) (*workspaceSnapshot, error) {
	tx, err := a.rdb.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	type liveSession struct {
		busy     bool
		approval *approval
	}
	// A deferred SQLite transaction takes its snapshot on the first read.
	// Pin it while sampling the session flags so a newly idle goal always
	// includes its final reply. Keep the larger history queries outside mu.
	a.mu.Lock()
	if _, err := tx.ExecContext(ctx, "SELECT 1 FROM projects LIMIT 1"); err != nil {
		a.mu.Unlock()
		return nil, err
	}
	running := make(map[string]bool)
	for k, run := range a.runs {
		if run.cancel != nil {
			running[k.project] = true
		}
	}
	live := make(map[string]liveSession, len(a.sessions))
	for id, s := range a.sessions {
		live[id] = liveSession{busy: s.busy, approval: s.currentApproval()}
	}
	agents := a.agentsLocked()
	a.mu.Unlock()

	projects, err := queryRows(tx, `SELECT p.*,
		COUNT(CASE WHEN g.status!='archived' THEN 1 END) AS total,
		COUNT(CASE WHEN g.status='active' THEN 1 END) AS active,
		COUNT(CASE WHEN g.status='resting' THEN 1 END) AS resting,
		COUNT(CASE WHEN g.status='archived' THEN 1 END) AS archived
		FROM projects p LEFT JOIN goals g ON g.project=p.id
		GROUP BY p.rowid ORDER BY p.rowid DESC`)
	if err != nil {
		return nil, err
	}
	found := false
	for _, p := range projects {
		if p["id"] == pid {
			found = true
			break
		}
	}
	if !overview && !found && len(projects) > 0 {
		pid = projects[0]["id"].(string)
	}
	var goals []object
	turns := []object{}
	comments := []object{}
	var turnEvents []object
	if overview {
		goals, err = queryRows(tx, `SELECT id, project, title, agent, status, created, minutes, next, substr(error,1,180) AS error
			FROM goals ORDER BY created DESC, rowid DESC`)
	} else {
		goals, err = queryRows(tx, "SELECT * FROM goals WHERE project=? ORDER BY created DESC, rowid DESC", pid)
		if err == nil {
			err = attachOKR(tx, goals, "goal IN (SELECT id FROM goals WHERE project=?)", pid)
		}
		if err == nil {
			err = attachArtifacts(tx, goals, "goal IN (SELECT id FROM goals WHERE project=?)", pid)
		}
		if err == nil {
			turns, err = queryRows(tx, `SELECT t.*, t.started/1000 AS created,
 (SELECT count(*) FROM turn_steps c WHERE c.goal=t.goal AND c.turn=t.turn AND c.kind='tool') AS callCount
 FROM turns t JOIN goals g ON g.id=t.goal WHERE g.project=? ORDER BY t.turn DESC`, pid)
		}
		if err == nil {
			turnEvents, err = queryRows(tx, `SELECT e.* FROM turn_events e JOIN goals g ON g.id=e.goal WHERE g.project=? ORDER BY e.created ASC, e.rowid ASC`, pid)
		}
		if err == nil {
			comments, err = readComments(tx, "c.goal IN (SELECT id FROM goals WHERE project=?)", pid)
		}
	}
	if err != nil {
		return nil, err
	}
	_ = tx.Rollback()

	for _, p := range projects {
		p["running"] = running[p["id"].(string)]
	}
	for _, g := range goals {
		if !overview {
			g["execution"] = json.RawMessage(g["execution"].(string))
			g["attachments"] = json.RawMessage(g["attachments"].(string))
		}
		if s, ok := live[g["id"].(string)]; ok {
			g["busy"] = s.busy
			g["approval"] = s.approval
		}
	}
	type turnKey struct {
		goal string
		turn int64
	}
	eventsByTurn := make(map[turnKey][]object, len(turns))
	for _, ev := range turnEvents {
		k := turnKey{goal: ev["goal"].(string), turn: ev["turn"].(int64)}
		eventsByTurn[k] = append(eventsByTurn[k], ev)
	}
	for _, t := range turns {
		k := turnKey{goal: t["goal"].(string), turn: t["turn"].(int64)}
		if list := eventsByTurn[k]; list != nil {
			t["events"] = list
		} else {
			t["events"] = []object{}
		}
	}
	for _, c := range comments {
		c["attachments"] = json.RawMessage(c["attachments"].(string))
	}
	return &workspaceSnapshot{
		Projects: projects, Project: pid, Goals: goals,
		Turns: turns, Comments: comments, Agents: agents,
	}, nil
}

func (a *app) events(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	for {
		a.mu.Lock()
		changed := a.changed
		a.mu.Unlock()
		if _, err := fmt.Fprint(w, "data: refresh\n\n"); err != nil {
			return
		}
		w.(http.Flusher).Flush()
		select {
		case <-r.Context().Done():
			return
		case <-changed:
		}
	}
}

func (a *app) serve(w http.ResponseWriter, r *http.Request) {
	if r.Host != strings.TrimPrefix(a.url, "http://") {
		http.Error(w, "invalid host", 403)
		return
	}
	origin := r.Header.Get("Origin")
	if origin != "" {
		switch origin {
		case "tauri://localhost", "http://tauri.localhost", "https://tauri.localhost", "http://localhost:1420":
		default:
			http.Error(w, "invalid origin", 403)
			return
		}
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Range")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
	}
	if r.Method == "OPTIONS" {
		w.WriteHeader(204)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, requestBodyLimit(r))
	if r.URL.Path == "/memory-mcp" && r.Method == "POST" {
		a.memoryMCP(w, r)
		return
	}
	if r.URL.Path == "/mcp" && r.Method == "POST" {
		a.tool(w, r)
		return
	}
	if (r.Method == "GET" || r.Method == "HEAD") && r.URL.Path == "/projects/file" {
		if ticket := r.URL.Query().Get("ticket"); ticket != "" {
			a.serveTicketedProjectFile(w, r, ticket)
			return
		}
	}
	if r.Header.Get("Authorization") != "Bearer "+a.token {
		http.Error(w, "unauthorized", 401)
		return
	}
	a.route(w, r, nil)
}

func (a *app) route(w http.ResponseWriter, r *http.Request, phone *mobileAccess) {
	if r.URL.Path == "/events" {
		a.events(w, r)
		return
	}
	if r.Method == "GET" && r.URL.Path == "/attachments" {
		a.serveAttachment(w, r)
		return
	}
	if (r.Method == "GET" || r.Method == "HEAD") && r.URL.Path == "/projects/file" {
		a.serveProjectFile(w, r)
		return
	}
	var data any
	var err error
	switch r.Method + " " + r.URL.Path {
	case "POST /memory/probe":
		err = a.memory.probe(r.Context(), r)
		data = object{}
	case "GET /memory", "POST /memory":
		if r.Method == "POST" {
			var cfg memoryConfig
			if json.NewDecoder(r.Body).Decode(&cfg) != nil {
				err = errors.New("无效模型配置")
			} else {
				a.memory.applySettings(w, r, cfg)
				return
			}
		}
		data = a.memory.status()
	case "GET /mobile":
		data, err = a.mobileStatus()
	case "GET /state":
		if phone != nil {
			data, err = a.mobileState(r, *phone)
		} else {
			data, err = a.state(r.Context(), r.URL.Query().Get("project"), false)
		}
	case "GET /projects/folders":
		if phone == nil {
			err = errors.New("仅用于手机选择项目目录")
		} else {
			q := r.URL.Query()
			data, err = phone.folders(q.Get("path"), q.Get("expectedRoot"))
		}
	case "GET /turns/trace":
		data, err = a.trajectory(r.URL.Query().Get("goal"), r.URL.Query().Get("turn"))
	case "GET /usage":
		data, err = a.usage()
	case "GET /projects/tree":
		data, err = a.tree(r.URL.Query().Get("project"), r.URL.Query().Get("path"))
	case "GET /projects/files":
		q := r.URL.Query()
		data, err = a.searchFiles(r.Context(), q.Get("project"), q.Get("cwd"), q.Get("q"))
	case "GET /projects/tasks":
		data, _, err = a.tasks(r.Context(), r.URL.Query().Get("project"))
	case "GET /projects/runs":
		data = a.runStatus(r.URL.Query().Get("project"))
	case "GET /agents/status":
		data, err = a.agentStatus(r.Context(), r.URL.Query().Get("agent"))
	case "GET /agents/options":
		q := r.URL.Query()
		data, err = a.agentOptions(r.Context(), input{Project: q.Get("project"), ID: q.Get("id"), Agent: q.Get("agent"), Path: q.Get("path")}, false)
	case "GET /templates":
		data, err = one(r.Context(), a.home, "templates")
	default:
		if r.Method != "POST" {
			http.Error(w, "无效请求", 405)
			return
		}
		var req requestInput
		defer req.cleanup()
		err = req.decode(r, a.home)
		if err == nil && phone != nil {
			// Grants can change while a phone is sending the request body.
			current := a.authorizeMobile(w, r)
			if current == nil {
				return
			}
			// An older phone may omit expectedRoot. Don't redirect a pending
			// write into a new share. An open project's own tree is independent.
			projectWrite := r.URL.Path == "/projects/open" || r.URL.Path == "/projects/create"
			sharedFolder := r.URL.Path == "/projects/folders/create" && req.Project == ""
			if (projectWrite || sharedFolder) && phone.Root != current.Root {
				err = errMobileRootChanged
			} else if projectWrite {
				req.Path, err = current.projectPath(req.Path, req.ExpectedRoot)
			}
			phone = current
		}
		if err == nil && r.URL.Path == "/projects/folders/create" {
			data, err = a.createFolder(phone, req.input)
		} else if err == nil {
			data, err = a.change(r.Context(), r.URL.Path, req.input)
			if err == nil && r.URL.Path != "/agents/options" && r.URL.Path != "/projects/file/ticket" {
				a.notify()
			}
		}
	}
	w.Header().Set("Content-Type", "application/json")
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, errAttachmentFull) {
			status = http.StatusInsufficientStorage
		}
		w.WriteHeader(status)
		data = object{"error": err.Error()}
	}
	_ = json.NewEncoder(w).Encode(data)
}

type input struct {
	OKRTarget                                                                                        *okrTarget
	Thread, Comment                                                                                  string
	Quote                                                                                            string
	QuoteStart                                                                                       *int
	Commands                                                                                         *bool
	ReplaceAddress                                                                                   string
	ExpectedRoot                                                                                     string
	Root                                                                                             *string
	Execution                                                                                        *execution
	Attachments                                                                                      []fileUpload
	KeepAttachments                                                                                  *[]string
	RemoveAttachments                                                                                []string
	ID, Project, Path, Name, Template, Title, Agent, Prompt, Reminder, Body, TurnID, Option, Request string
	Minutes                                                                                          int
	Send                                                                                             bool
}

func one(ctx context.Context, dir string, args ...string) (any, error) {
	var value any
	err := oneJSON(ctx, dir, &value, args...)
	return value, err
}

func oneJSON(ctx context.Context, dir string, value any, args ...string) error {
	cmd := exec.CommandContext(ctx, "one", append(args, "-o", "json")...)
	isolate(cmd)
	cmd.Dir = dir
	out, err := cmd.Output()
	if err != nil {
		var stderr []byte
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			stderr = exitErr.Stderr
		}
		for _, blob := range [][]byte{out, stderr} {
			if len(bytes.TrimSpace(blob)) == 0 {
				continue
			}
			var e struct {
				Error struct{ Code, Message string }
			}
			if json.Unmarshal(blob, &e) == nil && e.Error.Code != "" {
				if e.Error.Code == "INVALID_NAME" {
					return errors.New("项目名称只能以字母或数字开头，且仅支持字母、数字、连字符和下划线")
				}
				return fmt.Errorf("%s %s", e.Error.Code, e.Error.Message)
			}
		}
		if msg := strings.TrimSpace(string(stderr)); msg != "" {
			return fmt.Errorf("One CLI %s: %s", args[0], truncateRunes(msg, 240))
		}
		return fmt.Errorf("One CLI %s: %w", args[0], err)
	}
	return json.Unmarshal(out, value)
}

func (a *app) project(ctx context.Context, p input, create bool) (any, error) {
	if !filepath.IsAbs(p.Path) {
		return nil, errors.New("请选择本地目录")
	}
	dir, err := filepath.EvalSymlinks(p.Path)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(dir)
	if err != nil || !info.IsDir() {
		return nil, errors.New("目录不可用")
	}
	if create {
		name := strings.TrimSpace(p.Title)
		if !filepath.IsLocal(name) || filepath.Base(name) != name || name == "." {
			return nil, errors.New("项目名必须是单个文件夹名")
		}
		dest := filepath.Join(dir, name)
		if _, err = os.Lstat(dest); !os.IsNotExist(err) {
			return nil, errors.New("目标目录已存在，请换一个名称")
		}
		if p.Template != "" {
			var catalog struct{ Templates []struct{ ID string } }
			if err := oneJSON(ctx, a.home, &catalog, "templates"); err != nil {
				return nil, err
			}
			found := false
			for _, t := range catalog.Templates {
				if t.ID == p.Template {
					found = true
					break
				}
			}
			if !found || strings.HasPrefix(p.Template, "-") {
				return nil, errors.New("模板无效，请重新选择 One CLI 模板")
			}
		}
		if _, err = one(ctx, dir, "create", dest, "--yes", "--skip-skills"); err != nil {
			return nil, err
		}
		dir = dest
		if p.Template != "" {
			if _, err = one(ctx, dir, "add", p.Template, "--name", "app", "--yes", "--skip-skills"); err != nil {
				return nil, fmt.Errorf("工作区已创建在 %s，添加模板失败：%w", dir, err)
			}
		}
	}
	var id string
	err = a.db.QueryRow("INSERT INTO projects VALUES(?,?,?) ON CONFLICT(path) DO UPDATE SET name=excluded.name RETURNING id", rand.Text(), filepath.Base(dir), dir).Scan(&id)
	return object{"id": id}, err
}

func (a *app) change(ctx context.Context, path string, p input) (any, error) {
	switch path {
	case "/mobile/start", "/mobile/stop", "/mobile/invite", "/mobile/cancel", "/mobile/revoke", "/mobile/access":
		return a.manageMobile(path, p)
	case "/projects/open", "/projects/create":
		return a.project(ctx, p, path == "/projects/create")
	case "/projects/file/ticket":
		return a.createFileTicket(p.Project, p.Path)
	case "/artifacts/delete":
		return nil, a.deleteArtifact(p.ID, p.Path)
	case "/projects/run":
		return nil, a.startTask(ctx, runKey{p.Project, p.ID})
	case "/projects/stop":
		return nil, a.stopTask(runKey{p.Project, p.ID})
	case "/agents/login/cancel":
		a.mu.Lock()
		if cancel := a.logins[p.Agent]; cancel != nil {
			cancel()
		}
		a.mu.Unlock()
		return nil, nil
	case "/agents/install", "/agents/remove", "/agents/login":
		return nil, a.manage(ctx, p.Agent, path)
	case "/agents/options":
		return a.agentOptions(ctx, p, true)
	case "/goals", "/goals/edit":
		p.Title = strings.TrimSpace(p.Title)
		if p.Title == "" || strings.TrimSpace(p.Prompt) == "" || !known(p.Agent) || p.Minutes < 0 || p.Minutes > 525600 || p.Minutes > 0 && strings.TrimSpace(p.Reminder) == "" {
			return nil, errors.New("请检查目标、提示词和提醒间隔")
		}
		if p.Execution != nil {
			p.Execution.Cwd = filepath.FromSlash(p.Execution.Cwd)
			if _, err := a.workspace(p.Project, p.Execution.Cwd); err != nil {
				return nil, err
			}
		}
		if path == "/goals/edit" {
			return a.editGoal(p)
		}
		return a.createGoal(p)
	case "/goals/start":
		return nil, a.run(p.ID, "", false)
	case "/goals/pause":
		return nil, a.halt(p.ID, "resting")
	case "/goals/archive":
		return nil, a.halt(p.ID, "archived")
	case "/goals/unarchive":
		return nil, a.unarchiveGoal(p.ID)
	case "/goals/delete":
		return nil, a.deleteGoal(p.ID)
	case "/permission":
		return nil, a.answer(p)
	case "/comments":
		if strings.TrimSpace(p.Body) == "" && len(p.Attachments) == 0 {
			return nil, errors.New("内容不能为空")
		}
		return a.postComment(p)
	case "/comments/retry", "/comments/resolve", "/comments/reopen":
		return a.changeComment(path, p)
	}
	return nil, errors.New("未知操作")
}

func (a *app) createGoal(p input) (any, error) {
	newAtts, err := a.saveAttachments(p.Attachments)
	if err != nil {
		return nil, err
	}
	if p.Execution == nil {
		p.Execution = &execution{}
	}
	config, _ := json.Marshal(p.Execution)
	attJSON := "[]"
	if len(newAtts) > 0 {
		if b, err := json.Marshal(newAtts); err == nil {
			attJSON = string(b)
		}
	}
	id := rand.Text()
	_, err = a.db.Exec("INSERT INTO goals(id,project,title,prompt,agent,status,minutes,reminder,execution,attachments) VALUES(?,?,?,?,?,'resting',?,?,?,?)",
		id, p.Project, p.Title, p.Prompt, p.Agent, p.Minutes, p.Reminder, string(config), attJSON)
	if err != nil {
		a.removeAttachments(attachmentIDs(newAtts))
		return nil, err
	}
	if p.Send {
		if runErr := a.run(id, "", false); runErr != nil {
			_, _ = a.db.Exec("UPDATE goals SET error=? WHERE id=?", runErr.Error(), id)
		}
	}
	return object{"id": id}, nil
}

func (a *app) editGoal(p input) (any, error) {
	// Pre-validate goal state and attachment limits before writing new uploads to disk.
	var original, agent, sid, status, rawAtts string
	if err := a.db.QueryRow("SELECT execution,agent,session,status,attachments FROM goals WHERE id=? AND project=?", p.ID, p.Project).Scan(&original, &agent, &sid, &status, &rawAtts); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, errors.New("目标不存在")
		}
		return nil, err
	}
	if status == "archived" {
		return nil, errors.New("目标已归档，请先取消归档")
	}
	var previous execution
	if err := json.Unmarshal([]byte(original), &previous); err != nil {
		return nil, err
	}
	// Older phones could store a Windows directory with mixed separators.
	previous.Cwd = filepath.FromSlash(previous.Cwd)
	if p.Execution == nil {
		p.Execution = &previous
	}
	var existingAtts []attachment
	_ = json.Unmarshal([]byte(rawAtts), &existingAtts)
	kept, dropped := p.partitionAttachments(existingAtts)
	if len(kept)+len(p.Attachments) > maxAttachments {
		return nil, errors.New("最多上传 6 个附件")
	}
	a.mu.Lock()
	s := a.sessions[p.ID]
	hasSession := sid != "" || s != nil
	busy := s != nil && s.busy
	a.mu.Unlock()
	if hasSession && (agent != p.Agent || previous.Cwd != p.Execution.Cwd) {
		return nil, errors.New("已有会话的目标不能更换 Agent 或工作区")
	}
	if busy && !maps.Equal(previous.Options, p.Execution.Options) {
		return nil, errors.New("请在本轮结束后修改执行配置")
	}

	newAtts, err := a.saveAttachments(p.Attachments)
	if err != nil {
		return nil, err
	}

	// Re-read authoritative state under a.mu and commit atomically against runLocked.
	a.mu.Lock()
	if err := a.db.QueryRow("SELECT execution,agent,session,status,attachments FROM goals WHERE id=? AND project=?", p.ID, p.Project).Scan(&original, &agent, &sid, &status, &rawAtts); err != nil {
		a.mu.Unlock()
		a.removeAttachments(attachmentIDs(newAtts))
		if errors.Is(err, sql.ErrNoRows) {
			return nil, errors.New("目标不存在")
		}
		return nil, err
	}
	if status == "archived" {
		a.mu.Unlock()
		a.removeAttachments(attachmentIDs(newAtts))
		return nil, errors.New("目标已归档，请先取消归档")
	}
	previous = execution{}
	if err := json.Unmarshal([]byte(original), &previous); err != nil {
		a.mu.Unlock()
		a.removeAttachments(attachmentIDs(newAtts))
		return nil, err
	}
	previous.Cwd = filepath.FromSlash(previous.Cwd)
	existingAtts = nil
	_ = json.Unmarshal([]byte(rawAtts), &existingAtts)
	kept, dropped = p.partitionAttachments(existingAtts)
	if len(kept)+len(newAtts) > maxAttachments {
		a.mu.Unlock()
		a.removeAttachments(attachmentIDs(newAtts))
		return nil, errors.New("最多上传 6 个附件")
	}
	s = a.sessions[p.ID]
	busy = s != nil && s.busy
	if (sid != "" || s != nil) && (agent != p.Agent || previous.Cwd != p.Execution.Cwd) {
		a.mu.Unlock()
		a.removeAttachments(attachmentIDs(newAtts))
		return nil, errors.New("已有会话的目标不能更换 Agent 或工作区")
	}
	if busy && !maps.Equal(previous.Options, p.Execution.Options) {
		a.mu.Unlock()
		a.removeAttachments(attachmentIDs(newAtts))
		return nil, errors.New("请在本轮结束后修改执行配置")
	}

	mergedAtts := append(kept, newAtts...)
	attJSON := "[]"
	if len(mergedAtts) > 0 {
		if b, err := json.Marshal(mergedAtts); err == nil {
			attJSON = string(b)
		}
	}
	config, _ := json.Marshal(p.Execution)
	res, err := a.db.Exec(`UPDATE goals SET agent=?,execution=?,attachments=?,title=?,prompt=?,minutes=?,reminder=?,
 next=CASE WHEN ?=0 OR status!='active' OR session='' OR ? THEN 0
 WHEN minutes=? THEN next ELSE unixepoch()+?*60 END WHERE id=? AND status!='archived'`,
		p.Agent, string(config), attJSON, p.Title, p.Prompt, p.Minutes, p.Reminder, p.Minutes, busy, p.Minutes, p.Minutes, p.ID)
	a.mu.Unlock()
	if err != nil {
		a.removeAttachments(attachmentIDs(newAtts))
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		a.removeAttachments(attachmentIDs(newAtts))
		return nil, errors.New("目标已归档，请先取消归档")
	}
	a.removeAttachments(dropped)
	return object{"id": p.ID}, nil
}

// An editor cannot know which files another device added during its upload.
// Only older clients express removal by omission from a keep list.
func (p *input) partitionAttachments(existing []attachment) (kept []attachment, dropped []string) {
	for _, att := range existing {
		remove := slices.Contains(p.RemoveAttachments, att.ID)
		if p.RemoveAttachments == nil && p.KeepAttachments != nil {
			remove = !slices.Contains(*p.KeepAttachments, att.ID)
		}
		if remove {
			dropped = append(dropped, att.ID)
		} else {
			kept = append(kept, att)
		}
	}
	return kept, dropped
}
