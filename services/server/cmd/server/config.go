package main

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"time"

	acp "github.com/coder/acp-go-sdk"
)

const fullAccessOption = "full-access"

type cachedOptions struct {
	version     string
	independent bool
	options     []sessionOption
}

// An empty Cwd follows the project root. Explicit paths stay within that project.
type execution struct {
	Cwd     string            `json:"cwd,omitempty"`
	Options map[string]string `json:"options,omitempty"`
}

func wantsFullAccess(agent string, values map[string]string) bool {
	if agent != antigravityID && agent != cursorID {
		return false
	}
	for _, v := range values {
		if v == fullAccessOption {
			return true
		}
	}
	return false
}

func (a *app) workspace(project, path string) (string, error) {
	root, err := a.projectDir(project)
	if err != nil {
		return "", err
	}
	if path == "" {
		return root, nil
	}
	path = filepath.FromSlash(path)
	if !filepath.IsAbs(path) {
		return "", errors.New("工作区目录不可用，请重新选择")
	}
	dir, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", errors.New("工作区目录不可用，请重新选择")
	}
	rel, err := filepath.Rel(root, dir)
	if err != nil || !filepath.IsLocal(rel) {
		return "", errors.New("请选择当前项目或其子目录")
	}
	info, err := os.Stat(dir)
	if err != nil || !info.IsDir() {
		return "", errors.New("工作区目录不可用")
	}
	return dir, nil
}

type optionValue struct {
	Value       string  `json:"value"`
	Name        string  `json:"name"`
	Description *string `json:"description,omitempty"`
	Group       string  `json:"group,omitempty"`
}
type sessionOption struct {
	ID                           string        `json:"id"`
	Name                         string        `json:"name"`
	Category                     string        `json:"category"`
	Current                      string        `json:"current"`
	Values                       []optionValue `json:"values"`
	boolean, legacy, legacyModel bool
}

type legacyModelState struct {
	CurrentModelID  string `json:"currentModelId"`
	AvailableModels []struct {
		ModelID     string  `json:"modelId"`
		Name        string  `json:"name"`
		Description *string `json:"description,omitempty"`
	} `json:"availableModels"`
}

func cloneOptions(options []sessionOption) []sessionOption {
	out := make([]sessionOption, len(options))
	for i, o := range options {
		o.Values = slices.Clone(o.Values)
		out[i] = o
	}
	return out
}

func withAgentOptions(agent string, options []sessionOption, fullAccess bool) []sessionOption {
	out := cloneOptions(options)
	if agent != antigravityID && agent != cursorID {
		return out
	}
	desc := "Auto-approve all tool permission requests."
	for i := range out {
		if out[i].Category == "mode" || out[i].ID == "mode" {
			if !slices.ContainsFunc(out[i].Values, func(v optionValue) bool { return v.Value == fullAccessOption }) {
				out[i].Values = append(out[i].Values, optionValue{
					Value:       fullAccessOption,
					Name:        "Full access",
					Description: &desc,
				})
			}
			if fullAccess {
				out[i].Current = fullAccessOption
			}
			break
		}
	}
	return out
}

func optionsFor(config []acp.SessionConfigOption, modes *acp.SessionModeState, models *legacyModelState) []sessionOption {
	out := []sessionOption{}
	hasMode := false
	hasModel := false
	for _, c := range config {
		var field sessionOption
		var category *acp.SessionConfigOptionCategory
		if v := c.Select; v != nil {
			field.ID, field.Name, field.Current, category = string(v.Id), v.Name, string(v.CurrentValue), v.Category
			add := func(group string, values []acp.SessionConfigSelectOption) {
				for _, opt := range values {
					field.Values = append(field.Values, optionValue{string(opt.Value), opt.Name, opt.Description, group})
				}
			}
			if v.Options.Ungrouped != nil {
				add("", *v.Options.Ungrouped)
			}
			if v.Options.Grouped != nil {
				for _, g := range *v.Options.Grouped {
					add(g.Name, g.Options)
				}
			}
		} else if v := c.Boolean; v != nil {
			field.ID, field.Name, field.Current, category = string(v.Id), v.Name, strconv.FormatBool(v.CurrentValue), v.Category
			field.boolean = true
			field.Values = []optionValue{{Value: "true", Name: "开启"}, {Value: "false", Name: "关闭"}}
		}
		if field.ID == "" || len(field.Values) == 0 {
			continue
		}
		field.Category = field.ID
		if category != nil {
			field.Category = string(*category)
		}
		if field.Category == "mode" || field.ID == "mode" {
			hasMode = true
		}
		if field.Category == "model" || field.ID == "model" {
			hasModel = true
		}
		out = append(out, field)
	}
	if !hasModel && models != nil && len(models.AvailableModels) > 0 {
		field := sessionOption{ID: "model", Category: "model", Name: "模型", Current: models.CurrentModelID, legacyModel: true}
		for _, m := range models.AvailableModels {
			label := m.Name
			if label == "" {
				label = m.ModelID
			}
			field.Values = append(field.Values, optionValue{Value: m.ModelID, Name: label, Description: m.Description})
		}
		out = append(out, field)
	}
	if !hasMode && modes != nil && len(modes.AvailableModes) > 0 {
		field := sessionOption{ID: "mode", Category: "mode", Name: "执行权限", Current: string(modes.CurrentModeId), legacy: true}
		for _, m := range modes.AvailableModes {
			field.Values = append(field.Values, optionValue{Value: string(m.Id), Name: m.Name, Description: m.Description})
		}
		out = append(out, field)
	}
	return out
}

func (a *app) cacheOptions(agent, version string, independent bool, options []sessionOption) {
	if version == "" || len(options) == 0 {
		return
	}
	a.mu.Lock()
	a.optionCache[agent] = cachedOptions{version: version, independent: independent, options: cloneOptions(options)}
	a.mu.Unlock()
}

func (a *app) agentOptions(parent context.Context, p input, forceRefresh bool) (object, error) {
	dir, err := a.workspace(p.Project, p.Path)
	if err != nil {
		return nil, err
	}
	var sid string
	if p.ID != "" {
		var agent string
		if err := a.db.QueryRow("SELECT agent,session FROM goals WHERE id=? AND project=?", p.ID, p.Project).Scan(&agent, &sid); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return nil, errors.New("目标不存在")
			}
			return nil, err
		}
		if agent != p.Agent {
			sid = ""
		}
	}
	version := a.version(p.Agent)
	probeKey := p.Agent
	if sid != "" {
		probeKey = p.Agent + ":" + sid
	}
	for {
		a.mu.Lock()
		if !forceRefresh {
			if s := a.sessions[p.ID]; s != nil && s.agent == p.Agent && s.options != nil {
				options := cloneOptions(s.options)
				a.mu.Unlock()
				return object{"options": options}, nil
			}
		}
		busy := a.installing[p.Agent] || a.logins[p.Agent] != nil
		if !busy && !forceRefresh && version != "" {
			if cached, ok := a.optionCache[p.Agent]; ok && cached.version == version && (sid == "" || cached.independent) {
				options := cloneOptions(cached.options)
				a.mu.Unlock()
				return object{"options": options}, nil
			}
		}
		if busy {
			a.mu.Unlock()
			return nil, errors.New("正在安装或登录，请稍后再试")
		}
		if wait, probing := a.optionProbes[probeKey]; probing {
			a.mu.Unlock()
			select {
			case <-wait:
				forceRefresh = false
				continue
			case <-parent.Done():
				return nil, parent.Err()
			}
		}
		done := make(chan struct{})
		a.optionProbes[probeKey] = done
		a.mu.Unlock()
		defer func() {
			a.mu.Lock()
			delete(a.optionProbes, probeKey)
			close(done)
			a.mu.Unlock()
		}()
		break
	}
	ctx, stop := context.WithTimeout(parent, 30*time.Second)
	probe := &session{a: a, agent: p.Agent, trust: p.Agent == cursorID, ctx: ctx, stop: stop}
	defer func() {
		stop()
		if probe.done != nil {
			timer := time.NewTimer(2 * time.Second)
			defer timer.Stop()
			select {
			case <-probe.done:
			case <-timer.C:
			}
		}
	}()
	init, err := probe.initialize(dir)
	if err != nil {
		return nil, err
	}
	capabilities := init.AgentCapabilities.SessionCapabilities
	var options []sessionOption
	if capabilities.Options != nil {
		req := acp.UnstableSessionOptionsRequest{Cwd: dir}
		if sid != "" && (init.AgentCapabilities.LoadSession || capabilities.Resume != nil) {
			id := acp.SessionId(sid)
			req.SessionId = &id
		}
		res, err := probe.conn.UnstableSessionOptions(ctx, req)
		if err != nil {
			return nil, err
		}
		options = withAgentOptions(p.Agent, optionsFor(res.ConfigOptions, res.Modes, probe.models.Load()), false)
		if sid == "" {
			a.cacheOptions(p.Agent, version, false, options)
		}
	} else {
		// Agents without session/options only publish choices on session/new.
		// Probe once, immediately close the empty session, and cache per agent version.
		res, err := probe.conn.NewSession(ctx, acp.NewSessionRequest{Cwd: dir, McpServers: []acp.McpServer{}})
		if err != nil {
			return nil, err
		}
		if capabilities.Close != nil && res.SessionId != "" {
			_, _ = probe.conn.CloseSession(ctx, acp.CloseSessionRequest{SessionId: res.SessionId})
		}
		options = withAgentOptions(p.Agent, optionsFor(res.ConfigOptions, res.Modes, probe.models.Load()), false)
		a.cacheOptions(p.Agent, version, true, options)
	}
	return object{"options": options}, nil
}

func (s *session) setOptions(options []sessionOption) {
	s.setOptionsWithCache(options, false)
}

func (s *session) setOptionsWithCache(options []sessionOption, seedCache bool) {
	normalized := withAgentOptions(s.agent, options, s.fullAccess)
	var version string
	if seedCache {
		version = s.a.version(s.agent)
	}
	s.a.mu.Lock()
	defer s.a.mu.Unlock()
	s.options = normalized
	if seedCache && version != "" {
		if cached, ok := s.a.optionCache[s.agent]; !ok || cached.version != version {
			s.a.optionCache[s.agent] = cachedOptions{version: version, options: withAgentOptions(s.agent, options, false)}
		}
	}
}

func updatedOptions(previous []sessionOption, config []acp.SessionConfigOption) []sessionOption {
	updated := optionsFor(config, nil, nil)
	for _, old := range previous {
		if old.legacy && !slices.ContainsFunc(updated, func(n sessionOption) bool { return n.Category == "mode" || n.ID == "mode" }) {
			updated = append(updated, old)
		}
		if old.legacyModel && !slices.ContainsFunc(updated, func(n sessionOption) bool { return n.Category == "model" || n.ID == "model" }) {
			updated = append(updated, old)
		}
	}
	return updated
}

// Set the model first. Changing it may replace the available reasoning and speed choices.
func (s *session) configure(values map[string]string) error {
	if len(values) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(s.ctx, 30*time.Second)
	defer cancel()
	s.a.mu.Lock()
	options := cloneOptions(s.options)
	s.a.mu.Unlock()
	categoryOf := make(map[string]string, len(options))
	for _, o := range options {
		categoryOf[o.ID] = o.Category
	}
	rank := func(id string) int {
		switch categoryOf[id] {
		case "model":
			return 0
		case "mode":
			return 2
		default:
			return 1
		}
	}
	keys := make([]string, 0, len(values))
	for id := range values {
		keys = append(keys, id)
	}
	slices.SortFunc(keys, func(a, b string) int {
		if c := cmp.Compare(rank(a), rank(b)); c != 0 {
			return c
		}
		return cmp.Compare(a, b)
	})
	for _, id := range keys {
		value := values[id]
		i := slices.IndexFunc(options, func(o sessionOption) bool { return o.ID == id })
		if i < 0 {
			return fmt.Errorf("Agent 不再提供配置 %s，请编辑目标", id)
		}
		o := options[i]
		if o.Current == value {
			continue
		}
		if !slices.ContainsFunc(o.Values, func(v optionValue) bool { return v.Value == value }) {
			return fmt.Errorf("%s 不支持所选值，请编辑目标", o.Name)
		}
		if o.legacy {
			_, err := s.conn.SetSessionMode(ctx, acp.SetSessionModeRequest{SessionId: s.sid, ModeId: acp.SessionModeId(value)})
			if err != nil {
				return err
			}
			options = cloneOptions(options)
			options[i].Current = value
		} else {
			var req acp.SetSessionConfigOptionRequest
			if o.boolean {
				req.Boolean = &acp.SetSessionConfigOptionBoolean{SessionId: s.sid, ConfigId: acp.SessionConfigId(id), Type: "boolean", Value: value == "true"}
			} else {
				req.ValueId = &acp.SetSessionConfigOptionValueId{SessionId: s.sid, ConfigId: acp.SessionConfigId(id), Value: acp.SessionConfigValueId(value)}
			}
			res, err := s.conn.SetSessionConfigOption(ctx, req)
			if err != nil {
				return fmt.Errorf("设置 %s 失败：%w", o.Name, err)
			}
			options = withAgentOptions(s.agent, updatedOptions(options, res.ConfigOptions), s.fullAccess)
		}
		s.setOptions(options)
	}
	for id, value := range values {
		if !slices.ContainsFunc(options, func(o sessionOption) bool { return o.ID == id && o.Current == value }) {
			return fmt.Errorf("Agent 未确认配置 %s，已停止发送提示词", id)
		}
	}
	return nil
}
