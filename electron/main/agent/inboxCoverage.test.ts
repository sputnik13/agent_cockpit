import { describe, expect, it } from 'vitest';
import type { ConnectionState } from '@shared/providers/types';
import { inboxCoverageOf, type CoverageDeps } from './inboxCoverage';

/** p1's folder is on host-a (id `a`); its agent tabs: `tabs` hosts. State by presence host (absent key: the folder's). */
function deps(tabs: string[], states: Record<string, ConnectionState | undefined>): CoverageDeps {
  return {
    projects: () => [{ id: 'p1', label: 'infra', folderHost: 'host-a' }],
    folderHostId: () => 'a',
    recordedHosts: () => tabs,
    stateOf: (_p, hostId) => states[hostId ?? 'a'],
    hostName: (_p, hostId) => (hostId === 'b' ? 'host-b' : hostId),
  };
}

describe('inbox coverage goes by the presence an agent runs on (main)', () => {
  it('a project folder that is up with an agent presence that is down is uncovered on that host', () => {
    const out = inboxCoverageOf(deps(['b', 'b'], { a: 'connected', b: 'disconnected' }));
    expect(out).toEqual([{ projectId: 'p1', label: 'infra', host: 'host-b', hostId: 'b', agents: 2, state: 'disconnected' }]);
  });

  it('a presence with no session at all is disconnected', () => {
    expect(inboxCoverageOf(deps(['b'], { a: 'connected' }))).toHaveLength(1);
  });

  it('everything connected is covered', () => {
    expect(inboxCoverageOf(deps(['a', 'b'], { a: 'connected', b: 'connected' }))).toEqual([]);
  });

  it('a down project folder with its own tabs still names the folder host, with no host id', () => {
    const out = inboxCoverageOf(deps(['a', 'b'], { a: 'failed', b: 'connected' }));
    expect(out).toEqual([{ projectId: 'p1', label: 'infra', host: 'host-a', agents: 1, state: 'failed' }]);
  });

  it('a project with no agent tabs is never uncovered', () => {
    expect(inboxCoverageOf(deps([], { a: 'disconnected' }))).toEqual([]);
  });
});
