package main

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"
)

type brokerInfo struct {
	Dir       string
	Meta      brokerMeta
	Live      bool // the broker process still exists
	Reply     brokerReply
	Reachable bool
}

func processAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || err == syscall.EPERM
}

// socketDead reports a dial error that means the broker is gone: its socket file is
// left but nothing listens (a crash), so a live pid is a reused one. A missing socket
// is not that: a stopping broker unlinks it first and keeps its directory until its
// binary is gone.
func socketDead(err error) bool {
	return errors.Is(err, syscall.ECONNREFUSED)
}

func waitGone(dir string, d time.Duration) bool {
	end := time.Now().Add(d)
	for time.Now().Before(end) {
		if _, err := os.Lstat(dir); os.IsNotExist(err) {
			return true
		}
		time.Sleep(25 * time.Millisecond)
	}
	return false
}

// listBrokers reads every broker directory under root.
func listBrokers(root string) []brokerInfo {
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	var out []brokerInfo
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		dir := filepath.Join(root, e.Name())
		raw, err := os.ReadFile(filepath.Join(dir, brokerMetaName))
		if err != nil {
			continue
		}
		var m brokerMeta
		if json.Unmarshal(raw, &m) != nil {
			continue
		}
		info := brokerInfo{Dir: dir, Meta: m, Live: processAlive(m.Pid)}
		if info.Live {
			conn, _, rep, err := dialBroker(dir, brokerRequest{Op: "status"})
			switch {
			case err == nil:
				conn.Close()
				info.Reply, info.Reachable = rep, true
			case socketDead(err):
				info.Live = false // the pid is something else now, or the broker is leaving
			}
		}
		out = append(out, info)
	}
	return out
}

// collectBrokers stops the brokers of one profile whose binary has ended and
// removes the directories of that profile's brokers whose process is gone. It never
// touches a broker with another profile hash. It returns the directories it handled.
func collectBrokers(root, profileHash string) []string {
	var done []string
	for _, b := range listBrokers(root) {
		if b.Meta.ProfileHash != profileHash {
			continue
		}
		switch {
		case !b.Live:
			_ = os.RemoveAll(b.Dir)
			done = append(done, b.Dir)
		case b.Reachable && b.Reply.Exited:
			if conn, _, _, err := dialBroker(b.Dir, brokerRequest{Op: "stop"}); err == nil {
				conn.Close()
			}
			done = append(done, b.Dir)
		}
	}
	return done
}

// readStopRecord reads one stop record file of root: a regular file named <broker id>.killed.json,
// small, of this profile, never followed through a symlink.
func readStopRecord(root, name, profileHash string) (stopRecord, bool) {
	var rec stopRecord
	id, ok := strings.CutSuffix(name, stopRecordSuffix)
	if !ok || !brokerIDRE.MatchString(id) {
		return rec, false
	}
	f, err := os.OpenFile(filepath.Join(root, name), os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return rec, false
	}
	defer f.Close()
	if st, err := f.Stat(); err != nil || !st.Mode().IsRegular() || st.Size() > 4096 {
		return rec, false
	}
	raw, err := io.ReadAll(io.LimitReader(f, 4097))
	if err != nil || json.Unmarshal(raw, &rec) != nil || rec.ID != id || rec.ProfileHash != profileHash {
		return rec, false
	}
	return rec, true
}

// listStopRecords returns root's stop records of one profile, oldest first.
func listStopRecords(root, profileHash string) []stopRecord {
	entries, err := os.ReadDir(root)
	if err != nil {
		return []stopRecord{}
	}
	out := []stopRecord{}
	for _, e := range entries {
		if rec, ok := readStopRecord(root, e.Name(), profileHash); ok {
			out = append(out, rec)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].StoppedAt.Before(out[j].StoppedAt) })
	return out
}

// pruneStopRecords removes root's (the profile's own broker root) stop records written before
// cutoff, and, once as old by their own modification time, a record it cannot read as this
// profile's and a record's leftover temporary file (a write that never reached its rename). Only
// names of the record form are touched, and a symlink is removed itself, never followed.
func pruneStopRecords(root, profileHash string, cutoff time.Time) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, e := range entries {
		name := e.Name()
		if rec, ok := readStopRecord(root, name, profileHash); ok {
			if rec.StoppedAt.Before(cutoff) {
				_ = os.Remove(filepath.Join(root, name))
			}
			continue
		}
		id, ok := strings.CutSuffix(strings.TrimSuffix(name, ".tmp"), stopRecordSuffix)
		if !ok || !brokerIDRE.MatchString(id) {
			continue
		}
		if st, err := os.Lstat(filepath.Join(root, name)); err == nil && st.ModTime().Before(cutoff) {
			_ = os.Remove(filepath.Join(root, name))
		}
	}
}
