/**
 * Presences as pure derivations: one status per presence, read only by an explicit project and host.
 */
import { describe, expect, it } from 'vitest';
import type { ConnectionState, ConnectionStatus } from '@shared/providers/types';
import { terminalScopeId } from '@shared/hostProject/scope';
import {
  homeStatusEntries,
  presenceScopeId,
  presenceStatusOf,
  presencesOf,
  showsOfflineCard,
  summarizePresences,
  tabOffline,
  withPresenceStatus,
  type Presence,
} from './presence';

const st = (state: ConnectionState, since = 't'): ConnectionStatus => ({ state, since }) as ConnectionStatus;
const scope = (projectId: string, hostId: string): string => terminalScopeId(projectId, hostId, 'local') as string;
const presence = (hostId: string, state: ConnectionState | null, projectFolder = false): Presence => ({
  scopeId: projectFolder ? 'p1' : scope('p1', hostId),
  projectId: 'p1',
  hostId,
  projectFolder,
  status: state === null ? null : st(state),
});

describe('the presence key', () => {
  it('is the project id on the project folder’s host and a project-and-host id elsewhere', () => {
    expect(presenceScopeId('p1', 'local', 'local')).toBe('p1');
    expect(presenceScopeId('p1', 'h2', 'local')).toBe(scope('p1', 'h2'));
    expect(presenceScopeId('p1', 'h2', 'local')).not.toBe(presenceScopeId('p2', 'h2', 'local'));
    expect(presenceScopeId('p1', 'h2', 'local')).not.toBe(presenceScopeId('p1', 'h3', 'local'));
  });

  it('a status is read by the project and host named, never another project’s or host’s', () => {
    const statuses = { p1: st('connected'), p2: st('failed'), [scope('p1', 'h2')]: st('disconnected'), [scope('p2', 'h2')]: st('connecting') };
    expect(presenceStatusOf(statuses, 'p1', 'local', 'local')?.state).toBe('connected');
    expect(presenceStatusOf(statuses, 'p2', 'local', 'local')?.state).toBe('failed');
    expect(presenceStatusOf(statuses, 'p1', 'h2', 'local')?.state).toBe('disconnected');
    expect(presenceStatusOf(statuses, 'p2', 'h2', 'local')?.state).toBe('connecting');
    expect(presenceStatusOf(statuses, 'p1', 'h3', 'local')).toBeNull();
  });
});

describe('withPresenceStatus', () => {
  it('writes one presence and keeps every other entry as it was', () => {
    const home = st('connected');
    const other = st('connected');
    const before = { p1: home, [scope('p1', 'h3')]: other };
    const after = withPresenceStatus(before, scope('p1', 'h2'), st('disconnected'));
    expect(after[scope('p1', 'h2')]?.state).toBe('disconnected');
    expect(after.p1).toBe(home);
    expect(after[scope('p1', 'h3')]).toBe(other);
    expect(before).toEqual({ p1: home, [scope('p1', 'h3')]: other });
  });

  it('the same status again is the same object (no reader re-renders, no edge is seen twice)', () => {
    const before = { p1: st('connected', 'a') };
    expect(withPresenceStatus(before, 'p1', st('connected', 'a'))).toBe(before);
    expect(withPresenceStatus(before, 'p1', st('connected', 'b'))).not.toBe(before);
    expect(withPresenceStatus(before, 'p1', { ...st('connected', 'a'), detail: 'x' })).not.toBe(before);
  });
});

describe('homeStatusEntries', () => {
  it('lists project folder presences only: a presence on another host is never a project', () => {
    const statuses = { p1: st('connected'), [scope('p1', 'h2')]: st('disconnected'), p2: st('failed'), [scope('p2', 'h9')]: st('connected') };
    expect(homeStatusEntries(statuses).map(([id, s]) => [id, s.state])).toEqual([
      ['p1', 'connected'],
      ['p2', 'failed'],
    ]);
  });
});

describe('presencesOf', () => {
  it('one presence per host the project uses or has a status for, the project folder’s first, each with its own status', () => {
    const statuses = {
      p1: st('connected'),
      [scope('p1', 'h2')]: st('disconnected'),
      [scope('p1', 'h4')]: st('connecting'),
      // Another project's presences are not this project's.
      p2: st('failed'),
      [scope('p2', 'h7')]: st('connected'),
    };
    const list = presencesOf({ projectId: 'p1', projectFolderHostId: 'local', usedHostIds: ['h3', 'h2', 'local', 'h3'], statuses });
    expect(list.map((p) => [p.hostId, p.projectFolder, p.status?.state ?? null])).toEqual([
      ['local', true, 'connected'],
      ['h3', false, null],
      ['h2', false, 'disconnected'],
      ['h4', false, 'connecting'],
    ]);
    expect(list[0]!.scopeId).toBe('p1');
    expect(list[2]!.scopeId).toBe(scope('p1', 'h2'));
  });

  it('a host no window uses is a presence only while it is up or on its way (last window closed, then the link drops: no badge, no row)', () => {
    const statuses = {
      p1: st('connected'),
      [scope('p1', 'h2')]: st('disconnected'),
      [scope('p1', 'h3')]: st('failed'),
      [scope('p1', 'h4')]: st('connected'),
      [scope('p1', 'h5')]: st('reconnecting'),
    };
    const unused = presencesOf({ projectId: 'p1', projectFolderHostId: 'local', usedHostIds: [], statuses });
    expect(unused.map((p) => p.hostId)).toEqual(['local', 'h4', 'h5']);
    expect(summarizePresences(presencesOf({ projectId: 'p1', projectFolderHostId: 'local', usedHostIds: [], statuses: { p1: st('connected'), [scope('p1', 'h2')]: st('disconnected') } }), { active: false }).downHostIds).toEqual([]);
    // The same host with a window on it is still reported down.
    const used = presencesOf({ projectId: 'p1', projectFolderHostId: 'local', usedHostIds: ['h2'], statuses });
    expect(used.map((p) => p.hostId)).toContain('h2');
  });

  it('a project with no folder host known has none', () => {
    expect(presencesOf({ projectId: 'p1', projectFolderHostId: null, usedHostIds: ['h2'], statuses: { p1: st('connected') } })).toEqual([]);
  });

  it('a remote project’s own host is its project folder presence, keyed by the project id', () => {
    const list = presencesOf({ projectId: 'p1', projectFolderHostId: 'h1', usedHostIds: ['local'], statuses: { p1: st('failed') } });
    expect(list.map((p) => [p.hostId, p.projectFolder, p.scopeId === 'p1', p.status?.state ?? null])).toEqual([
      ['h1', true, true, 'failed'],
      ['local', false, false, null],
    ]);
  });
});

describe('the offline card and the strike-through', () => {
  it.each([
    ['connected', false, false],
    ['connecting', true, false],
    ['reconnecting', true, false],
    ['disconnected', true, true],
    ['failed', true, true],
    [null, true, true],
  ] as const)('another host %s: card %s, struck through %s', (state, card, struck) => {
    const p = presence('h2', state);
    expect(showsOfflineCard(p)).toBe(card);
    expect(tabOffline(p)).toBe(struck);
  });

  it.each([
    ['connected', false, false],
    ['connecting', true, false],
    // Nothing was torn down: the terminals stay on screen through a reconnect.
    ['reconnecting', false, false],
    ['disconnected', true, true],
    ['failed', true, true],
    // The project is still being opened.
    [null, false, false],
  ] as const)('the project folder’s host %s: card %s, struck through %s', (state, card, struck) => {
    const p = presence('local', state, true);
    expect(showsOfflineCard(p)).toBe(card);
    expect(tabOffline(p)).toBe(struck);
  });
});

describe('summarizePresences (the project tab)', () => {
  const sum = (list: Presence[], active = false) => summarizePresences(list, { active });

  it('nothing reported: not open (accent for the active tab), no badge', () => {
    expect(sum([presence('local', null, true)])).toMatchObject({ tone: 'neutral', pulse: false, downHostIds: [] });
    expect(sum([presence('local', null, true)], true)).toMatchObject({ tone: 'accent', downHostIds: [] });
  });

  it('every presence connected: added, no badge', () => {
    expect(sum([presence('local', 'connected', true), presence('h2', 'connected')])).toMatchObject({
      tone: 'added',
      pulse: false,
      downHostIds: [],
      connected: 2,
      total: 2,
    });
  });

  it('one host of three down: warn and the badge names that host only', () => {
    const s = sum([presence('local', 'connected', true), presence('h2', 'disconnected'), presence('h3', 'connected')]);
    expect(s).toMatchObject({ tone: 'warn', pulse: false, downHostIds: ['h2'], connected: 2, total: 3 });
  });

  it('a host never connected in this run counts as down beside a connected one', () => {
    expect(sum([presence('local', 'connected', true), presence('h2', null)]).downHostIds).toEqual(['h2']);
  });

  it('the project folder’s host down while another host is up is named like any other', () => {
    expect(sum([presence('h1', 'failed', true), presence('local', 'connected')])).toMatchObject({ tone: 'warn', downHostIds: ['h1'] });
  });

  it('hosts still connecting: pulsing warn, and a host not reported yet is not called down', () => {
    expect(sum([presence('local', 'connecting', true), presence('h2', null)])).toMatchObject({ tone: 'warn', pulse: true, downHostIds: [] });
    // A host reported down is still named while another connects.
    expect(sum([presence('local', 'reconnecting', true), presence('h2', 'failed')]).downHostIds).toEqual(['h2']);
  });

  it('none connected: removed with the badge when a connection failed, else neutral with none', () => {
    expect(sum([presence('h1', 'failed', true)])).toMatchObject({ tone: 'removed', downHostIds: ['h1'] });
    expect(sum([presence('h1', 'disconnected', true), presence('h2', 'disconnected')])).toMatchObject({ tone: 'neutral', downHostIds: [] });
    expect(sum([presence('h1', 'disconnected', true), presence('h2', 'failed')])).toMatchObject({ tone: 'removed', downHostIds: ['h2'] });
  });
});
