package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
)

const (
	// acp-go-sdk reads JSON-RPC lines with a fixed 10 MiB bufio.Scanner buffer.
	// Compact any incoming line above 4 MiB so large tool payloads (such as inline
	// base64 images) never trigger bufio.ErrTooLong and drop the ACP session.
	acpSafeLineLimit   = 4 * 1024 * 1024
	acpHardLineLimit   = 8 * 1024 * 1024
	acpLargeStringCap  = 64 * 1024
	acpFallbackStrCap  = 4 * 1024
	acpFallbackListCap = 64
	acpFallbackMapCap  = 64
)

type acpLineReader struct {
	br      *bufio.Reader
	pending []byte
	eofErr  error
	onLine  func([]byte)
}

func newACPLineReader(r io.Reader, onLine func([]byte)) io.Reader {
	return &acpLineReader{br: bufio.NewReaderSize(r, 256*1024), onLine: onLine}
}

func (r *acpLineReader) Read(p []byte) (int, error) {
	for len(r.pending) == 0 {
		if r.eofErr != nil {
			return 0, r.eofErr
		}
		line, err := r.br.ReadBytes('\n')
		if len(line) > 0 {
			if r.onLine != nil {
				r.onLine(line)
			}
			if len(line) > acpSafeLineLimit {
				line = compactACPLine(line)
			}
			r.pending = line
		}
		if err != nil {
			r.eofErr = err
			if len(r.pending) == 0 {
				return 0, err
			}
		}
	}
	n := copy(p, r.pending)
	r.pending = r.pending[n:]
	if len(r.pending) == 0 {
		r.pending = nil
		if r.eofErr != nil {
			return n, r.eofErr
		}
	}
	return n, nil
}

func compactACPLine(line []byte) []byte {
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 {
		return nil
	}
	var msg map[string]any
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	if err := dec.Decode(&msg); err != nil {
		log.Printf("忽略超大无效 ACP 消息 (%d bytes): %v", len(trimmed), err)
		return nil
	}
	for _, pass := range [][3]int{
		{acpLargeStringCap, 0, 0},
		{acpFallbackStrCap, acpFallbackListCap, acpFallbackMapCap},
	} {
		for _, field := range []string{"params", "result", "error"} {
			if val, ok := msg[field]; ok {
				msg[field] = shrinkACPValue(val, pass[0], pass[1], pass[2])
			}
		}
		out, err := json.Marshal(msg)
		if err == nil && len(out)+1 <= acpHardLineLimit {
			return append(out, '\n')
		}
	}
	if msg["id"] == nil {
		log.Printf("忽略无法压缩的超大 ACP 通知 (%d bytes, method=%v)", len(trimmed), msg["method"])
		return nil
	}
	// Preserve strict JSON-RPC 2.0 framing without mixing params/error/result.
	minimal := map[string]any{
		"jsonrpc": "2.0",
		"id":      msg["id"],
	}
	if method, ok := msg["method"].(string); ok && method != "" {
		minimal["method"] = method
		minimal["params"] = map[string]any{"_truncated": true}
	} else if errObj, ok := msg["error"].(map[string]any); ok {
		code := any(-32603)
		if c, exists := errObj["code"]; exists {
			code = c
		}
		message := "error payload truncated"
		if m, ok := errObj["message"].(string); ok && len(m) > 0 && len(m) <= 512 {
			message = m
		}
		minimal["error"] = map[string]any{"code": code, "message": message}
	} else {
		minimal["result"] = map[string]any{"_truncated": true}
	}
	out, err := json.Marshal(minimal)
	if err != nil || len(out)+1 > acpHardLineLimit {
		return nil
	}
	return append(out, '\n')
}

func shrinkACPValue(v any, maxStr, maxList, maxMap int) any {
	switch x := v.(type) {
	case string:
		if len(x) <= maxStr {
			return x
		}
		return fmt.Sprintf("[omitted large payload: %d bytes]", len(x))
	case []any:
		limit := len(x)
		if maxList > 0 && limit > maxList {
			limit = maxList
		}
		out := make([]any, limit)
		for i := 0; i < limit; i++ {
			out[i] = shrinkACPValue(x[i], maxStr, maxList, maxMap)
		}
		return out
	case map[string]any:
		limit := len(x)
		if maxMap > 0 && limit > maxMap {
			limit = maxMap
		}
		out := make(map[string]any, limit)
		n := 0
		for k, val := range x {
			if maxMap > 0 && n >= maxMap {
				out["_truncatedKeys"] = len(x) - n
				break
			}
			out[k] = shrinkACPValue(val, maxStr, maxList, maxMap)
			n++
		}
		return out
	default:
		return v
	}
}
