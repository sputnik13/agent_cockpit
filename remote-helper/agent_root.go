package main

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// brokerBase is the directory that holds the per-user broker directory. It is /tmp, as
// the usual per-user socket directories are, and not /run/user/<uid>: logind removes that directory when the
// user's last session ends (without lingering), which would take every broker's socket
// and key with it while the broker kept running. A variable so a test can point it at
// a temporary directory; nothing from the host reaches it.
var brokerBase = func() (string, error) { return "/tmp", nil }

// profileDirLen is how much of the profile hash names a directory. The app's hash is 64
// hex characters, which alone would overflow a socket path (104 bytes on macOS, 108 on
// Linux); the full hash is kept in each broker's metadata and compared there.
const profileDirLen = 16

func ownedBy(st os.FileInfo, uid int) bool {
	sys, ok := st.Sys().(*syscall.Stat_t)
	return ok && int(sys.Uid) == uid
}

// brokerRoot returns the private directory that holds one profile's brokers, creating
// it when asked. Below the base every component must be a real directory (never a
// symlink) owned by this user with no group or other access, so another local user
// cannot plant or replace what a broker or a collector later opens or deletes. In a
// sticky /tmp another user can only make us refuse, never take over.
func brokerRoot(profileHash string, create bool) (string, error) {
	if !agentProfileHashRE.MatchString(profileHash) {
		return "", fmt.Errorf("agent broker: profile hash is not valid")
	}
	base, err := brokerBase()
	if err != nil {
		return "", err
	}
	uid := os.Getuid()
	// The base must be ours and closed to others, or a shared directory with the sticky
	// bit (like /tmp), where another user cannot rename our directory away.
	if st, err := os.Stat(base); err != nil || !st.IsDir() ||
		(st.Mode()&os.ModeSticky == 0 && !(ownedBy(st, uid) && st.Mode().Perm()&0o022 == 0)) {
		return "", fmt.Errorf("agent broker: %s is not a safe base directory", base)
	}
	short := profileHash
	if len(short) > profileDirLen {
		short = short[:profileDirLen]
	}
	p := base
	for _, part := range []string{fmt.Sprintf("cockpit-agent-%d", uid), short} {
		p = filepath.Join(p, part)
		st, err := os.Lstat(p)
		if os.IsNotExist(err) && create {
			if err := os.Mkdir(p, 0o700); err != nil && !os.IsExist(err) {
				return "", err
			}
			st, err = os.Lstat(p)
		}
		if err != nil {
			return "", err
		}
		if !st.IsDir() || st.Mode()&os.ModeSymlink != 0 || !ownedBy(st, uid) || st.Mode().Perm()&0o077 != 0 {
			return "", fmt.Errorf("agent broker: %s is not a private directory owned by this user", p)
		}
	}
	return p, nil
}
