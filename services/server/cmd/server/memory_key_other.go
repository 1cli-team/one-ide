//go:build !darwin && !windows

package main

import "errors"

func memorySecret(_ string, _ []byte, _ bool) ([]byte, error) {
	return nil, errors.New("API 密钥需要 macOS 钥匙串")
}
