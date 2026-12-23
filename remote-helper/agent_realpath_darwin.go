//go:build darwin

package main

import (
	"os"
	"syscall"
	"unsafe"
)

const fGetPath = 50 // F_GETPATH

// onDiskPath asks the OS for a directory's canonical spelling, including the letter case it has
// on disk (what realpath(3) and codex report); a symlink-free path given in another case would
// otherwise key a different trust entry.
func onDiskPath(p string) string {
	f, err := os.Open(p)
	if err != nil {
		return p
	}
	defer f.Close()
	buf := make([]byte, 1024)
	if _, _, e := syscall.Syscall(syscall.SYS_FCNTL, f.Fd(), fGetPath, uintptr(unsafe.Pointer(&buf[0]))); e != 0 {
		return p
	}
	for i, c := range buf {
		if c == 0 {
			return string(buf[:i])
		}
	}
	return p
}
