package main

import (
	"bufio"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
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
	Name string `json:"name,omitempty"`
	Mime string `json:"mime"`
	Data string `json:"data"`
	part *multipart.FileHeader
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

func decodeInput(r *http.Request, req *input) error {
	var err error
	if acceptsUploads(r) && isMultipart(r) {
		// Spool files to request-scoped temporary storage before checking goal
		// state. net/http removes the form when the handler returns.
		err = r.ParseMultipartForm(0)
		if err == nil {
			return req.decodeForm(r.MultipartForm)
		}
	} else {
		err = json.NewDecoder(r.Body).Decode(req)
	}
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			return errors.New("单个文件不能超过 20 MB")
		}
		return errors.New("无效请求")
	}
	return nil
}

func (req *input) decodeForm(form *multipart.Form) error {
	payload, files := form.Value["payload"], form.File["file"]
	if len(files) > maxAttachments {
		return errors.New("最多上传 6 个附件")
	}
	if len(form.Value) != 1 || len(form.File) != 1 || len(payload) != 1 || len(files) == 0 {
		return errors.New("无效请求")
	}
	if len(payload[0]) > maxMetadataSize || json.Unmarshal([]byte(payload[0]), req) != nil || len(req.Attachments) != len(files) {
		return errors.New("无效请求")
	}
	for i, file := range files {
		if req.Attachments[i].Data != "" {
			return errors.New("无效请求")
		}
		req.Attachments[i].part = file
	}
	return nil
}

func (item fileUpload) open() (io.ReadCloser, error) {
	if item.part != nil {
		if item.part.Size > maxAttachmentSize {
			return nil, errors.New("单个文件不能超过 20 MB")
		}
		return item.part.Open()
	}
	data := strings.TrimSpace(item.Data)
	if idx := strings.Index(data, ","); strings.HasPrefix(data, "data:") && idx >= 0 {
		data = data[idx+1:]
	}
	return io.NopCloser(base64.NewDecoder(base64.StdEncoding, strings.NewReader(data))), nil
}

func (item fileUpload) save(dir string) (attachment, error) {
	src, err := item.open()
	if err != nil {
		return attachment{}, err
	}
	defer src.Close()
	reader := bufio.NewReader(io.LimitReader(src, maxAttachmentSize+1))
	head, err := reader.Peek(512)
	if len(head) == 0 || (err != nil && !errors.Is(err, io.EOF)) {
		return attachment{}, errors.New("文件数据无效，请重新选择")
	}
	name := filepath.Base(strings.TrimSpace(item.Name))
	if name == "." || name == string(filepath.Separator) {
		name = ""
	}
	detected := http.DetectContentType(head)
	ext := safeExtension(name)
	if imageExt, ok := allowedImageExt[detected]; ok {
		ext = imageExt
	}
	id := rand.Text() + ext
	path := filepath.Join(dir, id)
	dst, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return attachment{}, err
	}
	size, err := io.Copy(dst, reader)
	closeErr := dst.Close()
	if err != nil || closeErr != nil || size > maxAttachmentSize {
		// Close before unlinking on Windows, including partial writes.
		_ = os.Remove(path)
		if size > maxAttachmentSize {
			return attachment{}, errors.New("单个文件不能超过 20 MB")
		}
		var corrupt base64.CorruptInputError
		if errors.As(err, &corrupt) || errors.Is(err, io.ErrUnexpectedEOF) {
			return attachment{}, errors.New("文件数据无效，请重新选择")
		}
		return attachment{}, errors.Join(err, closeErr)
	}
	if name == "" {
		name = id
	}
	return attachment{ID: id, Name: name, Mime: normalizeUploadMime(item.Mime, ext, detected), Size: int(size)}, nil
}

func (a *app) saveAttachments(uploads []fileUpload) ([]attachment, error) {
	if len(uploads) == 0 {
		return nil, nil
	}
	if len(uploads) > maxAttachments {
		return nil, errors.New("最多上传 6 个附件")
	}
	dir := filepath.Join(a.home, "attachments")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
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
