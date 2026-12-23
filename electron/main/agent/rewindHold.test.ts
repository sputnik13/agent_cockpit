// @vitest-environment node
/** Who else holds a harness session, as a rewind asks it (`BrokerAgentManager.otherHolders`), over a stub helper listing. */
import { describe, expect, it, vi } from 'vitest';
import type { BrokerClient, BrokerListing } from './host/broker';
import { CodexAdapter } from './host/codex/adapter';
import { BrokerAgentManager } from './brokerManager';
import { REWIND_UNANSWERED } from './rewind';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

const S = '5f0c1e2a-0000-4000-8000-0000000000a1';
const broker = (o: Partial<BrokerListing>): BrokerListing => ({
  id: 'agent-own-0001',
  sessionId: S,
  projectId: 'p1',
  root: '/w/app',
  title: 'T',
  trustKeys: null,
  trustLevel: '',
  harness: 'claude',
  startedAt: '2026-12-17T00:00:00Z',
  pid: 1,
  live: true,
  reachable: true,
  attached: false,
  exited: false,
  exitCode: 0,
  nextSeq: 0,
  ...o,
});

function manager(list: () => Promise<BrokerListing[]>): BrokerAgentManager {
  const stub = { list } as unknown as BrokerClient;
  return new BrokerAgentManager({
    profileHash: () => '0123456789abcdef',
    client: () => stub,
    startClient: async () => stub,
    isDirectory: async () => true,
    adapter: () => new CodexAdapter(),
  });
}

describe('otherHolders', () => {
  const ref = { projectId: 'p1', agentId: 'agent-own-0001' };

  it("counts a live broker of the session under another agent id, of any project; never the pane's own, an ended one or another session", async () => {
    const m = manager(async () => [
      broker({}),
      broker({ id: 'agent-other-0002', projectId: 'p2' }),
      broker({ id: 'agent-gone-0003', exited: true }),
      broker({ id: 'agent-dead-0004', live: false }),
      broker({ id: 'agent-else-0005', sessionId: 'another' }),
      broker({ id: 'agent-codex-0006', harness: 'codex' }),
    ]);
    expect(await m.otherHolders(ref, 'claude', S)).toBe(1);
    expect(await m.otherHolders({ projectId: 'p1', agentId: 'agent-other-0002' }, 'claude', S)).toBe(1);
  });

  it('rejects when the helper cannot list (the rewind is then refused)', async () => {
    const m = manager(async () => {
      throw new Error('helper gone');
    });
    await expect(m.otherHolders(ref, 'claude', S)).rejects.toThrow('helper gone');
  });
});

describe('rewind apply reply', () => {
  const ref = { projectId: 'p1', agentId: 'agent-own-0001' };
  const expectFiles = { kind: 'files' as const, files: ['/w/app/a.ts'] };

  it('gives the apply its own longer timeout, and a sent apply with no answer reads as unknown, not refused', async () => {
    const m = manager(async () => []);
    const issue = vi.fn(async (..._a: unknown[]) => ({ ok: false, error: 'the agent session did not answer' }));
    (m as unknown as { issue: typeof issue }).issue = issue;
    expect(await m.rewind(ref, 'P', 'apply', expectFiles)).toEqual({ ok: false, error: REWIND_UNANSWERED });
    expect(issue.mock.calls[0]![2]).toBe(120_000);
    issue.mockResolvedValueOnce({ ok: false, error: 'the connection to the agent session closed' });
    expect(await m.rewind(ref, 'P', 'apply', expectFiles)).toEqual({ ok: false, error: REWIND_UNANSWERED });
    // A refusal the host answered stays a refusal; a dry run keeps the usual timeout and its own error.
    issue.mockResolvedValueOnce({ ok: false, error: 'A rewind is already running' });
    expect(await m.rewind(ref, 'P', 'apply', expectFiles)).toEqual({ ok: false, error: 'A rewind is already running' });
    issue.mockClear();
    expect(await m.rewind(ref, 'P', 'preview')).toEqual({ ok: false, error: 'the agent session did not answer' });
    expect(issue.mock.calls[0]![2]).toBeUndefined();
  });

  it('an apply that names no confirmed outcome is refused before anything is sent (never sent as a dry run)', async () => {
    const m = manager(async () => []);
    const issue = vi.fn(async (..._a: unknown[]) => ({ ok: true }));
    (m as unknown as { issue: typeof issue }).issue = issue;
    await expect(m.rewind(ref, 'P', 'apply')).rejects.toThrow(/names what the user confirmed/);
    expect(issue).not.toHaveBeenCalled();
  });
});
