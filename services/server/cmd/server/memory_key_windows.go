package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Protect each settings revision with the current Windows user's DPAPI key.
// SQLite stores only the opaque revision ID, just as it does on macOS.
func memorySecret(id string, data []byte, remove bool) ([]byte, error) {
	if !filepath.IsLocal(id) || filepath.Base(id) != id || id == "." {
		return nil, errors.New("无效模型配置")
	}
	dir, err := os.UserConfigDir()
	if err != nil {
		return nil, err
	}
	path := filepath.Join(dir, "One IDE", "keys", id+".dpapi")
	if remove {
		return nil, os.Remove(path)
	}
	save := data != nil
	if !save {
		data, err = os.ReadFile(path)
		if err != nil {
			return nil, err
		}
	}
	in := windows.DataBlob{Size: uint32(len(data)), Data: unsafe.SliceData(data)}
	var out windows.DataBlob
	if save {
		err = windows.CryptProtectData(&in, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out)
	} else {
		err = windows.CryptUnprotectData(&in, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out)
	}
	if err != nil {
		return nil, err
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(out.Data)))
	result := unsafe.Slice(out.Data, out.Size)
	if !save {
		defer clear(result)
		return bytes.Clone(result), nil
	}
	if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	return nil, os.WriteFile(path, result, 0600)
}
