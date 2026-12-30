package main

import (
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"
)

const artifactSchema = `
CREATE TABLE IF NOT EXISTS goal_artifacts(
 goal TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
 path TEXT NOT NULL,
 title TEXT NOT NULL,
 summary TEXT NOT NULL DEFAULT '',
 kind TEXT NOT NULL DEFAULT '',
 turn INTEGER NOT NULL DEFAULT 0,
 created INTEGER NOT NULL,
 updatedAt INTEGER NOT NULL,
 PRIMARY KEY(goal, path)
);
CREATE INDEX IF NOT EXISTS goal_artifacts_goal_updated ON goal_artifacts(goal, updatedAt DESC);
`

type fileTicket struct {
	project string
	path    string
	expires time.Time
}

var artifactExtKinds = map[string]string{
	// audio
	".aac": "audio", ".aif": "audio", ".aiff": "audio", ".flac": "audio", ".m4a": "audio",
	".mp3": "audio", ".oga": "audio", ".ogg": "audio", ".opus": "audio", ".wav": "audio",
	".weba": "audio", ".wma": "audio",
	// video
	".avi": "video", ".m4v": "video", ".mkv": "video", ".mov": "video", ".mp4": "video",
	".mpeg": "video", ".mpg": "video", ".ogv": "video", ".webm": "video", ".wmv": "video",
	// image
	".apng": "image", ".avif": "image", ".bmp": "image", ".gif": "image", ".heic": "image",
	".heif": "image", ".ico": "image", ".jpeg": "image", ".jpg": "image", ".png": "image",
	".svg": "image", ".tif": "image", ".tiff": "image", ".webp": "image",
	// document / markup / data
	".pdf": "pdf",
	".md":  "md", ".markdown": "md", ".mdx": "md",
	".csv": "csv", ".tsv": "csv",
	".htm": "html", ".html": "html", ".xhtml": "html",
	".json": "json", ".json5": "json", ".jsonc": "json", ".jsonl": "json", ".ndjson": "json",
	".toml": "json", ".yaml": "json", ".yml": "json",
	// plain text & subtitles
	".ass": "txt", ".cfg": "txt", ".conf": "txt", ".env": "txt", ".ini": "txt",
	".log": "txt", ".srt": "txt", ".sub": "txt", ".text": "txt", ".txt": "txt", ".vtt": "txt",
	// code
	".astro": "code", ".bash": "code", ".bat": "code", ".c": "code", ".cc": "code",
	".cjs": "code", ".clj": "code", ".cmd": "code", ".cpp": "code", ".cs": "code",
	".css": "code", ".cts": "code", ".cxx": "code", ".dart": "code", ".erl": "code",
	".ex": "code", ".exs": "code", ".fish": "code", ".fs": "code", ".go": "code",
	".gql": "code", ".gradle": "code", ".graphql": "code", ".groovy": "code", ".h": "code",
	".hpp": "code", ".java": "code", ".jl": "code", ".js": "code", ".jsx": "code",
	".kt": "code", ".kts": "code", ".less": "code", ".lua": "code", ".m": "code",
	".mjs": "code", ".mm": "code", ".mts": "code", ".php": "code", ".pl": "code",
	".plist": "code", ".proto": "code", ".ps1": "code", ".py": "code", ".pyi": "code",
	".pyw": "code", ".r": "code", ".rb": "code", ".rs": "code", ".sass": "code",
	".scala": "code", ".scss": "code", ".sh": "code", ".sql": "code", ".svelte": "code",
	".swift": "code", ".ts": "code", ".tsx": "code", ".vue": "code", ".xml": "code",
	".zig": "code", ".zsh": "code",
}

var explicitFileMimes = map[string]string{
	".aac":  "audio/aac",
	".aif":  "audio/aiff",
	".aiff": "audio/aiff",
	".avif": "image/avif",
	".bmp":  "image/bmp",
	".csv":  "text/csv; charset=utf-8",
	".flac": "audio/flac",
	".gif":  "image/gif",
	".heic": "image/heic",
	".heif": "image/heif",
	".htm":  "text/html; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".ico":  "image/x-icon",
	".jpeg": "image/jpeg",
	".jpg":  "image/jpeg",
	".json": "application/json; charset=utf-8",
	".m4a":  "audio/mp4",
	".m4v":  "video/mp4",
	".md":   "text/markdown; charset=utf-8",
	".mkv":  "video/x-matroska",
	".mov":  "video/quicktime",
	".mp3":  "audio/mpeg",
	".mp4":  "video/mp4",
	".oga":  "audio/ogg",
	".ogg":  "audio/ogg",
	".ogv":  "video/ogg",
	".opus": "audio/opus",
	".pdf":  "application/pdf",
	".png":  "image/png",
	".srt":  "text/plain; charset=utf-8",
	".svg":  "image/svg+xml",
	".tsv":  "text/tab-separated-values; charset=utf-8",
	".txt":  "text/plain; charset=utf-8",
	".vtt":  "text/vtt; charset=utf-8",
	".wav":  "audio/wav",
	".weba": "audio/webm",
	".webm": "video/webm",
	".webp": "image/webp",
	".xml":  "text/xml; charset=utf-8",
}

func classifyFileKind(name string) string {
	base := filepath.Base(name)
	ext := strings.ToLower(filepath.Ext(base))
	if kind, ok := artifactExtKinds[ext]; ok {
		return kind
	}
	switch strings.ToLower(base) {
	case "makefile", "dockerfile", "justfile", "procfile", "gemfile", "rakefile", "podfile", "brewfile":
		return "code"
	case "readme", "license", "notice", "changelog", "authors", ".gitignore", ".editorconfig", ".env":
		return "txt"
	}
	return "file"
}

func looksLikeUTF8Text(head []byte) bool {
	if len(head) == 0 {
		return true
	}
	for _, b := range head {
		if b == 0 {
			return false
		}
	}
	// Ignore an incomplete multi-byte UTF-8 sequence split at the 512-byte peek boundary.
	sample := head
	for len(sample) > 0 && len(head)-len(sample) < 4 && !utf8.Valid(sample) {
		sample = sample[:len(sample)-1]
	}
	return len(sample) > 0 && utf8.Valid(sample)
}

func detectProjectFileMime(name string, head []byte) (string, bool) {
	ext := strings.ToLower(filepath.Ext(name))
	kind := classifyFileKind(name)
	if m, ok := explicitFileMimes[ext]; ok {
		isText := kind == "md" || kind == "csv" || kind == "html" || kind == "json" || kind == "code" || kind == "txt"
		return m, isText
	}
	if kind == "md" || kind == "csv" || kind == "json" || kind == "code" || kind == "txt" {
		return "text/plain; charset=utf-8", true
	}
	if byExt := mime.TypeByExtension(ext); byExt != "" {
		isText := strings.HasPrefix(byExt, "text/") || strings.Contains(byExt, "json") || strings.Contains(byExt, "xml")
		return byExt, isText
	}
	if looksLikeUTF8Text(head) {
		return "text/plain; charset=utf-8", true
	}
	detected := http.DetectContentType(head)
	return detected, strings.HasPrefix(detected, "text/")
}

func attachArtifacts(tx *sql.Tx, goals []object, where, arg string) error {
	byGoal := make(map[string][]object, len(goals))
	for _, g := range goals {
		id := g["id"].(string)
		byGoal[id] = []object{}
	}
	rows, err := queryRows(tx, "SELECT goal,path,title,summary,kind,turn,created,updatedAt FROM goal_artifacts WHERE "+where+" ORDER BY updatedAt DESC, rowid DESC", arg)
	if err != nil {
		return err
	}
	for _, row := range rows {
		gid := row["goal"].(string)
		byGoal[gid] = append(byGoal[gid], row)
	}
	for _, g := range goals {
		g["artifacts"] = byGoal[g["id"].(string)]
	}
	return nil
}

func openProjectFileInRoot(dir, rawPath string) (*os.Root, *os.File, os.FileInfo, string, error) {
	cleaned := strings.TrimSpace(strings.ReplaceAll(rawPath, "\\", "/"))
	cleaned = strings.TrimPrefix(cleaned, "./")
	if cleaned == "" || cleaned == "." {
		return nil, nil, nil, "", errors.New("无效文件路径")
	}
	local := filepath.Clean(filepath.FromSlash(cleaned))
	if !filepath.IsLocal(local) || local == "." {
		return nil, nil, nil, "", errors.New("无效文件路径")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, nil, nil, "", errors.New("项目目录不可用")
	}
	f, err := root.Open(local)
	if err != nil {
		root.Close()
		if os.IsNotExist(err) {
			return nil, nil, nil, "", errors.New("文件不存在")
		}
		return nil, nil, nil, "", errors.New("无法读取文件")
	}
	info, err := f.Stat()
	if err != nil || info.IsDir() {
		f.Close()
		root.Close()
		return nil, nil, nil, "", errors.New("目标不是文件")
	}
	return root, f, info, filepath.ToSlash(local), nil
}

func resolveArtifactRelativePath(projectDir, cwd, rawPath string) (string, error) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return "", errors.New("path is required")
	}
	var candidates []string
	if filepath.IsAbs(trimmed) {
		rel, err := filepath.Rel(projectDir, filepath.Clean(trimmed))
		if err != nil {
			return "", errors.New("artifact path must stay inside the project directory")
		}
		candidates = append(candidates, filepath.ToSlash(rel))
	} else {
		norm := strings.TrimPrefix(strings.ReplaceAll(trimmed, "\\", "/"), "./")
		if cwdClean := strings.Trim(strings.ReplaceAll(strings.TrimSpace(cwd), "\\", "/"), "/"); cwdClean != "" && cwdClean != "." {
			candidates = append(candidates, cwdClean+"/"+norm)
		}
		candidates = append(candidates, norm)
	}
	for _, cand := range candidates {
		root, f, _, canonical, err := openProjectFileInRoot(projectDir, cand)
		if err == nil {
			f.Close()
			root.Close()
			return canonical, nil
		}
	}
	return "", errors.New("artifact file not found inside project directory")
}

func (a *app) recordArtifact(snap toolSessionSnapshot, raw json.RawMessage) (object, error) {
	var args struct {
		Path    string `json:"path"`
		Title   string `json:"title"`
		Summary string `json:"summary"`
	}
	if err := json.Unmarshal(raw, &args); err != nil {
		return nil, err
	}
	title := strings.Join(strings.Fields(strings.TrimSpace(args.Title)), " ")
	if title == "" {
		return nil, errors.New("title is required")
	}
	if utf8.RuneCountInString(title) > 80 {
		title = truncateRunes(title, 80)
	}
	summary := strings.Join(strings.Fields(strings.TrimSpace(args.Summary)), " ")
	if utf8.RuneCountInString(summary) > 160 {
		summary = truncateRunes(summary, 160)
	}

	var projectID, execRaw string
	if err := a.db.QueryRow("SELECT project,execution FROM goals WHERE id=?", snap.goal).Scan(&projectID, &execRaw); err != nil {
		return nil, errors.New("目标不存在")
	}
	projectDir, err := a.projectDir(projectID)
	if err != nil {
		return nil, err
	}
	var cfg execution
	_ = json.Unmarshal([]byte(execRaw), &cfg)
	canonical, err := resolveArtifactRelativePath(projectDir, cfg.Cwd, args.Path)
	if err != nil {
		return nil, err
	}
	kind := classifyFileKind(canonical)

	a.mu.Lock()
	defer a.mu.Unlock()
	s := snap.s
	if !snap.active || a.sessions[snap.goal] != s || s.turn != snap.turn || s.started.IsZero() || !s.busy || s.halted.Load() || s.ctx.Err() != nil {
		return nil, errors.New("no active execution turn")
	}
	now := time.Now().UnixMilli()
	_, err = a.db.Exec(`INSERT INTO goal_artifacts(goal,path,title,summary,kind,turn,created,updatedAt)
 VALUES(?,?,?,?,?,?,?,?)
 ON CONFLICT(goal,path) DO UPDATE SET
 title=excluded.title,summary=excluded.summary,kind=excluded.kind,turn=excluded.turn,updatedAt=excluded.updatedAt`,
		snap.goal, canonical, title, summary, kind, snap.turn, now, now)
	if err != nil {
		return nil, err
	}
	return object{
		"goal":      snap.goal,
		"path":      canonical,
		"title":     title,
		"summary":   summary,
		"kind":      kind,
		"turn":      snap.turn,
		"created":   now,
		"updatedAt": now,
	}, nil
}

func (a *app) deleteArtifact(goalID, relPath string) error {
	if strings.TrimSpace(goalID) == "" || strings.TrimSpace(relPath) == "" {
		return errors.New("无效参数")
	}
	_, err := a.db.Exec("DELETE FROM goal_artifacts WHERE goal=? AND path=?", goalID, relPath)
	return err
}

func (a *app) createFileTicket(projectID, relPath string) (object, error) {
	dir, err := a.projectDir(projectID)
	if err != nil {
		return nil, err
	}
	root, f, _, canonical, err := openProjectFileInRoot(dir, relPath)
	if err != nil {
		return nil, err
	}
	f.Close()
	root.Close()

	now := time.Now()
	ticket := rand.Text() + rand.Text()
	a.mu.Lock()
	for k, v := range a.fileTickets {
		if now.After(v.expires) {
			delete(a.fileTickets, k)
		}
	}
	if len(a.fileTickets) >= 256 {
		clear(a.fileTickets)
	}
	a.fileTickets[ticket] = fileTicket{
		project: projectID,
		path:    canonical,
		expires: now.Add(15 * time.Minute),
	}
	a.mu.Unlock()
	return object{"ticket": ticket}, nil
}

func (a *app) serveTicketedProjectFile(w http.ResponseWriter, r *http.Request, token string) {
	now := time.Now()
	a.mu.Lock()
	item, ok := a.fileTickets[token]
	if ok && now.After(item.expires) {
		delete(a.fileTickets, token)
		ok = false
	}
	a.mu.Unlock()
	if !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	a.serveProjectFilePath(w, r, item.project, item.path, false, r.URL.Query().Get("download") == "1")
}

func (a *app) serveProjectFile(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	a.serveProjectFilePath(w, r, q.Get("project"), q.Get("path"), q.Get("meta") == "1", q.Get("download") == "1")
}

func (a *app) serveProjectFilePath(w http.ResponseWriter, r *http.Request, projectID, relPath string, metaOnly, download bool) {
	dir, err := a.projectDir(projectID)
	if err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	root, f, info, canonical, err := openProjectFileInRoot(dir, relPath)
	if err != nil {
		status := http.StatusBadRequest
		if err.Error() == "文件不存在" {
			status = http.StatusNotFound
		}
		http.Error(w, err.Error(), status)
		return
	}
	defer root.Close()
	defer f.Close()

	var head [512]byte
	n, _ := f.Read(head[:])
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	name := filepath.Base(canonical)
	contentType, isText := detectProjectFileMime(name, head[:n])
	kind := classifyFileKind(name)
	if kind == "file" && isText {
		kind = "txt"
	}

	if metaOnly {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(object{
			"name":    name,
			"path":    canonical,
			"size":    info.Size(),
			"mime":    contentType,
			"kind":    kind,
			"text":    isText,
			"modTime": info.ModTime().UnixMilli(),
		})
		return
	}

	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("Cache-Control", "no-store")
	if download {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	} else {
		w.Header().Set("Content-Type", contentType)
	}
	http.ServeContent(w, r, name, info.ModTime(), f)
}
