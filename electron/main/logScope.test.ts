/**
 * A project's log scope (package 15): its id, label and SSH host, plus the host id and name the hosts list last gave
 * (`local` for a local project the list has not named yet). Best-effort: a store that throws still yields the id.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ getProject: vi.fn() }));
vi.mock('./store/projects', () => store);

import { projectLogScope } from './logScope';
import { noteHosts, resetHostIndexForTest } from './hosts/hostIndex';

describe('projectLogScope', () => {
  beforeEach(() => {
    resetHostIndexForTest();
    store.getProject.mockReset();
  });

  it('names the host the hosts list put the project on', () => {
    store.getProject.mockReturnValue({ label: 'api', connection: { kind: 'remote', host: 'build.example.com' } });
    noteHosts([{ hostId: 'h1', name: 'build', projectIds: ['p1'] }]);
    expect(projectLogScope('p1')).toEqual({ project: 'p1', projectName: 'api', host: 'build.example.com', hostId: 'h1', hostName: 'build' });
  });

  it('a local project is on the local host; a remote one not listed yet has no host id', () => {
    store.getProject.mockReturnValueOnce({ label: 'notes', connection: { kind: 'local', rootPath: '/n' } });
    expect(projectLogScope('p3')).toEqual({ project: 'p3', projectName: 'notes', hostId: 'local' });
    store.getProject.mockReturnValueOnce({ label: 'api', connection: { kind: 'remote', host: 'b' } });
    expect(projectLogScope('p1')).toEqual({ project: 'p1', projectName: 'api', host: 'b' });
  });

  it('no id gives no scope; a store that throws still gives the id', () => {
    expect(projectLogScope(null)).toBeUndefined();
    store.getProject.mockImplementation(() => {
      throw new Error('locked');
    });
    expect(projectLogScope('p1')).toEqual({ project: 'p1' });
  });
});
