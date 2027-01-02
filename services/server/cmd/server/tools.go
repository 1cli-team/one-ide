package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

func isNotificationID(id json.RawMessage) bool {
	trimmed := bytes.TrimSpace(id)
	return len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null"))
}

func bridgeError(line []byte, code int, message string) {
	var msg struct {
		ID json.RawMessage `json:"id"`
	}
	if json.Unmarshal(line, &msg) != nil || isNotificationID(msg.ID) {
		return
	}
	_ = json.NewEncoder(os.Stdout).Encode(object{
		"jsonrpc": "2.0",
		"id":      msg.ID,
		"error":   object{"code": code, "message": message},
	})
}

// Each adapter starts this binary in stdio mode. It only gets a random,
// revocable session credential, never the desktop API credential.
func bridge(path string) {
	in := bufio.NewReaderSize(os.Stdin, 64<<10)
	client := http.Client{Timeout: 20 * time.Second}
	if path == "/memory-mcp" {
		client.Timeout = 4 * time.Minute
	}
	endpoint := os.Getenv("ONE_IDE_ENDPOINT") + path
	auth := "Bearer " + os.Getenv("ONE_IDE_SCOPE")
	for {
		line, err := in.ReadBytes('\n')
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			req, reqErr := http.NewRequest("POST", endpoint, bytes.NewReader(trimmed))
			if reqErr != nil {
				bridgeError(trimmed, -32603, reqErr.Error())
			} else {
				req.Header.Set("Authorization", auth)
				res, doErr := client.Do(req)
				if doErr != nil {
					bridgeError(trimmed, -32000, doErr.Error())
				} else {
					body, readErr := io.ReadAll(res.Body)
					res.Body.Close()
					if res.StatusCode == 200 && readErr == nil {
						body = bytes.TrimRight(body, "\r\n")
						if len(body) > 0 {
							_, _ = os.Stdout.Write(append(body, '\n'))
						}
					} else if res.StatusCode != 204 {
						msg := strings.TrimSpace(string(body))
						if msg == "" {
							msg = http.StatusText(res.StatusCode)
						}
						bridgeError(trimmed, -32000, msg)
					}
				}
			}
		}
		if err != nil {
			return
		}
	}
}

type turnEvent struct {
	ID      string `json:"id"`
	Goal    string `json:"goal"`
	Turn    int64  `json:"turn"`
	Kind    string `json:"kind"`
	Text    string `json:"text"`
	Created int64  `json:"created"`
}

type toolArguments struct {
	Body   string
	TurnID string
	Kind   string
	Text   string
}

func truncateRunes(s string, max int) string {
	s = strings.TrimSpace(s)
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return strings.TrimSpace(string(runes[:max]))
}

func cleanEventText(raw string) string {
	line := strings.Join(strings.Fields(raw), " ")
	line = strings.TrimLeft(line, "-*•· ")
	return truncateRunes(line, 100)
}

func toolAnnotations(readOnly bool) object {
	return object{
		"readOnlyHint":    readOnly,
		"destructiveHint": false,
		"idempotentHint":  readOnly,
		"openWorldHint":   false,
	}
}

var mcpTools = []object{
	okrTool("upsert_key_result", "Create or refresh one measured key result in the current goal. Use single lines, reuse keys and read versions via get_goal.", resultFields, "key", "description", "progress", "status"),
	okrTool("set_goal_summary", "Refresh all three single-line conclusions with confirmed facts after checking the latest results. To reconfirm unchanged text, submit it with the current summary version. This does not change goal status.", summaryFields, "progress", "decision", "nextFocus"),
	{
		"name":        "get_project",
		"description": "Read the current project",
		"annotations": toolAnnotations(true),
		"inputSchema": object{"type": "object", "properties": object{}, "required": []string{}},
	},
	{
		"name":        "list_goals",
		"description": "List goals in the project",
		"annotations": toolAnnotations(true),
		"inputSchema": object{"type": "object", "properties": object{}, "required": []string{}},
	},
	{
		"name":        "get_goal",
		"description": "Read goal[0].okr (keyResults, summary, versions and optional recentFailures with consecutive failure count and latest failed turn) and the latest 20 turns. Verify okr.unfinishedTurn events from a failed or interrupted run before repeating work. If summaryNeedsReview is true, a result changed after the summary. An empty board may include goal[0].lastTurnSummary as historical context to verify.",
		"annotations": toolAnnotations(true),
		"inputSchema": object{"type": "object", "properties": object{}, "required": []string{}},
	},
	{
		"name":        "list_comments",
		"description": "Read comments on this goal and its execution turns",
		"annotations": toolAnnotations(true),
		"inputSchema": object{"type": "object", "properties": object{}, "required": []string{}},
	},
	{
		"name":        "add_comment",
		"description": "Ask the user a question or respond on this goal",
		"annotations": toolAnnotations(false),
		"inputSchema": object{
			"type": "object",
			"properties": object{
				"body":   object{"type": "string"},
				"turnId": object{"type": "string", "description": "Optional execution turn ID"},
			},
			"required": []string{"body"},
		},
	},
	{
		"name":        "record_event",
		"description": "Append one brief one-sentence record to the current execution turn (judgment, decision, action, or summary). Call progressively during the turn whenever you make a key judgment, choice, concrete action, or milestone summary. Strictly ONE short sentence (<= 60 chars, max 100 chars); no paragraphs.",
		"annotations": toolAnnotations(false),
		"inputSchema": object{
			"type": "object",
			"properties": object{
				"kind": object{
					"type":        "string",
					"enum":        []string{"judgment", "decision", "action", "summary"},
					"description": "Event type: judgment (判断/结论), decision (选择/取舍), action (行为/具体完成的动作), summary (一句话总结).",
				},
				"text": object{
					"type":        "string",
					"description": "Strictly ONE short plain sentence (<= 60 chars preferred, max 100 chars). No multi-sentence paragraphs, no markdown bullets.",
				},
			},
			"required": []string{"kind", "text"},
		},
	},
	{
		"name":        "record_artifact",
		"description": "Register or update a key deliverable file produced by this goal (audio, video, image, document, report, web page, script, etc.) so the user can directly open and preview it in the right-hand Artifacts panel. Re-recording the same path updates it in place.",
		"annotations": toolAnnotations(false),
		"inputSchema": object{
			"type": "object",
			"properties": object{
				"path": object{
					"type":        "string",
					"description": "Path to an existing file inside the project (relative to workspace or project root).",
				},
				"title": object{
					"type":        "string",
					"description": "Short human-readable display title (<= 80 chars, single line).",
				},
				"summary": object{
					"type":        "string",
					"description": "Optional brief one-line description of what this artifact contains or what changed (<= 160 chars).",
				},
			},
			"required": []string{"path", "title"},
		},
	},
}

type toolSessionSnapshot struct {
	s      *session
	goal   string
	agent  string
	thread string
	turn   int64
	active bool
}

func (a *app) tool(w http.ResponseWriter, r *http.Request) {
	var msg struct {
		ID     json.RawMessage
		Method string
		Params struct {
			Name      string
			Arguments json.RawMessage
		}
	}
	if json.NewDecoder(r.Body).Decode(&msg) != nil {
		w.WriteHeader(400)
		return
	}
	if isNotificationID(msg.ID) {
		w.WriteHeader(204)
		return
	}
	var snap toolSessionSnapshot
	a.mu.Lock()
	for _, item := range a.sessions {
		if r.Header.Get("Authorization") == "Bearer "+item.key {
			snap = toolSessionSnapshot{
				s:      item,
				goal:   item.goal,
				agent:  item.agent,
				thread: item.thread,
				turn:   item.turn,
				active: item.turn > 0 && !item.started.IsZero(),
			}
			break
		}
	}
	a.mu.Unlock()
	if snap.s == nil {
		w.WriteHeader(403)
		return
	}
	resp := object{"jsonrpc": "2.0", "id": msg.ID}
	switch msg.Method {
	case "initialize":
		resp["result"] = object{"protocolVersion": "2025-06-18", "capabilities": object{"tools": object{}}, "serverInfo": object{"name": "one-ide", "version": "0.1.0"}}
	case "ping":
		resp["result"] = object{}
	case "tools/list":
		resp["result"] = object{"tools": mcpTools}
	case "tools/call":
		data, err := a.call(snap, msg.Params.Name, msg.Params.Arguments)
		raw, _ := json.Marshal(data)
		content := string(raw)
		if err != nil {
			content = err.Error()
		} else if msg.Params.Name == "add_comment" || msg.Params.Name == "record_event" || msg.Params.Name == "record_artifact" || msg.Params.Name == "upsert_key_result" || msg.Params.Name == "set_goal_summary" {
			a.notify()
		}
		resp["result"] = object{"content": []object{{"type": "text", "text": content}}, "isError": err != nil}
	default:
		resp["error"] = object{"code": -32601, "message": "Unknown method"}
	}
	_ = json.NewEncoder(w).Encode(resp)
}

func (a *app) call(snap toolSessionSnapshot, name string, raw json.RawMessage) (any, error) {
	if name == "upsert_key_result" || name == "set_goal_summary" {
		return a.writeOKR(snap, name, raw)
	}
	if name == "record_artifact" {
		return a.recordArtifact(snap, raw)
	}
	var args toolArguments
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &args); err != nil {
			return nil, err
		}
	}
	switch name {
	case "get_project":
		return a.rows("SELECT * FROM projects WHERE id=(SELECT project FROM goals WHERE id=?)", snap.goal)
	case "list_goals":
		return a.rows("SELECT id,title,status,agent FROM goals WHERE project=(SELECT project FROM goals WHERE id=?)", snap.goal)
	case "get_goal":
		g, err := a.goalWithOKR(snap.goal)
		if err != nil {
			return nil, err
		}
		p, err := a.rows("SELECT id,turn,source,started,ended,status FROM turns WHERE goal=? ORDER BY turn DESC LIMIT 20", snap.goal)
		if err == nil && len(p) > 0 {
			minTurn := p[len(p)-1]["turn"].(int64)
			evRows, evErr := a.rows("SELECT turn,kind,text,created FROM turn_events WHERE goal=? AND turn>=? ORDER BY created ASC, rowid ASC", snap.goal, minTurn)
			byTurn := map[int64][]object{}
			if evErr == nil {
				for _, ev := range evRows {
					tnum := ev["turn"].(int64)
					byTurn[tnum] = append(byTurn[tnum], object{"kind": ev["kind"], "text": ev["text"], "created": ev["created"]})
				}
			}
			for _, t := range p {
				if list := byTurn[t["turn"].(int64)]; len(list) > 0 {
					t["events"] = list
				}
			}
		}
		return object{"goal": g, "turns": p}, err
	case "list_comments":
		return readComments(a.db, "c.goal=?", snap.goal)
	case "add_comment":
		if strings.TrimSpace(args.Body) != "" {
			if snap.thread != "" {
				return snap.s.replyToComment(snap.thread, args.Body)
			}
			id, err := a.addCommentWithAttachments(input{ID: snap.goal, TurnID: args.TurnID, Body: args.Body}, snap.agent, "", nil)
			return object{"id": id}, err
		}
	case "record_event":
		if !snap.active {
			return nil, errors.New("no active execution turn")
		}
		kind := strings.TrimSpace(args.Kind)
		switch kind {
		case "action", "decision", "judgment", "summary":
		default:
			return nil, errors.New("kind must be judgment, decision, action, or summary")
		}
		text := cleanEventText(args.Text)
		if text == "" {
			return nil, errors.New("text is required")
		}
		ev := turnEvent{
			ID:      rand.Text(),
			Goal:    snap.goal,
			Turn:    snap.turn,
			Kind:    kind,
			Text:    text,
			Created: time.Now().UnixMilli(),
		}
		if _, err := a.db.Exec(
			"INSERT INTO turn_events(id,goal,turn,kind,text,created) VALUES(?,?,?,?,?,?)",
			ev.ID, ev.Goal, ev.Turn, ev.Kind, ev.Text, ev.Created,
		); err != nil {
			return nil, err
		}
		return ev, nil
	}
	return nil, errors.New("unsupported tool or invalid arguments")
}
