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
)

type acpLineReader struct {
	br      *bufio.Reader
	pending []byte
	eofErr  error
}

func newACPLineReader(r io.Reader) io.Reader {
	return &acpLineReader{br: bufio.NewReaderSize(r, 256*1024)}
}

func (r *acpLineReader) Read(p []byte) (int, error) {
	for len(r.pending) == 0 {
		if r.eofErr != nil {
			return 0, r.eofErr
		}
		line, err := r.br.ReadBytes('\n')
		if len(line) > 0 {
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
	if len(r.pending) == 0 && r.eofErr != nil {
		return n, r.eofErr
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
	for _, pass := range [][2]int{{acpLargeStringCap, 0}, {acpFallbackStrCap, acpFallbackListCap}} {
		if params, ok := msg["params"]; ok {
			msg["params"] = shrinkACPValue(params, pass[0], pass[1])
		}
		if result, ok := msg["result"]; ok {
			msg["result"] = shrinkACPValue(result, pass[0], pass[1])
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
	// Preserve JSON-RPC request/response framing even if payload was extreme.
	msg["result"] = map[string]any{"_truncated": true}
	out, err := json.Marshal(msg)
	if err != nil {
		return nil
	}
	return append(out, '\n')
}

func shrinkACPValue(v any, maxStr, maxList int) any {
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
			out[i] = shrinkACPValue(x[i], maxStr, maxList)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			out[k] = shrinkACPValue(val, maxStr, maxList)
		}
		return out
	default:
		return v
	}
}
