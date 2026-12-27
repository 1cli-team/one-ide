package main

import (
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

type attachment struct {
	ID   string `json:"id"`
	Name string `json:"name,omitempty"`
	Mime string `json:"mime"`
	Size int    `json:"size"`
}

var allowedImageExt = map[string]string{
	"image/png":  ".png",
	"image/jpeg": ".jpg",
	"image/webp": ".webp",
	"image/gif":  ".gif",
}

var (
	attachmentIDPattern = regexp.MustCompile(`^[A-Z0-9]{16,64}(\.[a-z0-9]{1,12})?$`)
	safeExtPattern      = regexp.MustCompile(`^\.[a-z0-9]{1,12}$`)
)

func isImageMime(m string) bool {
	_, ok := allowedImageExt[m]
	return ok
}

func allImages(atts []attachment) bool {
	if len(atts) == 0 {
		return false
	}
	for _, att := range atts {
		if !isImageMime(att.Mime) {
			return false
		}
	}
	return true
}

func attachmentIDs(atts []attachment) []string {
	ids := make([]string, 0, len(atts))
	for _, att := range atts {
		if att.ID != "" {
			ids = append(ids, att.ID)
		}
	}
	return ids
}

func (a *app) removeAttachments(ids []string) {
	for _, id := range ids {
		if attachmentIDPattern.MatchString(id) {
			_ = os.Remove(filepath.Join(a.home, "attachments", id))
		}
	}
}

func safeExtension(name string) string {
	ext := strings.ToLower(filepath.Ext(strings.TrimSpace(name)))
	if safeExtPattern.MatchString(ext) {
		return ext
	}
	return ".bin"
}

func normalizeUploadMime(rawMime, ext, detected string) string {
	if isImageMime(detected) {
		return detected
	}
	mediaType, _, err := mime.ParseMediaType(strings.TrimSpace(rawMime))
	if err == nil && mediaType != "" && !isImageMime(mediaType) && mediaType != "application/octet-stream" {
		return mediaType
	}
	if byExt := mime.TypeByExtension(ext); byExt != "" {
		if mt, _, err := mime.ParseMediaType(byExt); err == nil && mt != "" && !isImageMime(mt) {
			return mt
		}
	}
	if detected != "" && !isImageMime(detected) {
		if mt, _, err := mime.ParseMediaType(detected); err == nil && mt != "" {
			return mt
		}
	}
	return "application/octet-stream"
}

func formatAttachmentSize(size int) string {
	switch {
	case size >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(size)/float64(1<<20))
	case size >= 1<<10:
		return fmt.Sprintf("%.1f KB", float64(size)/float64(1<<10))
	default:
		return fmt.Sprintf("%d B", size)
	}
}

func formatAttachmentSummary(atts []attachment) string {
	if len(atts) == 0 {
		return ""
	}
	if allImages(atts) {
		if len(atts) == 1 {
			return "[图片]"
		}
		return fmt.Sprintf("[图片 ×%d]", len(atts))
	}
	names := make([]string, 0, len(atts))
	for _, att := range atts {
		name := strings.TrimSpace(att.Name)
		if name == "" {
			name = att.ID
		}
		names = append(names, name)
	}
	if len(names) == 1 {
		return "[附件: " + names[0] + "]"
	}
	return fmt.Sprintf("[附件 ×%d: %s]", len(names), strings.Join(names, ", "))
}

func (a *app) serveAttachment(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	if !attachmentIDPattern.MatchString(id) {
		http.Error(w, "invalid attachment", 400)
		return
	}
	// Confine reads to this store. Go's Windows root handles also share delete,
	// so an in-flight download cannot block cleanup when a goal is removed.
	f, err := os.OpenInRoot(filepath.Join(a.home, "attachments"), id)
	if err != nil {
		http.Error(w, "not found", 404)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.IsDir() {
		http.Error(w, "not found", 404)
		return
	}
	var head [512]byte
	n, _ := f.Read(head[:])
	detected := http.DetectContentType(head[:n])
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		http.Error(w, "internal error", 500)
		return
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	// Preserve the mobile listener's no-store policy, including for downloads.
	if w.Header().Get("Cache-Control") == "" {
		w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	}
	if isImageMime(detected) && r.URL.Query().Get("download") != "1" {
		w.Header().Set("Content-Type", detected)
	} else {
		filename := filepath.Base(strings.TrimSpace(r.URL.Query().Get("name")))
		if filename == "" || filename == "." || filename == string(filepath.Separator) {
			filename = id
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": filename}))
	}
	http.ServeContent(w, r, id, info.ModTime(), f)
}
