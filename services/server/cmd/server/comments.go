package main

import (
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
)

func (a *app) postComment(p input) (any, error) {
	// Decode and persist attachments before acquiring the global mutex.
	atts, err := a.saveAttachments(p.Attachments)
	if err != nil {
		return nil, err
	}
	p.Attachments = nil
	id, err := a.addCommentWithAttachments(p, "我", "queued", atts)
	if err != nil {
		a.removeAttachments(attachmentIDs(atts))
		return nil, err
	}
	a.mu.Lock()
	a.dispatchComment(p.ID)
	a.mu.Unlock()
	return object{"id": id}, nil
}

func (a *app) addCommentWithAttachments(p input, author, delivery string, atts []attachment) (string, error) {
	tx, err := a.db.Begin()
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	if delivery != "" {
		var status string
		if err := tx.QueryRow("SELECT status FROM goals WHERE id=?", p.ID).Scan(&status); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return "", errors.New("目标不存在")
			}
			return "", err
		}
		if status == "archived" {
			return "", errors.New("目标已归档，请先取消归档")
		}
	}
	if p.Thread != "" {
		if err := tx.QueryRow("SELECT coalesce(turnId,'') FROM comments WHERE goal=? AND id=? AND thread IS NULL AND (resolved=0 OR ?='')", p.ID, p.Thread, delivery).Scan(&p.TurnID); err != nil {
			return "", errors.New("讨论已关闭或不存在")
		}
		p.Quote, p.QuoteStart = "", nil
	}
	if p.Quote != "" && (p.TurnID == "" || strings.TrimSpace(p.Quote) == "" || p.QuoteStart == nil || *p.QuoteStart < 0) || p.Quote == "" && p.QuoteStart != nil {
		return "", errors.New("请重新选择轮次原文")
	}
	encoded := "[]"
	if len(atts) > 0 {
		b, err := json.Marshal(atts)
		if err != nil {
			return "", err
		}
		encoded = string(b)
	}
	id := rand.Text()
	err = tx.QueryRow(`INSERT INTO comments(id,goal,turnId,body,author,quote,quoteStart,thread,delivery,attachments)
   SELECT ?,?,NULLIF(?,''),?,?,NULLIF(?,''),?,NULLIF(?,''),NULLIF(?,''),?
   WHERE ?='' OR EXISTS(SELECT 1 FROM turns WHERE id=? AND goal=?) RETURNING id`,
		id, p.ID, p.TurnID, p.Body, author, p.Quote, p.QuoteStart, p.Thread, delivery, encoded, p.TurnID, p.TurnID, p.ID).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", errors.New("讨论已关闭或不存在")
	}
	if err != nil {
		return "", err
	}
	if p.OKRTarget != nil {
		if p.TurnID != "" || p.Thread != "" || p.Quote != "" {
			return "", errors.New("请选择一个评论对象")
		}
		if err = saveOKRTarget(tx, id, p.ID, *p.OKRTarget); err != nil {
			return "", err
		}
	}
	return id, tx.Commit()
}

func (a *app) changeComment(path string, p input) (any, error) {
	var status string
	if err := a.db.QueryRow("SELECT status FROM goals WHERE id=?", p.ID).Scan(&status); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, errors.New("目标不存在")
		}
		return nil, err
	}
	if status == "archived" {
		return nil, errors.New("目标已归档，请先取消归档")
	}
	var err error
	var id string
	if path == "/comments/retry" {
		err = a.db.QueryRow(`UPDATE comments SET delivery='queued' WHERE goal=? AND id=? AND author='我' AND delivery='failed'
   AND resolved=0 AND NOT EXISTS(SELECT 1 FROM comments root WHERE root.id=comments.thread AND root.resolved=1) RETURNING id`, p.ID, p.Comment).Scan(&id)
	} else {
		err = a.db.QueryRow("UPDATE comments SET resolved=? WHERE goal=? AND id=? AND thread IS NULL RETURNING id", path == "/comments/resolve", p.ID, p.Comment).Scan(&id)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return nil, errors.New("讨论已关闭或不存在")
	}
	if err != nil {
		return nil, err
	}
	if path == "/comments/retry" || path == "/comments/reopen" {
		a.mu.Lock()
		a.dispatchComment(p.ID)
		a.mu.Unlock()
	}
	return object{"id": id}, nil
}

func (a *app) failComments(goal string) {
	_, _ = a.db.Exec("UPDATE comments SET delivery='failed' WHERE goal=? AND delivery IN ('queued','running')", goal)
}

// Called under a.mu on submission and after a successful turn. Unlike reminders,
// an explicit user comment waits for its turn, even if the agent finishes the goal.
func (a *app) dispatchComment(goal string) {
	if s := a.sessions[goal]; s != nil && s.busy {
		return
	}
	var id, root, body, turnId, quote, opening, rawAtts, anchor string
	err := a.db.QueryRow(`SELECT c.id,r.id,c.body,coalesce(r.turnId,''),coalesce(r.quote,''),r.body,c.attachments,coalesce(o.snapshot,'')
 FROM comments c JOIN comments r ON r.id=coalesce(c.thread,c.id)
 LEFT JOIN comment_okr_targets o ON o.comment=r.id
 WHERE c.goal=? AND c.delivery='queued' AND r.resolved=0 ORDER BY c.rowid LIMIT 1`, goal).Scan(&id, &root, &body, &turnId, &quote, &opening, &rawAtts, &anchor)
	if errors.Is(err, sql.ErrNoRows) {
		return
	}
	var atts []attachment
	_ = json.Unmarshal([]byte(rawAtts), &atts)
	msg := "请处理当前目标下的用户评论，在本轮给出答复，需要时继续执行。可用 list_comments 查看讨论，讨论 ID 为 " + root + "。"
	if turnId != "" {
		msg += "\n关联轮次 ID：" + turnId
	}
	if quote != "" {
		msg += "\n用户引用的轮次原文：" + quote
	}
	if anchor != "" {
		msg += "\n用户引用的 OKR 快照（以 get_goal 核对现值）：" + anchor
	}
	msg += "\n仅答复时用 add_comment 回复讨论。若继续推进，" + okrGuide
	if root != id && strings.TrimSpace(opening) != "" {
		msg += "\n讨论原文：" + opening
	}
	if strings.TrimSpace(body) != "" {
		msg += "\n用户评论：" + body
	} else if len(atts) > 0 {
		if allImages(atts) {
			msg += "\n用户评论：（见附图）"
		} else {
			msg += "\n用户评论：（见附件）"
		}
	}
	if err == nil {
		_, err = a.db.Exec("UPDATE comments SET delivery='running' WHERE id=?", id)
	}
	if err == nil {
		err = a.runLocked(goal, msg, false, id, root, atts, body)
	}
	if err != nil {
		a.failComments(goal)
		if isFatalGoalError(err) {
			_, _ = a.db.Exec("UPDATE goals SET status='resting',error=?,next=0 WHERE id=?", err.Error(), goal)
		} else {
			_, _ = a.db.Exec("UPDATE goals SET error=? WHERE id=?", err.Error(), goal)
		}
	}
}

func (s *session) replyToComment(thread, body string) (any, error) {
	id, err := s.a.addCommentWithAttachments(input{ID: s.goal, Thread: thread, Body: body}, s.agent, "", nil)
	if err == nil {
		s.a.mu.Lock()
		s.responded = true
		s.commentReply = body
		s.a.mu.Unlock()
	}
	return object{"id": id}, err
}

func (s *session) replyToCommentLocked(body string) (any, error) {
	id, err := s.a.addCommentWithAttachments(input{ID: s.goal, Thread: s.thread, Body: body}, s.agent, "", nil)
	if err == nil {
		s.responded = true
		s.commentReply = body
	}
	return object{"id": id}, err
}
