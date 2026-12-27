package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// Probe with public synthetic input only. Never send stored memories or
// forward a saved credential to an edited endpoint.
func (m *memoryService) probe(ctx context.Context, r *http.Request) error {
	var in struct {
		Role  string      `json:"role"`
		Model modelConfig `json:"model"`
	}
	if json.NewDecoder(r.Body).Decode(&in) != nil {
		return errors.New("无效模型配置")
	}
	v := in.Model
	v.URL = strings.TrimRight(strings.TrimSpace(v.URL), "/")
	if !validModelURL(v.URL) || strings.TrimSpace(v.Model) == "" {
		return errors.New("请填写模型名称和 HTTPS 地址，本机可使用 HTTP")
	}
	body := object{"model": v.Model}
	index, route := 0, "embeddings"
	switch in.Role {
	case "embed":
		body["input"] = []string{"One IDE"}
		body["encoding_format"] = "float"
	case "rank":
		index, route = 1, "rerank"
		if v.Dialect != "rerank_score" {
			route = "completions"
			body["prompt"] = "Does One IDE support projects?"
			body["max_tokens"] = 1
			body["logprobs"] = 2
		} else if strings.HasSuffix(v.URL, "/score") {
			route = "score"
			body["text_1"] = "One IDE"
			body["text_2"] = []string{"One IDE"}
		} else {
			body["query"] = "One IDE"
			body["documents"] = []string{"One IDE"}
		}
	case "llm":
		index, route = 2, "chat/completions"
		body["messages"] = []object{{"role": "user", "content": "Reply with OK."}}
		body["max_tokens"] = 16
	default:
		return errors.New("无效模型配置")
	}
	old := *m.active.Load()
	if v.Key == "" && !v.Clear && old.models()[index].HasKey && old.models()[index].URL == v.URL {
		keys, err := old.keys()
		if err != nil {
			return err
		}
		v.Key = keys[index]
	}
	payload, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, "POST", v.URL, bytes.NewReader(payload))
	if err != nil {
		return errors.New("无效模型配置")
	}
	if req.URL.Path == "" {
		req.URL.Path = "/v1"
	}
	if !strings.HasSuffix(req.URL.Path, "/"+route) {
		req.URL.Path += "/" + route
	}
	if v.Key != "" {
		req.Header.Set("Authorization", "Bearer "+v.Key)
	}
	req.Header.Set("Content-Type", "application/json")
	client := http.Client{Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return errors.New("连接失败，请检查模型服务地址")
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	type row struct {
		Embedding []float64
		Score     *float64
		Relevance *float64 `json:"relevance_score"`
	}
	var reply struct {
		Data, Results []row
		Choices       []json.RawMessage
	}
	if json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&reply) == nil {
		if index == 0 && len(reply.Data) > 0 && len(reply.Data[0].Embedding) > 0 {
			if len(reply.Data[0].Embedding) != v.Dimension {
				return errors.New("请检查向量维度")
			}
			return nil
		}
		if route == "score" || route == "rerank" {
			for _, item := range append(reply.Results, reply.Data...) {
				for _, p := range []*float64{item.Score, item.Relevance} {
					if p != nil && *p >= 0 && *p <= 1 {
						return nil
					}
				}
			}
		} else if index != 0 && len(reply.Choices) > 0 {
			return nil
		}
	}
	return errors.New("接口响应与模型类型不匹配")
}
