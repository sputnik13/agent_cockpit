package main

import (
	"fmt"
	"io"
	"os"
	"sync"
)

// frameRing keeps the most recent whole frames (one JSON line each) with a
// sequence number, bounded by bytes and backed by a file so a frame is never
// held twice in memory. Sequence numbers start at 1 and never repeat.
type frameRing struct {
	mu      sync.Mutex
	path    string
	f       *os.File
	max     int
	size    int64 // file size
	held    int   // bytes of frames still indexed
	entries []ringEntry
	next    uint64
	notify  chan struct{} // closed and replaced on every append
}

type ringEntry struct {
	seq uint64
	off int64
	n   int
}

type ringFrame struct {
	Seq  uint64
	Line []byte
}

func newFrameRing(path string, maxBytes int) (*frameRing, error) {
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return nil, err
	}
	return newFrameRingFile(f, path, maxBytes), nil
}

// newFrameRingFile takes a file the caller created (new, private, never a symlink).
func newFrameRingFile(f *os.File, path string, maxBytes int) *frameRing {
	return &frameRing{path: path, f: f, max: maxBytes, next: 1, notify: make(chan struct{})}
}

func (r *frameRing) append(line []byte) (uint64, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, err := r.f.WriteAt(line, r.size); err != nil {
		return 0, err
	}
	seq := r.next
	r.next++
	r.entries = append(r.entries, ringEntry{seq: seq, off: r.size, n: len(line)})
	r.size += int64(len(line))
	r.held += len(line)
	// Always keep the newest frame, even one larger than the bound.
	for r.held > r.max && len(r.entries) > 1 {
		r.held -= r.entries[0].n
		r.entries = r.entries[1:]
	}
	var cerr error
	if r.size > int64(r.max)*2+(1<<20) {
		cerr = r.compactLocked()
	}
	close(r.notify) // waiters wake even when compaction failed
	r.notify = make(chan struct{})
	return seq, cerr
}

// compactLocked rewrites the retained frames into a fresh file so the file does
// not grow without bound.
func (r *frameRing) compactLocked() error {
	tmp := r.path + ".tmp"
	nf, err := os.OpenFile(tmp, os.O_RDWR|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	var off int64
	kept := make([]ringEntry, len(r.entries))
	for i, e := range r.entries {
		buf := make([]byte, e.n)
		if _, err := r.f.ReadAt(buf, e.off); err != nil && err != io.EOF {
			nf.Close()
			return err
		}
		if _, err := nf.WriteAt(buf, off); err != nil {
			nf.Close()
			return err
		}
		kept[i] = ringEntry{seq: e.seq, off: off, n: e.n}
		off += int64(e.n)
	}
	if err := os.Rename(tmp, r.path); err != nil {
		nf.Close()
		return err
	}
	r.f.Close()
	r.f, r.entries, r.size = nf, kept, off
	return nil
}

// since returns every held frame newer than lastSeen. gap is true when frames
// between lastSeen and the first returned frame were evicted; first is the
// sequence of the oldest held frame (next when none are held).
func (r *frameRing) since(lastSeen uint64) (frames []ringFrame, gap bool, first uint64, wait <-chan struct{}, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	first = r.next
	if len(r.entries) > 0 {
		first = r.entries[0].seq
	}
	gap = lastSeen+1 < first
	for _, e := range r.entries {
		if e.seq <= lastSeen {
			continue
		}
		buf := make([]byte, e.n)
		if _, rerr := r.f.ReadAt(buf, e.off); rerr != nil && rerr != io.EOF {
			return nil, false, first, nil, fmt.Errorf("ring read: %w", rerr)
		}
		frames = append(frames, ringFrame{Seq: e.seq, Line: buf})
	}
	return frames, gap, first, r.notify, nil
}

// notifyChan is closed by the next append or wake. Take it BEFORE reading any state a
// wake announces, so a change in between still wakes the waiter.
func (r *frameRing) notifyChan() <-chan struct{} {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.notify
}

func (r *frameRing) nextSeq() uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.next
}

func (r *frameRing) close() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.f.Close()
}
