package main

import (
	"crypto/rand"
	"log"
	"time"

	acp "github.com/coder/acp-go-sdk"
)

// Allocate the number and the record together, immediately before ACP Prompt.
// Called under a.mu.
func (s *session) startTurn(source, prompt string) (chan struct{}, error) {
	tx, err := s.a.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var turn int64
	err = tx.QueryRow(`INSERT INTO goal_usage(goal,turns) VALUES(?,1)
 ON CONFLICT(goal) DO UPDATE SET turns=turns+1 RETURNING turns`, s.goal).Scan(&turn)
	if err != nil {
		return nil, err
	}
	started := time.Now()
	if _, err = tx.Exec("INSERT INTO turns(id,goal,turn,source,started,prompt,commentId) VALUES(?,?,?,?,?,?,NULLIF(?,''))", rand.Text(), s.goal, turn, source, started.UnixMilli(), prompt, s.comment); err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	turnDone := make(chan struct{})
	s.reply.Reset()
	s.commentReply = ""
	s.callState = nil
	s.stream = nil
	s.stepSeq = 0
	s.needBreak = false
	s.turnDone = turnDone
	s.started, s.lastFlush, s.turn = started, time.Time{}, turn
	return turnDone, nil
}

// A pause stops the clock immediately. The cancelled prompt can still return
// its token count after the session was detached.
func (s *session) finishTurn(usage *acp.Usage, status string, cause error) {
	var elapsed, tokens int64
	var timed, reported int
	if !s.started.IsZero() {
		now := time.Now().UnixMilli()
		elapsed, timed = time.Since(s.started).Milliseconds(), 1
		reason := ""
		if cause != nil {
			reason = cause.Error()
		}
		if _, err := s.a.db.Exec("UPDATE turns SET ended=?,status=?,body=?,error=? WHERE goal=? AND turn=?", now, status, s.turnReply(), reason, s.goal, s.turn); err != nil {
			log.Print("保存轮次结束时间失败: ", err)
		}
		if s.stream != nil {
			streamStatus := "completed"
			if status != "completed" {
				streamStatus = "interrupted"
			}
			s.upsertStreamStep(s.goal, s.turn, s.stream.seq, s.stream.kind, streamStatus, s.stream.buf.String(), s.stream.started, now)
			s.stream = nil
		}
		s.started = time.Time{}
		s.turnDone = nil
		s.callState = nil
		if _, err := s.a.db.Exec("UPDATE turn_steps SET status='interrupted', ended=coalesce(ended, ?) WHERE goal=? AND turn=? AND ended IS NULL", now, s.goal, s.turn); err != nil {
			log.Print("保存执行步骤状态失败: ", err)
		}
	}
	// usage_update.used describes the context window, not consumption.
	if usage != nil && usage.TotalTokens >= 0 {
		tokens, reported = usage.TotalTokens, 1
	}
	if timed == 0 && reported == 0 {
		return
	}
	_, err := s.a.db.Exec(`UPDATE goal_usage SET elapsedMs=elapsedMs+?, timed=timed+?,
		tokens=tokens+?, reported=reported+? WHERE goal=?`, elapsed, timed, tokens, reported, s.goal)
	if err != nil {
		log.Print("保存目标用量失败: ", err)
	}
}

func (a *app) usage() ([]object, error) {
	rows, err := a.rows(`SELECT g.id, g.project, g.title, g.agent,
		COALESCE(u.turns,0) turns, COALESCE(u.elapsedMs,0) elapsedMs,
		COALESCE(u.timed,0) timed, COALESCE(u.tokens,0) tokens,
		COALESCE(u.reported,0) reported
		FROM goals g LEFT JOIN goal_usage u ON u.goal=g.id ORDER BY g.rowid DESC`)
	if err != nil {
		return nil, err
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, row := range rows {
		s := a.sessions[row["id"].(string)]
		if s != nil && !s.started.IsZero() {
			row["running"] = true
			row["elapsedMs"] = row["elapsedMs"].(int64) + time.Since(s.started).Milliseconds()
			row["timed"] = row["timed"].(int64) + 1
		}
	}
	return rows, nil
}
