package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type verifiedAsset struct {
	size    int64
	modTime int64
	digest  string
}

var (
	verifiedAssetsMu sync.Mutex
	verifiedAssets   = map[string]verifiedAsset{}
)

const hub = "https://huggingface.co/"
const rankRepo = "mradermacher/Yuanbao-Reranker-0.6B-GGUF/resolve/main/Yuanbao-Reranker-0.6B.Q8_0.gguf"
const genFile = "Qwen3.5-2B-Q4_K_M.gguf"

type memoryAsset struct {
	file, digest string
	urls         []string
}

// Only download tokenizers used by this configuration and the selected local weights. A partial download never replaces a verified file.
func (m *memoryService) prepare(ctx context.Context, c memoryConfig) error {
	root := filepath.Join(m.dir, "models")
	var assets []memoryAsset
	if c.Embed.Source == "local" {
		assets = append(assets, memoryAsset{"qwen/tokenizer.json", "def76fb086971c7867b829c23a26261e38d9d74e02139253b38aeb9df8b4b50a", []string{hub + "Qwen/Qwen3-Embedding-0.6B/resolve/97b0c614be4d77ee51c0cef4e5f07c00f9eb65b3/tokenizer.json", "https://modelscope.cn/models/Qwen/Qwen3-Embedding-0.6B/resolve/master/tokenizer.json"}})
	}
	if c.Rank.Source == "local" || c.Rank.Dialect != "rerank_score" {
		assets = append(assets, memoryAsset{"yuanbao/tokenizer.json", "be75606093db2094d7cd20f3c2f385c212750648bd6ea4fb2bf507a6a4c55506", []string{hub + "Yuanbao-Search/Yuanbao-Reranker-0.6B/resolve/0101299a7937a016848d8d55b092f6e31cfa312d/tokenizer.json"}})
	}
	if c.Embed.Source == "local" {
		assets = append(assets, memoryAsset{"qwen-embedding.gguf", "06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439", []string{hub + "Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf", "https://modelscope.cn/models/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/master/Qwen3-Embedding-0.6B-Q8_0.gguf"}})
	}
	if c.Rank.Source == "local" {
		assets = append(assets, memoryAsset{"yuanbao.gguf", "", []string{hub + rankRepo}})
	}
	if c.LLM.Source == "local" {
		assets = append(assets, memoryAsset{genFile, "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223", []string{hub + "unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/" + genFile, "https://modelscope.cn/models/unsloth/Qwen3.5-2B-GGUF/resolve/master/" + genFile}})
	}
	for _, asset := range assets {
		m.progress(asset.file)
		if err := asset.ensure(ctx, root, m.progress); err != nil {
			return fmt.Errorf("准备 %s 失败：%w", asset.file, err)
		}
	}
	return nil
}
func (m *memoryService) linkWorker(root string) error {
	if err := os.MkdirAll(root, 0700); err != nil {
		return err
	}
	link := filepath.Join(root, "memoryh-ggml")
	target := filepath.Join(m.bin, "memoryh-ggml")
	if _, err := os.Stat(target); err != nil {
		return errors.New("未安装本地推理组件")
	}
	if old, _ := os.Readlink(link); old != target {
		tmp := link + ".new"
		os.Remove(tmp)
		if err := os.Symlink(target, tmp); err != nil {
			return err
		}
		if err := os.Rename(tmp, link); err != nil {
			return err
		}
	}
	return nil
}

func (a memoryAsset) ensure(ctx context.Context, root string, progress func(string)) error {
	path := filepath.Join(root, a.file)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	if a.digest == "" {
		// Pin the LFS object ID on first install. Never silently replace a model
		// with a later revision under the same name.
		pin := path + ".sha256"
		if digest, err := os.ReadFile(pin); err == nil {
			a.digest = strings.TrimSpace(string(digest))
		} else if os.IsNotExist(err) {
			req, _ := http.NewRequestWithContext(ctx, "HEAD", a.urls[0], nil)
			client := http.Client{Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
			resp, e := client.Do(req)
			if e != nil {
				return errors.New("无法读取模型校验信息")
			}
			resp.Body.Close()
			a.digest = strings.Trim(resp.Header.Get("X-Linked-Etag"), "\"")
			if b, e := hex.DecodeString(a.digest); e != nil || len(b) != 32 {
				return errors.New("无法读取模型校验信息")
			}
			if e = os.WriteFile(pin, []byte(a.digest), 0600); e != nil {
				return e
			}
		} else {
			return err
		}
	}
	if info, err := os.Stat(path); err == nil && !info.IsDir() {
		verifiedAssetsMu.Lock()
		cached, hit := verifiedAssets[path]
		verifiedAssetsMu.Unlock()
		if hit && cached.size == info.Size() && cached.modTime == info.ModTime().UnixNano() && cached.digest == a.digest {
			return nil
		}
		if f, err := os.Open(path); err == nil {
			h := sha256.New()
			_, e := io.Copy(h, f)
			f.Close()
			if e == nil && hex.EncodeToString(h.Sum(nil)) == a.digest {
				verifiedAssetsMu.Lock()
				verifiedAssets[path] = verifiedAsset{size: info.Size(), modTime: info.ModTime().UnixNano(), digest: a.digest}
				verifiedAssetsMu.Unlock()
				return nil
			}
		}
	}
	var last error
	for _, url := range a.urls {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if last = a.download(ctx, path, url, progress); last == nil {
			return nil
		}
	}
	return last
}
func (a memoryAsset) download(ctx context.Context, path, url string, progress func(string)) error {
	req, _ := http.NewRequestWithContext(ctx, "GET", url, nil)
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.ResponseHeaderTimeout = 30 * time.Second
	defer transport.CloseIdleConnections()
	resp, err := (&http.Client{Transport: transport, Timeout: 45 * time.Minute}).Do(req)
	if err != nil {
		return errors.New("无法下载模型或分词器，请检查网络")
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".download-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	h := sha256.New()
	out := io.MultiWriter(h, tmp)
	const mib = 1 << 20
	const maxDownloadBytes = 2 << 30
	var size int64
	for {
		var n int64
		n, err = io.CopyN(out, resp.Body, 2*mib)
		size += n
		if err == io.EOF {
			err = nil
			break
		}
		if err != nil {
			break
		}
		if size > maxDownloadBytes {
			err = errors.New("模型文件过大")
			break
		}
		if resp.ContentLength > 0 {
			progress(fmt.Sprintf("%s · %d / %d MiB", a.file, size/mib, (resp.ContentLength+mib-1)/mib))
		} else {
			progress(fmt.Sprintf("%s · %d MiB", a.file, size/mib))
		}
	}
	closeErr := tmp.Close()
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err.Error() == "模型文件过大" {
			return err
		}
		return errors.New("无法下载模型或分词器，请检查网络")
	}
	if closeErr != nil {
		return errors.New("无法下载模型或分词器，请检查网络")
	}
	if hex.EncodeToString(h.Sum(nil)) != a.digest {
		return errors.New("模型文件校验失败")
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return err
	}
	if info, err := os.Stat(path); err == nil {
		verifiedAssetsMu.Lock()
		verifiedAssets[path] = verifiedAsset{size: info.Size(), modTime: info.ModTime().UnixNano(), digest: a.digest}
		verifiedAssetsMu.Unlock()
	}
	return nil
}
