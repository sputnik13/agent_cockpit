import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false } }));

import { localMuxSocketPath } from './mux';

interface SocketPathCase {
  name: string;
  home: string;
  socket_path: string;
  relocated: boolean;
}

interface SocketPathFixture {
  max_socket_path_bytes: number;
  cases: SocketPathCase[];
}

// The same file is replayed by cockpit-mux/daemon (TestSocketPathMatchesSharedFixture): the app dials the path the
// daemon listens on only while both sides agree on every case.
const fixture = JSON.parse(
  readFileSync(join(__dirname, '..', '..', '..', '..', 'cockpit-mux', 'daemon', 'testdata', 'socket_path.json'), 'utf8'),
) as SocketPathFixture;

const uid = String(process.getuid?.() ?? 0);

describe('localMuxSocketPath (shared fixture with daemon.SocketPath)', () => {
  it('loads cases', () => {
    expect(fixture.cases.length).toBeGreaterThan(0);
  });

  it('keeps a case whose socket path fits in UTF-16 units but not in bytes', () => {
    // Guards the fixture itself: without such a case a `.length` comparison would pass it.
    const discriminating = fixture.cases.filter((c) => {
      const ordinary = join(c.home, 'mux.sock');
      return (
        c.relocated &&
        ordinary.length <= fixture.max_socket_path_bytes &&
        Buffer.byteLength(ordinary, 'utf8') > fixture.max_socket_path_bytes
      );
    });
    expect(discriminating.length).toBeGreaterThan(0);
  });

  for (const c of fixture.cases) {
    it(c.name, () => {
      const path = localMuxSocketPath(c.home);
      expect(path).toBe(c.socket_path.replace('{uid}', uid));
      expect(path.startsWith(`/tmp/acm-${uid}/`)).toBe(c.relocated);
    });
  }
});
