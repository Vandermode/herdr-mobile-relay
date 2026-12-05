//go:build linux

package powr

import (
	"errors"
	"fmt"
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

// An O_PATH descriptor keeps the selected socket inode alive across unlink.
// A fresh Core bound at the same path cannot inherit a desktop share.
type CorePin struct {
	file *os.File
	info os.FileInfo
}

func PinCore(path string) (*CorePin, error) {
	fd, err := unix.Open(path, unix.O_PATH|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), path)
	st, err := f.Stat()
	if err != nil || st.Mode()&os.ModeSocket == 0 || st.Sys().(*syscall.Stat_t).Uid != uint32(os.Getuid()) {
		f.Close()
		return nil, errors.New("local Core socket unavailable")
	}
	return &CorePin{file: f, info: st}, nil
}

func (p *CorePin) Socket() string { return fmt.Sprintf("/proc/self/fd/%d", p.file.Fd()) }
func (p *CorePin) Close() error   { return p.file.Close() }

func (s *Service) coreAvailable() bool {
	if s.coreChanged || s.Pin == nil {
		return false
	}
	current, err := os.Lstat(s.Core)
	if err != nil || !os.SameFile(current, s.Pin.info) {
		s.coreChanged = true
	}
	return !s.coreChanged
}
