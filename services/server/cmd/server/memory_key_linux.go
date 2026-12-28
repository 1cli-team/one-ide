//go:build linux

package main

/*
#cgo pkg-config: libsecret-1
#include <libsecret/secret.h>
#include <stdlib.h>

static const SecretSchema* memoryh_schema(void) {
	static const SecretSchema schema = {
		"dev.1cli.one-ide.memoryh", SECRET_SCHEMA_NONE,
		{
			{ "account", SECRET_SCHEMA_ATTRIBUTE_STRING },
			{ NULL, 0 }
		}
	};
	return &schema;
}

static int secret_store(const char *id, const char *value) {
	GError *err = NULL;
	gboolean ok = secret_password_store_sync(
		memoryh_schema(),
		SECRET_COLLECTION_DEFAULT,
		"One IDE MemoryH",
		value,
		NULL,
		&err,
		"account", id,
		NULL
	);
	if (err != NULL) {
		g_error_free(err);
		return -1;
	}
	return ok ? 0 : -1;
}

static char* secret_lookup(const char *id) {
	GError *err = NULL;
	gchar *pw = secret_password_lookup_sync(
		memoryh_schema(),
		NULL,
		&err,
		"account", id,
		NULL
	);
	if (err != NULL) {
		g_error_free(err);
		return NULL;
	}
	return pw;
}

static int secret_remove(const char *id) {
	GError *err = NULL;
	gboolean ok = secret_password_clear_sync(
		memoryh_schema(),
		NULL,
		&err,
		"account", id,
		NULL
	);
	if (err != NULL) {
		g_error_free(err);
		return -1;
	}
	return ok ? 0 : -1;
}
*/
import "C"
import (
	"encoding/base64"
	"errors"
	"path/filepath"
	"unsafe"
)

var errLinuxKeyring = errors.New("无法访问系统密钥环，请确认已启动密钥环服务")

func memorySecret(id string, data []byte, remove bool) ([]byte, error) {
	if !filepath.IsLocal(id) || filepath.Base(id) != id || id == "." {
		return nil, errors.New("无效模型配置")
	}
	account := C.CString(id)
	defer C.free(unsafe.Pointer(account))
	if remove {
		if C.secret_remove(account) != 0 {
			return nil, errLinuxKeyring
		}
		return nil, nil
	}
	if data != nil {
		encoded := base64.StdEncoding.EncodeToString(data)
		value := C.CString(encoded)
		defer C.free(unsafe.Pointer(value))
		if C.secret_store(account, value) != 0 {
			return nil, errLinuxKeyring
		}
		return nil, nil
	}
	pw := C.secret_lookup(account)
	if pw == nil {
		return nil, errLinuxKeyring
	}
	defer C.secret_password_free(pw)
	return base64.StdEncoding.DecodeString(C.GoString(pw))
}
