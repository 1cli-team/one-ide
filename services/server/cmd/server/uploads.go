package main

import (
	"bufio"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

const (
	maxAttachments    = 6
	maxAttachmentSize = 20 << 20
	maxMetadataSize   = 2 << 20
)

type fileUpload struct {
	Name   string `json:"name,omitempty"`
	Mime   string `json:"mime"`
	Data   string `json:"data"`
	staged *stagedFile
}

// Staged files belong to the request until the authorized change publishes
// them. Their temporary names cannot be used as attachment IDs.
type requestInput struct {
	input
	files []stagedFile
}

type stagedFile struct {
	path, detected string
	size           int
}

func (req *requestInput) cleanup() {
	for _, file := range req.files {
		if file.path != "" {
			_ = os.Remove(file.path)
		}
	}
}

var (
	errAttachmentFull    = errors.New("电脑存储空间不足，无法保存附件。请在电脑上释放空间后重试。")
	errAttachmentStorage = errors.New("无法保存附件，请检查电脑的可用空间和目录权限")
)

// Return an actionable error without exposing a local path to the phone.
func attachmentStorageError(err error) error {
	if storageFull(err) {
		return errAttachmentFull
	}
	return errAttachmentStorage
}

func acceptsUploads(r *http.Request) bool {
	return r.Method == "POST" && (r.URL.Path == "/comments" || r.URL.Path == "/goals" || r.URL.Path == "/goals/edit")
}

func requestBodyLimit(r *http.Request) int64 {
	if !acceptsUploads(r) {
		return maxMetadataSize
	}
	if isMultipart(r) {
		return maxMetadataSize + maxAttachments*maxAttachmentSize + (64 << 10)
	}
	// Legacy JSON encodes each file separately, including its own padding.
	return int64(maxMetadataSize + maxAttachments*base64.StdEncoding.EncodedLen(maxAttachmentSize))
}

func isMultipart(r *http.Request) bool {
	media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	return media == "multipart/form-data"
}

func (req *requestInput) decode(r *http.Request, home string) error {
	if acceptsUploads(r) && isMultipart(r) {
		return req.decodeForm(r, filepath.Join(home, "attachments"))
	}
	return inputError(json.NewDecoder(r.Body).Decode(&req.input))
}

func inputError(err error) error {
	if err == nil {
		return nil
	}
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		return errors.New("单个文件不能超过 20 MB")
	}
	return errors.New("无效请求")
}

func (req *requestInput) decodeForm(r *http.Request, dir string) error {
	form, err := r.MultipartReader()
	if err != nil {
		return inputError(err)
	}
	// Keep the wire order of the files, even if the metadata arrives last.
	var payload []byte
	for {
		part, err := form.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			return inputError(err)
		}
		switch {
		case part.FormName() == "payload" && part.FileName() == "" && payload == nil:
			payload, err = io.ReadAll(io.LimitReader(part, maxMetadataSize+1))
			if err != nil || len(payload) > maxMetadataSize {
				return errors.New("无效请求")
			}
		case part.FormName() == "file" && part.FileName() != "":
			if len(req.files) >= maxAttachments {
				return errors.New("最多上传 6 个附件")
			}
			file, err := stageFile(dir, part)
			if err != nil {
				return err
			}
			req.files = append(req.files, file)
		default:
			return errors.New("无效请求")
		}
	}
	if len(req.files) == 0 || json.Unmarshal(payload, &req.input) != nil || len(req.Attachments) != len(req.files) {
		return errors.New("无效请求")
	}
	for i := range req.files {
		if req.Attachments[i].Data != "" {
			return errors.New("无效请求")
		}
		req.Attachments[i].staged = &req.files[i]
	}
	return nil
}

// Stream into the destination filesystem once. The same limits and content
// detection apply to multipart bodies and legacy base64 JSON.
func stageFile(dir string, src io.Reader) (stagedFile, error) {
	reader := bufio.NewReader(io.LimitReader(src, maxAttachmentSize+1))
	head, err := reader.Peek(512)
	if len(head) == 0 || (err != nil && !errors.Is(err, io.EOF)) {
		return stagedFile{}, errors.New("文件数据无效，请重新选择")
	}
	detected := http.DetectContentType(head)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return stagedFile{}, attachmentStorageError(err)
	}
	dst, err := os.CreateTemp(dir, ".upload-*")
	if err != nil {
		return stagedFile{}, attachmentStorageError(err)
	}
	size, err := io.Copy(dst, reader)
	closeErr := dst.Close()
	if err != nil || closeErr != nil || size > maxAttachmentSize {
		// Close before unlinking on Windows, including partial writes.
		_ = os.Remove(dst.Name())
		if size > maxAttachmentSize {
			return stagedFile{}, errors.New("单个文件不能超过 20 MB")
		}
		var pathErr *os.PathError
		if closeErr != nil || errors.As(err, &pathErr) {
			return stagedFile{}, attachmentStorageError(errors.Join(err, closeErr))
		}
		return stagedFile{}, errors.New("文件数据无效，请重新选择")
	}
	return stagedFile{path: dst.Name(), detected: detected, size: int(size)}, nil
}

func (item fileUpload) save(dir string) (attachment, error) {
	file := item.staged
	if file == nil {
		data := strings.TrimSpace(item.Data)
		if idx := strings.Index(data, ","); strings.HasPrefix(data, "data:") && idx >= 0 {
			data = data[idx+1:]
		}
		decoded, err := stageFile(dir, base64.NewDecoder(base64.StdEncoding, strings.NewReader(data)))
		if err != nil {
			return attachment{}, err
		}
		file = &decoded
	}
	name := filepath.Base(strings.TrimSpace(item.Name))
	if name == "." || name == string(filepath.Separator) {
		name = ""
	}
	ext := safeExtension(name)
	if imageExt, ok := allowedImageExt[file.detected]; ok {
		ext = imageExt
	}
	id := rand.Text() + ext
	if err := os.Rename(file.path, filepath.Join(dir, id)); err != nil {
		_ = os.Remove(file.path)
		return attachment{}, attachmentStorageError(err)
	}
	file.path = ""
	if name == "" {
		name = id
	}
	return attachment{ID: id, Name: name, Mime: normalizeUploadMime(item.Mime, ext, file.detected), Size: file.size}, nil
}

func (a *app) saveAttachments(uploads []fileUpload) ([]attachment, error) {
	if len(uploads) == 0 {
		return nil, nil
	}
	if len(uploads) > maxAttachments {
		return nil, errors.New("最多上传 6 个附件")
	}
	dir := filepath.Join(a.home, "attachments")
	saved := make([]attachment, 0, len(uploads))
	for _, item := range uploads {
		att, err := item.save(dir)
		if err != nil {
			a.removeAttachments(attachmentIDs(saved))
			return nil, err
		}
		saved = append(saved, att)
	}
	return saved, nil
}
