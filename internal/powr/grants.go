//go:build linux

package powr

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"syscall"
)

func randomID() string {
	var b [32]byte
	rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// Called with Service.Mu held. The byte-range lock identifies a live gateway.
// A separate flock orders revocation against the adapter's provider dispatch.
func (s *Service) grantFor(device string) (string, error) {
	if f := s.grants[device]; f != nil {
		return filepath.Base(f.Name()), nil
	}
	dir := filepath.Join(s.AdapterDir, ".powr-grants")
	if err := os.Mkdir(dir, 0700); err != nil && !os.IsExist(err) {
		return "", err
	}
	d, err := os.Lstat(dir)
	if err != nil || !d.IsDir() || d.Mode().Perm() != 0700 || d.Sys().(*syscall.Stat_t).Uid != uint32(os.Getuid()) {
		return "", errors.New("private grant directory unavailable")
	}
	id := randomID()
	f, err := os.OpenFile(filepath.Join(dir, id), os.O_RDWR|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return "", err
	}
	lock := syscall.Flock_t{Type: syscall.F_WRLCK, Whence: 0, Start: 0, Len: 1}
	if err := syscall.FcntlFlock(f.Fd(), syscall.F_SETLK, &lock); err != nil {
		os.Remove(f.Name())
		f.Close()
		return "", err
	}
	if s.grants == nil {
		s.grants = make(map[string]*os.File)
	}
	s.grants[device] = f
	return id, nil
}

// Keep Mu until every dispatched write has crossed the adapter's submission
// point. A request which hasn't reached that point must recheck the directory
// entry after acquiring its shared flock and will see that the file is gone.
func (s *Service) revokeGrant(device string) error {
	f := s.grants[device]
	if f == nil {
		return nil
	}
	for {
		err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX)
		if err != syscall.EINTR {
			if err != nil {
				return err
			}
			break
		}
	}
	if err := os.Remove(f.Name()); err != nil && !os.IsNotExist(err) {
		syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		return err
	}
	delete(s.grants, device)
	return f.Close()
}

func (s *Service) revokeAll() error {
	var err error
	for device := range s.grants {
		err = errors.Join(err, s.revokeGrant(device))
	}
	return err
}
