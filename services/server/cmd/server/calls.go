package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	acp "github.com/coder/acp-go-sdk"
)

const (
	maxStreamRunes = 32768
	maxInputBytes  = 12 * 1024
	maxOutputBytes = 20 * 1024
	maxDiffRunes   = 4000
)

type activeStream struct {
	seq              int64
	kind             string // "thought" or "message"
	started          int64
	buf              strings.Builder
	runes            int
	truncated        bool
	truncatedFlushed bool
	lastFlush        time.Time
}

type streamClose struct {
	seq     int64
	kind    string
	output  string
	started int64
}

type callSnapshot struct {
	seq       int64
	name      string
	mcpServer string
	title     string
	toolKind  string
	status    string
	summary   string
	input     string
	output    string
	started   int64
	ended     bool
}

func hasRawJSON(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && string(trimmed) != "null" && string(trimmed) != "{}"
}

type toolDiff struct {
	Path    string `json:"path"`
	OldText string `json:"oldText,omitempty"`
	NewText string `json:"newText"`
}

func (st *activeStream) appendText(text string) {
	if st.truncated || text == "" {
		return
	}
	count := utf8.RuneCountInString(text)
	if st.runes+count <= maxStreamRunes {
		st.buf.WriteString(text)
		st.runes += count
		return
	}
	remain := maxStreamRunes - st.runes
	if remain > 0 {
		st.buf.WriteString(truncateRunes(text, remain))
		st.runes = maxStreamRunes
	}
	st.truncated = true
}

func (s *session) upsertStreamStep(goal string, turn, seq int64, kind, status, output string, started, ended int64) {
	var endVal any
	if ended > 0 {
		endVal = ended
	}
	if _, err := s.a.db.Exec(`INSERT INTO turn_steps(goal,turn,seq,kind,status,output,started,ended)
		SELECT ?,?,?,?,CASE WHEN t.ended IS NOT NULL AND ? IS NULL THEN 'interrupted' ELSE ? END,?,?,coalesce(?,t.ended)
		FROM turns t WHERE t.goal=? AND t.turn=?
		ON CONFLICT(goal,turn,seq) DO UPDATE SET
			output=CASE WHEN length(excluded.output)>=length(turn_steps.output) THEN excluded.output ELSE turn_steps.output END,
			status=CASE WHEN turn_steps.ended IS NOT NULL THEN turn_steps.status ELSE excluded.status END,
			ended=coalesce(turn_steps.ended,excluded.ended)`,
		goal, turn, seq, kind, endVal, status, output, started, endVal, goal, turn); err != nil {
		log.Print("保存执行步骤失败: ", err)
	}
}

func (s *session) popStreamLocked() *streamClose {
	if s.stream == nil {
		return nil
	}
	closed := &streamClose{
		seq:     s.stream.seq,
		kind:    s.stream.kind,
		output:  s.stream.buf.String(),
		started: s.stream.started,
	}
	s.stream = nil
	return closed
}

func (s *session) appendStreamLocked(kind, text string, nowTime time.Time, now int64) (closed *streamClose, flushSeq int64, flushOut string, flushStart int64, opened bool) {
	if s.stream != nil && s.stream.kind != kind {
		closed = s.popStreamLocked()
	}
	if s.stream == nil {
		s.stepSeq++
		s.stream = &activeStream{seq: s.stepSeq, kind: kind, started: now}
		opened = true
	}
	s.stream.appendText(text)
	if (!s.stream.truncated || !s.stream.truncatedFlushed) &&
		(s.stream.lastFlush.IsZero() || nowTime.Sub(s.stream.lastFlush) >= time.Second) {
		s.stream.lastFlush = nowTime
		if s.stream.truncated {
			s.stream.truncatedFlushed = true
		}
		flushSeq = s.stream.seq
		flushOut = s.stream.buf.String()
		flushStart = s.stream.started
	}
	return
}

func (s *session) trackThought(sid acp.SessionId, text string) error {
	if text == "" {
		return nil
	}
	nowTime := time.Now()
	now := nowTime.UnixMilli()

	var goal string
	var turn int64
	var closed *streamClose
	var flushSeq, flushStart int64
	var flushOut string
	var notify bool

	s.a.mu.Lock()
	if !s.started.IsZero() && s.sid == sid && s.a.sessions[s.goal] == s {
		goal, turn = s.goal, s.turn
		closed, flushSeq, flushOut, flushStart, notify = s.appendStreamLocked("thought", text, nowTime, now)
	}
	s.a.mu.Unlock()

	if turn == 0 {
		return nil
	}
	if closed != nil {
		s.upsertStreamStep(goal, turn, closed.seq, closed.kind, "completed", closed.output, closed.started, now)
	}
	if flushSeq > 0 {
		s.upsertStreamStep(goal, turn, flushSeq, "thought", "in_progress", flushOut, flushStart, 0)
	}
	if notify {
		s.a.notify()
	}
	return nil
}

func (s *session) trackMessage(sid acp.SessionId, text string) error {
	if text == "" {
		return nil
	}
	nowTime := time.Now()
	now := nowTime.UnixMilli()

	var goal string
	var turn int64
	var closed *streamClose
	var flushSeq, flushStart int64
	var flushOut string
	var flushBody string
	var flushReply, notify bool

	s.a.mu.Lock()
	if !s.started.IsZero() && s.sid == sid && s.a.sessions[s.goal] == s {
		goal, turn = s.goal, s.turn
		if s.needBreak {
			s.needBreak = false
			if s.reply.Len() > 0 && !strings.HasPrefix(text, "\n") {
				cur := s.reply.String()
				if !strings.HasSuffix(cur, "\n\n") {
					if strings.HasSuffix(cur, "\n") {
						s.reply.WriteByte('\n')
					} else {
						s.reply.WriteString("\n\n")
					}
				}
			}
		}
		s.reply.WriteString(text)
		closed, flushSeq, flushOut, flushStart, notify = s.appendStreamLocked("message", text, nowTime, now)
		if s.lastFlush.IsZero() || nowTime.Sub(s.lastFlush) >= time.Second {
			s.lastFlush = nowTime
			flushBody = s.reply.String()
			flushReply = true
		}
	}
	s.a.mu.Unlock()

	if turn == 0 {
		return nil
	}
	if closed != nil {
		s.upsertStreamStep(goal, turn, closed.seq, closed.kind, "completed", closed.output, closed.started, now)
	}
	if flushSeq > 0 {
		s.upsertStreamStep(goal, turn, flushSeq, "message", "in_progress", flushOut, flushStart, 0)
	}
	if flushReply {
		if _, err := s.a.db.Exec("UPDATE turns SET firstReply=coalesce(firstReply,?),body=? WHERE goal=? AND turn=? AND ended IS NULL", now, flushBody, goal, turn); err != nil {
			log.Print("保存轮次回复失败: ", err)
		}
		notify = true
	}
	if notify {
		s.a.notify()
	}
	return nil
}

// Only collect live ACP events. Session load can replay the complete history.
func (s *session) trackCall(n acp.SessionNotification) error {
	var id acp.ToolCallId
	var name, title string
	var status acp.ToolCallStatus
	var kind acp.ToolKind
	var locations []acp.ToolCallLocation
	var rawInput, rawOutput json.RawMessage
	var content []acp.ToolCallContent

	if c := n.Update.ToolCall; c != nil {
		id, title, kind, status = c.ToolCallId, c.Title, c.Kind, c.Status
		if c.Name != nil {
			name = strings.TrimSpace(*c.Name)
		}
		locations = c.Locations
		rawInput = c.RawInput
		rawOutput = c.RawOutput
		content = c.Content
	} else {
		c := n.Update.ToolCallUpdate
		id = c.ToolCallId
		if v, ok := c.Name.Value(); ok {
			name = strings.TrimSpace(v)
		}
		title, _ = c.Title.Value()
		kind, _ = c.Kind.Value()
		status, _ = c.Status.Value()
		locations, _ = c.Locations.Value()
		rawInput, _ = c.RawInput.Value()
		rawOutput, _ = c.RawOutput.Value()
		content, _ = c.Content.Value()
	}
	if id == "" {
		return nil
	}

	var mcpServer string
	name, mcpServer, rawInput = unwrapMCPWrapper(name, rawInput)
	title, _, _ = strings.Cut(strings.TrimSpace(title), "\n")
	title = truncateRunes(title, 160)
	name = truncateRunes(name, 120)
	kindStr := string(kind)
	statusStr := string(status)
	isEnded := status == acp.ToolCallStatusCompleted || status == acp.ToolCallStatusFailed
	key := string(id)
	now := time.Now().UnixMilli()

	s.a.mu.Lock()
	if s.started.IsZero() || n.SessionId != s.sid || s.a.sessions[s.goal] != s {
		s.a.mu.Unlock()
		return nil
	}
	dir := s.dir
	goal, turn := s.goal, s.turn
	if s.callState == nil {
		s.callState = make(map[string]callSnapshot)
	}
	prev := s.callState[key]
	s.a.mu.Unlock()

	// Do JSON normalization and summary extraction outside a.mu.
	effName := name
	if effName == "" {
		effName = prev.name
	}
	effTitle := title
	if effTitle == "" {
		effTitle = prev.title
	}
	effKind := kindStr
	if effKind == "" {
		effKind = prev.toolKind
	}
	isExec := isExecuteTool(effName, effTitle, effKind)
	inputStr := extractToolInput(rawInput, locations, dir)
	outputStr := extractToolOutput(rawOutput, content, dir, isExec)
	summaryStr := summarizeTool(effName, effTitle, effKind, rawInput, locations, dir)

	var snap callSnapshot
	var closed *streamClose
	var notify bool

	s.a.mu.Lock()
	if s.started.IsZero() || n.SessionId != s.sid || s.a.sessions[s.goal] != s || s.turn != turn {
		s.a.mu.Unlock()
		return nil
	}
	if cur, ok := s.callState[key]; ok {
		next := cur
		if name != "" {
			next.name = name
			// A named update replaces the previous identity, including its server.
			next.mcpServer = mcpServer
		}
		if title != "" && (cur.title == "" || cur.title == cur.name) {
			next.title = title
		}
		if kindStr != "" {
			next.toolKind = kindStr
		}
		if !cur.ended && statusStr != "" {
			next.status = statusStr
		}
		if inputStr != "" {
			next.input = inputStr
		}
		if outputStr != "" {
			next.output = outputStr
		}
		if summaryStr != "" && (next.summary == "" || hasRawJSON(rawInput) || len(locations) > 0) {
			next.summary = summaryStr
		}
		next.ended = cur.ended || isEnded
		if next == cur {
			s.a.mu.Unlock()
			return nil
		}
		s.callState[key] = next
		snap = next
		notify = !cur.ended && next.ended
	} else {
		closed = s.popStreamLocked()
		if s.reply.Len() > 0 {
			s.needBreak = true
		}
		s.stepSeq++
		initialStatus := statusStr
		if initialStatus == "" {
			initialStatus = "pending"
		}
		snap = callSnapshot{
			seq:       s.stepSeq,
			name:      name,
			mcpServer: mcpServer,
			title:     title,
			toolKind:  kindStr,
			status:    initialStatus,
			summary:   summaryStr,
			input:     inputStr,
			output:    outputStr,
			started:   now,
			ended:     isEnded,
		}
		s.callState[key] = snap
		notify = true
	}
	s.a.mu.Unlock()

	if closed != nil {
		s.upsertStreamStep(goal, turn, closed.seq, closed.kind, "completed", closed.output, closed.started, now)
	}
	var endedVal any
	if snap.ended {
		endedVal = now
	}
	_, err := s.a.db.Exec(`INSERT INTO turn_steps(goal,turn,seq,kind,call,name,title,toolKind,status,summary,input,output,started,ended)
		SELECT ?,?,?,'tool',?,?,?,?,CASE WHEN t.ended IS NOT NULL AND ? IS NULL THEN 'interrupted' ELSE ? END,?,?,?,?,coalesce(?,t.ended)
		FROM turns t WHERE t.goal=? AND t.turn=?
		ON CONFLICT(goal,turn,seq) DO UPDATE SET
			name=coalesce(nullif(excluded.name,''),turn_steps.name),
			title=coalesce(nullif(excluded.title,''),turn_steps.title),
			toolKind=coalesce(nullif(excluded.toolKind,''),turn_steps.toolKind),
			status=CASE WHEN turn_steps.ended IS NOT NULL THEN turn_steps.status ELSE excluded.status END,
			summary=coalesce(nullif(excluded.summary,''),turn_steps.summary),
			input=coalesce(nullif(excluded.input,''),turn_steps.input),
			output=coalesce(nullif(excluded.output,''),turn_steps.output),
			ended=coalesce(turn_steps.ended,excluded.ended)`,
		goal, turn, snap.seq, string(id), snap.name, snap.title, snap.toolKind, endedVal, snap.status, snap.summary, snap.input, snap.output, snap.started, endedVal, goal, turn)
	if err == nil && notify {
		s.a.notify()
	}
	return err
}

func unwrapMCPWrapper(name string, raw json.RawMessage) (string, string, json.RawMessage) {
	var mcpServer string
	if rest, ok := strings.CutPrefix(name, "mcp__"); ok {
		if server, _, split := strings.Cut(rest, "__"); split {
			mcpServer = server
		}
	}
	if name != "call_mcp_tool" || len(bytes.TrimSpace(raw)) == 0 {
		return name, mcpServer, raw
	}
	var wrap struct {
		ServerName string          `json:"ServerName"`
		Server     string          `json:"server_name"`
		ToolName   string          `json:"ToolName"`
		Tool       string          `json:"tool_name"`
		Arguments  json.RawMessage `json:"Arguments"`
		Args       json.RawMessage `json:"arguments"`
	}
	if json.Unmarshal(raw, &wrap) != nil {
		return name, mcpServer, raw
	}
	server := firstNonEmpty(wrap.ServerName, wrap.Server)
	tool := firstNonEmpty(wrap.ToolName, wrap.Tool)
	if server != "" {
		mcpServer = server
	}
	if server != "" && tool != "" {
		name = server + "/" + tool
	} else if tool != "" {
		name = tool
	}
	if len(bytes.TrimSpace(wrap.Arguments)) > 0 && string(bytes.TrimSpace(wrap.Arguments)) != "null" {
		raw = wrap.Arguments
	} else if len(bytes.TrimSpace(wrap.Args)) > 0 && string(bytes.TrimSpace(wrap.Args)) != "null" {
		raw = wrap.Args
	}
	return name, mcpServer, raw
}

func isExecuteTool(name, title, kind string) bool {
	if kind == string(acp.ToolKindExecute) {
		return true
	}
	low := strings.ToLower(firstNonEmpty(name, title))
	for _, needle := range []string{"exec", "bash", "shell", "command", "terminal"} {
		if strings.Contains(low, needle) {
			return true
		}
	}
	return false
}

func shortenPath(p, dir string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	if dir != "" && filepath.IsAbs(p) {
		if rel, err := filepath.Rel(dir, p); err == nil && rel != "." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && rel != ".." {
			return filepath.ToSlash(rel)
		}
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" && strings.HasPrefix(p, home+string(filepath.Separator)) {
		return "~" + filepath.ToSlash(strings.TrimPrefix(p, home))
	}
	return p
}

func formatCommandValue(v any) string {
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case []any:
		parts := make([]string, 0, len(x))
		for _, item := range x {
			if s, ok := item.(string); ok {
				parts = append(parts, s)
			}
		}
		if len(parts) >= 3 && (parts[0] == "bash" || parts[0] == "/bin/bash" || parts[0] == "sh" || parts[0] == "/bin/sh" || parts[0] == "zsh" || parts[0] == "/bin/zsh") && (parts[1] == "-lc" || parts[1] == "-c") {
			return strings.TrimSpace(parts[2])
		}
		return strings.TrimSpace(strings.Join(parts, " "))
	default:
		return ""
	}
}

func singleLine(s string, maxLen int) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	fields := strings.Fields(s)
	return truncateRunes(strings.Join(fields, " "), maxLen)
}

func summarizeTool(name, title, kind string, rawInput json.RawMessage, locations []acp.ToolCallLocation, dir string) string {
	var args map[string]any
	if len(bytes.TrimSpace(rawInput)) > 0 {
		_ = json.Unmarshal(rawInput, &args)
	}
	lowName := strings.ToLower(firstNonEmpty(name, title))

	// 1. One IDE / MemoryH built-in MCP tools
	if strings.Contains(lowName, "upsert_key_result") && args != nil {
		return singleLine(stringField(args, "description")+" "+stringField(args, "progress"), 140)
	}
	if strings.Contains(lowName, "set_goal_summary") && args != nil {
		return singleLine(stringField(args, "progress"), 60)
	}
	if strings.Contains(lowName, "record_event") && args != nil {
		if t := singleLine(stringField(args, "text"), 140); t != "" {
			return t
		}
	}
	if strings.Contains(lowName, "add_comment") && args != nil {
		if b := singleLine(stringField(args, "body"), 140); b != "" {
			return b
		}
	}
	if strings.Contains(lowName, "memory_recall") && args != nil {
		if q := singleLine(stringField(args, "query"), 140); q != "" {
			return q
		}
	}
	if (strings.Contains(lowName, "memory_remember") || strings.Contains(lowName, "memory_forget")) && args != nil {
		if k := singleLine(firstNonEmpty(stringField(args, "key"), stringField(args, "body")), 140); k != "" {
			return k
		}
	}

	// 2. Shell / Execute commands
	if isExecuteTool(name, title, kind) && args != nil {
		for _, k := range []string{"cmd", "command", "CommandLine", "script", "input"} {
			if v, ok := args[k]; ok {
				if cmd := singleLine(formatCommandValue(v), 140); cmd != "" {
					return cmd
				}
			}
		}
	}

	// 3. Locations (file path + optional line)
	if len(locations) > 0 && strings.TrimSpace(locations[0].Path) != "" {
		p := shortenPath(locations[0].Path, dir)
		if locations[0].Line != nil && *locations[0].Line > 0 {
			p = fmt.Sprintf("%s:%d", p, *locations[0].Line)
		}
		if len(locations) > 1 {
			p = fmt.Sprintf("%s (+%d)", p, len(locations)-1)
		}
		return truncateRunes(p, 140)
	}

	// 4. Common semantic input keys
	if args != nil {
		for _, k := range []string{"path", "file_path", "filePath", "TargetFile", "AbsolutePath", "filename", "file", "DirectoryPath", "SearchPath"} {
			if p := stringField(args, k); p != "" {
				return truncateRunes(shortenPath(p, dir), 140)
			}
		}
		for _, k := range []string{"query", "Query", "pattern", "Pattern", "regex", "glob", "url", "Url", "uri", "q", "prompt", "task", "text"} {
			if v := singleLine(stringField(args, k), 140); v != "" {
				return v
			}
		}
		for _, k := range []string{"cmd", "command", "CommandLine"} {
			if v, ok := args[k]; ok {
				if cmd := singleLine(formatCommandValue(v), 140); cmd != "" {
					return cmd
				}
			}
		}
	}

	// 5. Informative title when it carries detail beyond the tool name
	if title != "" && !strings.EqualFold(title, name) && !isGenericToolName(title) {
		return truncateRunes(title, 140)
	}
	return ""
}

func isGenericToolName(s string) bool {
	s = strings.TrimSpace(s)
	if s == "" {
		return true
	}
	if strings.Contains(s, " ") {
		return false
	}
	for _, r := range s {
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' || r == ':' || r == '/' || r == '.') {
			return false
		}
	}
	return true
}

func stringField(m map[string]any, key string) string {
	v, ok := m[key]
	if !ok {
		return ""
	}
	s, _ := v.(string)
	return strings.TrimSpace(s)
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func extractToolInput(raw json.RawMessage, locations []acp.ToolCallLocation, dir string) string {
	if hasRawJSON(raw) {
		return compactJSON(bytes.TrimSpace(raw), maxInputBytes, false)
	}
	if len(locations) > 0 {
		locs := make([]string, 0, len(locations))
		for _, l := range locations {
			p := shortenPath(l.Path, dir)
			if l.Line != nil && *l.Line > 0 {
				p = fmt.Sprintf("%s:%d", p, *l.Line)
			}
			if p != "" {
				locs = append(locs, p)
			}
		}
		if len(locs) == 1 {
			b, _ := json.Marshal(map[string]any{"path": locs[0]})
			return string(b)
		}
		if len(locs) > 1 {
			b, _ := json.Marshal(map[string]any{"paths": locs})
			return string(b)
		}
	}
	return ""
}

func extractToolOutput(raw json.RawMessage, content []acp.ToolCallContent, dir string, isExec bool) string {
	var texts []string
	var diffs []toolDiff
	for _, item := range content {
		if item.Diff != nil {
			d := toolDiff{
				Path:    shortenPath(item.Diff.Path, dir),
				NewText: truncateRunes(item.Diff.NewText, maxDiffRunes),
			}
			if item.Diff.OldText != nil {
				d.OldText = truncateRunes(*item.Diff.OldText, maxDiffRunes)
			}
			diffs = append(diffs, d)
		} else if item.Content != nil && item.Content.Content.Text != nil && item.Content.Content.Text.Text != "" {
			texts = append(texts, item.Content.Content.Text.Text)
		}
	}

	if hasRawJSON(raw) {
		trimmed := bytes.TrimSpace(raw)
		if len(diffs) == 0 {
			return compactJSON(trimmed, maxOutputBytes, isExec)
		}
		var val any
		if json.Unmarshal(trimmed, &val) == nil {
			if obj, ok := val.(map[string]any); ok {
				obj["_diffs"] = diffs
				if b, err := json.Marshal(obj); err == nil {
					return compactJSON(b, maxOutputBytes, isExec)
				}
			}
			if b, err := json.Marshal(map[string]any{"output": val, "_diffs": diffs}); err == nil {
				return compactJSON(b, maxOutputBytes, isExec)
			}
		}
		return compactJSON(trimmed, maxOutputBytes, isExec)
	}
	if len(texts) == 0 && len(diffs) == 0 {
		return ""
	}
	obj := map[string]any{}
	if len(texts) > 0 {
		joined := strings.Join(texts, "\n")
		if isExec {
			obj["output"] = joined
		} else {
			obj["text"] = joined
		}
	}
	if len(diffs) > 0 {
		obj["_diffs"] = diffs
	}
	b, err := json.Marshal(obj)
	if err != nil {
		return ""
	}
	return compactJSON(b, maxOutputBytes, isExec)
}

func isTailKey(key string) bool {
	switch strings.ToLower(key) {
	case "stdout", "stderr", "output", "aggregated_output", "formatted_output", "logs", "log":
		return true
	default:
		return false
	}
}

func truncateTailRunes(s string, maxLen int) string {
	if maxLen <= 0 || utf8.RuneCountInString(s) <= maxLen {
		return s
	}
	runes := []rune(s)
	return "…\n" + string(runes[len(runes)-maxLen:])
}

func trimJSONValue(v any, key string, strLimit, arrLimit int, tailDefault bool) any {
	switch x := v.(type) {
	case string:
		if utf8.RuneCountInString(x) <= strLimit {
			return x
		}
		if tailDefault || isTailKey(key) {
			return truncateTailRunes(x, strLimit)
		}
		return truncateRunes(x, strLimit) + "…"
	case []any:
		limit := len(x)
		overflow := 0
		if limit > arrLimit {
			overflow = limit - arrLimit
			limit = arrLimit
		}
		out := make([]any, 0, limit+1)
		for i := 0; i < limit; i++ {
			out = append(out, trimJSONValue(x[i], key, strLimit, arrLimit, tailDefault))
		}
		if overflow > 0 {
			out = append(out, fmt.Sprintf("… (+%d items)", overflow))
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			out[k] = trimJSONValue(val, k, strLimit, arrLimit, isTailKey(k))
		}
		return out
	default:
		return v
	}
}

func compactJSON(raw json.RawMessage, maxBytes int, tailDefault bool) string {
	var val any
	if err := json.Unmarshal(raw, &val); err != nil {
		text := strings.TrimSpace(string(raw))
		if tailDefault {
			return truncateTailRunes(text, 4000)
		}
		return truncateRunes(text, 4000)
	}
	if len(raw) <= maxBytes {
		if b, err := json.Marshal(val); err == nil && len(b) <= maxBytes {
			return string(b)
		}
	}
	for _, pass := range [][2]int{{4000, 40}, {1400, 20}, {480, 10}} {
		trimmed := trimJSONValue(val, "", pass[0], pass[1], tailDefault)
		if b, err := json.Marshal(trimmed); err == nil && len(b) <= maxBytes {
			return string(b)
		}
	}
	preview := string(raw)
	if tailDefault {
		preview = truncateTailRunes(preview, 2000)
	} else {
		preview = truncateRunes(preview, 2000)
	}
	b, _ := json.Marshal(map[string]any{"_truncated": true, "preview": preview})
	return string(b)
}
