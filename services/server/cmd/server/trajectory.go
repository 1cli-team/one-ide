package main

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// Return chronological execution steps (thinking, tool calls, model output)
// for a single turn or every turn in a goal.
func (a *app) trajectory(goal, turnID string) (object, error) {
	if (goal == "") == (turnID == "") {
		return nil, errors.New("请选择一个目标或一个轮次")
	}
	filter, arg := "goal=?", goal
	if turnID != "" {
		filter, arg = "id=?", turnID
	}
	tx, err := a.rdb.BeginTx(context.Background(), &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	turnRows, err := queryRows(tx, `SELECT id, turn, source, status, started, ended
		FROM turns WHERE `+filter+` ORDER BY turn ASC`, arg)
	if err != nil {
		return nil, err
	}
	if len(turnRows) == 0 {
		return object{"now": time.Now().UnixMilli(), "turns": []object{}}, nil
	}
	stepRows, err := queryRows(tx, `WITH selected AS (SELECT goal, turn FROM turns WHERE `+filter+`)
		SELECT s.id, s.turn, s.seq, s.kind, coalesce(s.call,'') AS call, s.name, s.title, s.toolKind,
			s.status, s.summary, s.input, s.output, s.started, s.ended
		FROM turn_steps s JOIN selected t ON t.goal=s.goal AND t.turn=s.turn
		ORDER BY s.turn ASC, s.seq ASC`, arg)
	if err != nil {
		return nil, err
	}
	byTurn := make(map[int64][]object, len(turnRows))
	for _, row := range stepRows {
		turnNum := row["turn"].(int64)
		delete(row, "turn")
		byTurn[turnNum] = append(byTurn[turnNum], row)
	}
	turns := make([]object, 0, len(turnRows))
	for _, t := range turnRows {
		turnNum := t["turn"].(int64)
		steps := byTurn[turnNum]
		if steps == nil {
			steps = []object{}
		}
		turns = append(turns, object{
			"id":      t["id"],
			"number":  turnNum,
			"source":  t["source"],
			"status":  t["status"],
			"started": t["started"],
			"ended":   t["ended"],
			"steps":   steps,
		})
	}
	return object{"now": time.Now().UnixMilli(), "turns": turns}, nil
}
