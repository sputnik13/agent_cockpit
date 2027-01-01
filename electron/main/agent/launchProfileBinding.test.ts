import { expect, it, vi } from 'vitest';
import { LAUNCH_PROFILE_CHANGED } from '@shared/agent/launchProfiles';
import { bindLaunchProfile, recheckNamedWindow, verifySavedLaunchProfile } from './launchProfileBinding';
import type { NamedAgentWindow } from '../store/namedAgentWindows';

const entry = { key: 'CONTENT', label: 'Content', generation: 'v1', location: '~/content' };
const home = { home: '/actual-remote-home/content', identity: 'a:1' };

it('uses the helper for the chosen host and refuses a default reselected during lookup', async () => {
  const select = vi.fn().mockReturnValueOnce(entry).mockReturnValueOnce({ ...entry, key: 'FINANCE' });
  const resolveLaunchProfile = vi.fn().mockResolvedValue(home);
  await expect(bindLaunchProfile({ select, helper: { resolveLaunchProfile } })).rejects.toThrow(LAUNCH_PROFILE_CHANGED);
  expect(resolveLaunchProfile).toHaveBeenCalledWith('CONTENT', '~/content');
});

it('checks the saved profile regardless of the default and refuses a new directory identity', async () => {
  const select = vi.fn().mockReturnValue(entry);
  const resolveLaunchProfile = vi.fn().mockResolvedValue({ ...home, identity: 'a:2' });
  const expected = { ...home, key: entry.key, generation: entry.generation };
  await expect(verifySavedLaunchProfile({ select, helper: { resolveLaunchProfile } }, expected)).rejects.toThrow(/original home/u);
  expect(select.mock.calls.every(([key]) => key === 'CONTENT')).toBe(true);
  select.mockReturnValue({ ...entry, generation: 'v2' });
  resolveLaunchProfile.mockClear();
  await expect(verifySavedLaunchProfile({ select, helper: { resolveLaunchProfile } }, expected)).rejects.toThrow(/replaced/u);
  expect(resolveLaunchProfile).not.toHaveBeenCalled();
});

it('rejects results from a presence that disconnected while the helper was resolving a home', async () => {
  const assertCurrent = vi.fn(() => { throw new Error('Presence disconnected'); });
  await expect(bindLaunchProfile({
    select: () => entry, helper: { resolveLaunchProfile: async () => home }, assertCurrent,
  })).rejects.toThrow(/disconnected/u);
});

it('re-reads the window after verifying its home, rejecting a close and retaining newly saved facts', async () => {
  const record: NamedAgentWindow = {
    agentId: 'named-window', projectId: 'project', hostId: 'remote',
    binding: { ...home, key: entry.key, generation: entry.generation },
    facts: { harness: 'codex', cwd: '/project', sessionId: 'old-session' },
  };
  const newer = { ...record, facts: { ...record.facts, sessionId: 'new-session' } };
  const gate = Promise.withResolvers<typeof home>();
  let current = record;
  const host = { select: () => entry, helper: { resolveLaunchProfile: () => gate.promise } };
  const reopening = recheckNamedWindow(host, () => current, 'project', 'remote');
  const closing = recheckNamedWindow(host, () => ({ ...current, facts: { ...current.facts, closed: true } }), 'project', 'remote');
  const closeDuringLookup = recheckNamedWindow(host, vi.fn().mockReturnValueOnce(record).mockReturnValue(null), 'project', 'remote');
  current = newer;
  gate.resolve(home);
  await expect(reopening).resolves.toMatchObject({ record: newer });
  await expect(closing).rejects.toThrow(/unavailable/u);
  await expect(closeDuringLookup).rejects.toThrow(/unavailable/u);
});

it('rechecks the presence after a disconnect queued by the helper result', async () => {
  const record: NamedAgentWindow = {
    agentId: 'named-window', projectId: 'project', hostId: 'remote',
    binding: { ...home, key: entry.key, generation: entry.generation },
    facts: { harness: 'codex', cwd: '/project', sessionId: 'old-session' },
  };
  let connected = true;
  const host = {
    select: () => entry,
    helper: { resolveLaunchProfile: async () => home },
    assertCurrent() {
      if (!connected) throw new Error('Presence disconnected');
      queueMicrotask(() => { connected = false; });
    },
  };
  await expect(recheckNamedWindow(host, () => record, 'project', 'remote')).rejects.toThrow(/disconnected/u);
});
