package main

/*
#cgo LDFLAGS: -framework Security -framework CoreFoundation
#cgo CFLAGS: -Wno-deprecated-declarations
#include <Security/Security.h>
#include <stdlib.h>
#include <string.h>

static OSStatus secret(const char *id,void *value,UInt32 size,int remove,void **out,UInt32 *n) {
 const char service[] = "One IDE MemoryH";
 if(value) return SecKeychainAddGenericPassword(NULL,sizeof(service)-1,service,strlen(id),id,size,value,NULL);
 SecKeychainItemRef item=NULL;
 OSStatus code = SecKeychainFindGenericPassword(NULL,sizeof(service)-1,service,strlen(id),id,remove ? NULL : n,remove ? NULL : out,&item);
 if(!code && remove)code=SecKeychainItemDelete(item);
 if(item) CFRelease(item);
 return code;
}
*/
import "C"
import (
	"errors"
	"unsafe"
)

// One Keychain entry per committed settings revision. SQLite contains only its ID.
func memorySecret(id string, data []byte, remove bool) ([]byte, error) {
	account := C.CString(id)
	defer C.free(unsafe.Pointer(account))
	var input, output unsafe.Pointer
	var size C.UInt32
	var del C.int
	if remove {
		del = 1
	}
	if data != nil {
		input = C.CBytes(data)
		defer C.free(input)
	}
	if C.secret(account, input, C.UInt32(len(data)), del, &output, &size) != 0 {
		return nil, errors.New("无法访问记忆服务的钥匙串条目")
	}
	if output == nil {
		return nil, nil
	}
	defer C.SecKeychainItemFreeContent(nil, output)
	return C.GoBytes(output, C.int(size)), nil
}
