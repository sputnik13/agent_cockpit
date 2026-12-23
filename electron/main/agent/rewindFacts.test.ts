// @vitest-environment node
/**
 * The rewind's holder check over the REAL tab memory (`agentWindowFacts.heldSessions`, as ipc.ts wires it): the
 * pane's own tab may be listed more than once (the store and its mirror), so the check tells tabs apart by agent id.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyAgentView, type AgentSnapshot } from '@shared/agent/fold';
import type { AgentReply, HarnessCapabilities } from '@shared/agent/types';
import { agentWindowFacts, type AgentHome } from './agentWindowFacts';
import { runRewind, type RewindDeps } from './rewind';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

const PROFILE = '0123456789abcdef';
const HOMES: Record<string, AgentHome> = {
  p1: { hostId: 'local', conn: null },
  p2: { hostId: 'local', conn: null },
};
const S = '5f0c1e2a-0000-4000-8000-0000000000a1';
const ROOT = '/work/repo';
const ref = { projectId: 'p1', agentId: 'agent-own-0001' };

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'rewind-facts-')));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const facts = () =>
  agentWindowFacts({
    path: () => join(dir, 'agent-windows.json'),
    legacyPath: () => join(dir, 'agent-pane-resume.json'),
    profileHash: () => PROFILE,
    homeOf: (projectId) => HOMES[projectId] ?? null,
    warn: () => undefined,
  });

function snapshot(harness: 'claude' | 'codex'): AgentSnapshot {
  return {
    ...emptyAgentView('e'),
    state: 'idle',
    agentId: ref.agentId,
    cwd: ROOT,
    harness,
    link: 'attached',
    linkDetail: null,
    session: {
      type: 'session',
      sessionId: S,
      harness,
      capabilities: { rewind: harness === 'claude' ? 'files' : 'history' } as HarnessCapabilities,
      setup: { permissionMode: 'default', settingSources: [], mcp: [], notLoaded: [], unsupported: [] },
    },
    entries: [{ key: 'u:1', type: 'user', text: 'first', point: 'P1' }],
  };
}

function deps(harness: 'claude' | 'codex', store: ReturnType<typeof facts>): RewindDeps {
  const preview = harness === 'claude' ? { kind: 'files' as const, files: [`${ROOT}/a.ts`] } : { kind: 'history' as const, turns: 1 };
  return {
    snapshot: () => snapshot(harness),
    command: vi.fn(async (): Promise<AgentReply> => ({ ok: true, rewind: preview })),
    authorize: async (_h, root) => root,
    otherHolders: async () => 0,
    remembered: () => store.heldSessions(),
    starting: () => false,
    terminals: async () => [],
    caveats: async () => [],
    remote: true,
    confirm: async () => true,
  };
}

describe('rewind holders over the real tab memory', () => {
  for (const harness of ['claude', 'codex'] as const) {
    it(`${harness}: the pane's own tab, however often it is listed, does not refuse; another tab of the session does`, async () => {
      const store = facts();
      store.openTab('p1', ref.agentId, { harness, cwd: ROOT, sessionId: S, title: 'Own' });
      // The premise: one tab of a home host is listed more than once.
      expect(store.heldSessions().filter((s) => s.sessionId === S).length).toBeGreaterThan(1);
      expect((await runRewind(ref, 'P1', deps(harness, store))).status).toBe('done');

      store.openTab('p2', 'agent-other-0002', { harness, cwd: ROOT, sessionId: S, title: 'Other' });
      const d = deps(harness, store);
      await expect(runRewind(ref, 'P1', d)).rejects.toThrow(/Another tab holds this session/);
      expect(d.command).not.toHaveBeenCalled();
    });
  }
});
