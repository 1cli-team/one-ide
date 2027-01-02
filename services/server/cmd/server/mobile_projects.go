package main

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// The pairing receipt and both settings screens use the same display ID.
// Only the desktop receives the full ID used to change grants.
const mobilePairingRef = "substr(id,1,8)"
const mobileAccessColumns = mobilePairingRef + " AS pairingRef,root,commands"

var errMobileRootChanged = errors.New("电脑已更换共享目录，请重新选择")

type mobileAccess struct {
	PairingRef string `json:"pairingRef"`
	Root       string `json:"root"`
	Commands   bool   `json:"commands"`
	Revision   string `json:"revision,omitempty"`
	Multipart  bool   `json:"multipart,omitempty"`
}

func (a *app) setMobileAccess(p input) error {
	if p.Root != nil && *p.Root != "" {
		dir, err := filepath.EvalSymlinks(*p.Root)
		if err != nil || !filepath.IsAbs(dir) || filepath.Dir(dir) == dir {
			return errors.New("请选择具体的项目目录")
		}
		if info, err := os.Stat(dir); err != nil || !info.IsDir() {
			return errors.New("项目目录不可用")
		}
		p.Root = &dir
	}
	result, err := a.db.Exec("UPDATE mobile_devices SET root=COALESCE(?,root),commands=COALESCE(?,commands) WHERE id=?", p.Root, p.Commands, p.ID)
	if err != nil {
		return err
	}
	if n, _ := result.RowsAffected(); n == 0 {
		return errors.New("设备已移除")
	}
	return nil
}

func (access mobileAccess) projectPath(relative, expectedRoot string) (string, error) {
	if access.Root == "" {
		return "", errors.New("请先在电脑的手机连接设置中为此设备选择项目目录")
	}
	// A relative path picked before a desktop folder change must not point
	// somewhere else. Older clients omit expectedRoot. Only use the stored root.
	if expectedRoot != "" && expectedRoot != filepath.ToSlash(access.Root) {
		return "", errMobileRootChanged
	}
	// Clients use slash-separated paths even when the desktop is on Windows.
	relative = filepath.FromSlash(relative)
	if relative != "" && (!filepath.IsLocal(relative) || filepath.Clean(relative) != relative) {
		return "", errors.New("请选择授权目录内的文件夹")
	}
	path := filepath.Join(access.Root, relative)
	actual, err := filepath.EvalSymlinks(path)
	if err != nil || actual != path {
		return "", errors.New("目录已移动或包含符号链接，请重新选择")
	}
	info, err := os.Stat(path)
	if err != nil || !info.IsDir() {
		return "", errors.New("目录不可用")
	}
	return path, nil
}

func (access mobileAccess) folders(relative, expectedRoot string) ([]string, error) {
	if _, err := access.projectPath(relative, expectedRoot); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(access.Root)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	dir, err := root.Open(filepath.Clean(relative))
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	entries, err := dir.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	result := []string{}
	for _, entry := range entries {
		if entry.IsDir() {
			result = append(result, entry.Name())
		}
	}
	slices.Sort(result)
	return result, nil
}

func (a *app) createFolder(phone *mobileAccess, p input) (any, error) {
	name := strings.TrimSpace(p.Name)
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\") || strings.ContainsRune(name, 0) || !filepath.IsLocal(name) || filepath.Base(name) != name {
		return nil, errors.New("文件夹名无效")
	}
	var baseDir, rel string
	if p.Project != "" {
		dir, err := a.projectDir(p.Project)
		if err != nil {
			return nil, err
		}
		baseDir = dir
		if p.Path == "" {
			rel = "."
		} else {
			rel = filepath.Clean(filepath.FromSlash(p.Path))
			if !filepath.IsLocal(rel) {
				return nil, errors.New("无效目录")
			}
		}
	} else {
		if phone == nil {
			return nil, errors.New("仅用于手机选择项目目录")
		}
		if _, err := phone.projectPath(p.Path, p.ExpectedRoot); err != nil {
			return nil, err
		}
		baseDir = phone.Root
		rel = filepath.Clean(filepath.FromSlash(p.Path))
	}
	root, err := os.OpenRoot(baseDir)
	if err != nil {
		return nil, errors.New("目录不可用")
	}
	defer root.Close()
	info, err := root.Lstat(rel)
	if err != nil || !info.IsDir() {
		return nil, errors.New("目录不可用")
	}
	target := name
	if rel != "." {
		target = filepath.Join(rel, name)
	}
	if _, err := root.Lstat(target); err == nil {
		return nil, errors.New("目标目录已存在，请换一个名称")
	}
	if err := root.Mkdir(target, 0o755); err != nil {
		if errors.Is(err, os.ErrExist) {
			return nil, errors.New("目标目录已存在，请换一个名称")
		}
		return nil, errors.New("无法创建文件夹")
	}
	return object{"name": name, "path": filepath.ToSlash(target)}, nil
}
