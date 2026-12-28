// @vitest-environment node
/**
 * The session manager and Anthropic's Claude Agent SDK in the app's profile: every Claude launch ensures it first
 * (an explicit start may ask, a restore never does) and nothing is started on the host when it is refused; a view of
 * a running Claude session waits, saying so, until it is installed, and attaches by itself then. A stub helper (no
 * real broker, no harness).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claudeSdkRequiredText, isClaudeSdkRequired } from '@shared/agent/claudeSdk';
import type { BrokerClient, BrokerListing } from './host/broker';
import { BrokerAgentManager, CLAUDE_SDK_WAIT_DETAIL } from './brokerManager';
import { CodexAdapter } from './host/codex/adapter';

const managers: BrokerAgentManager[] = [];
afterEach(() => {
  for (const m of managers.splice(0)) m.detachAll();
});

const listing = (o: Partial<BrokerListing>): BrokerListing => ({
  id: 'broker-claude-1',
  sessionId: '5f0c1e2a-0000-4000-8000-000000000001',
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

function rig(o: { brokers?: BrokerListing[]; ready?: () => boolean; ensure?: (how: 'start' | 'background') => Promise<unknown> }) {
  const starts: Array<Record<string, unknown>> = [];
  const attaches: string[] = [];
  const stub = {
    list: async () => o.brokers ?? [],
    start: async (_id: string, spec: Record<string, unknown>) => {
      starts.push(spec);
      throw new Error('stub helper: not started');
    },
    attach: async (id: string) => {
      attaches.push(id);
      throw new Error('stub helper: no attach');
    },
    stop: async () => undefined,
  } as unknown as BrokerClient;
  const ensure = vi.fn(o.ensure ?? (async () => undefined));
  /** A view is opened (its adapter made) only past the SDK gate. */
  const adapter = vi.fn((_harness: string) => new CodexAdapter());
  const m = new BrokerAgentManager({
    profileHash: () => 'h',
    client: () => stub,
    startClient: async () => stub,
    isDirectory: async () => true,
    adapter,
    claudeSdk: { ready: o.ready ?? (() => true), ensure },
    retryMs: 10,
    slowRetryMs: 20,
  });
  managers.push(m);
  return { m, starts, attaches, ensure, adapter };
}

const missing = async (): Promise<never> => {
  throw new Error(claudeSdkRequiredText({ status: 'declined' }));
};

describe('a Claude launch ensures the SDK first', () => {
  it('an explicit start may ask (`start`); refused, nothing is started on the host', async () => {
    const { m, starts, ensure } = rig({ ensure: missing });
    const err = await m.start({ projectId: 'p1', harness: 'claude', root: '/w/app', title: 'T' }).catch((e: unknown) => e);
    expect(isClaudeSdkRequired(err)).toBe(true);
    expect(ensure).toHaveBeenCalledWith('start');
    expect(starts).toEqual([]);
  });

  it('once ensured the start goes on to the helper', async () => {
    const { m, starts, ensure } = rig({});
    await expect(m.start({ projectId: 'p1', harness: 'claude', root: '/w/app', title: 'T' })).rejects.toThrow('not started');
    expect(ensure).toHaveBeenCalledWith('start');
    expect(starts).toHaveLength(1);
  });

  it('another harness never touches it', async () => {
    const { m, starts, ensure } = rig({ ensure: missing });
    const err = await m.start({ projectId: 'p1', harness: 'codex', root: '/w/app', title: 'T' }).catch((e: unknown) => e);
    expect(isClaudeSdkRequired(err)).toBe(false);
    expect(ensure).not.toHaveBeenCalled();
    void starts;
  });

  it('a restore (`revive`) never asks: `background`, and refused it starts nothing', async () => {
    const { m, starts, ensure } = rig({ ensure: missing });
    const err = await m
      .revive({ projectId: 'p1', agentId: 'broker-claude-9' }, { harness: 'claude', root: '/w/app', sessionId: '5f0c1e2a-0000-4000-8000-000000000001', title: 'T' })
      .catch((e: unknown) => e);
    expect(isClaudeSdkRequired(err)).toBe(true);
    expect(ensure.mock.calls).toEqual([['background']]);
    expect(starts).toEqual([]);
  });
});

describe('a view of a running Claude session', () => {
  it('waits, saying the SDK is not installed, and attaches by itself once it is', async () => {
    let ready = false;
    const { m, attaches, ensure, adapter } = rig({ brokers: [listing({})], ready: () => ready });
    const ref = { projectId: 'p1', agentId: 'broker-claude-1' };
    m.attach(ref);
    await vi.waitFor(() => expect(m.snapshot(ref)?.linkDetail).toBe(CLAUDE_SDK_WAIT_DETAIL));
    expect(m.snapshot(ref)).toMatchObject({ link: 'connecting', harness: 'claude', cwd: '/w/app' });
    await new Promise((r) => setTimeout(r, 80));
    expect(adapter).not.toHaveBeenCalled();
    expect(attaches).toEqual([]);
    // Nothing downloads from a view.
    expect(ensure).not.toHaveBeenCalled();
    ready = true;
    await vi.waitFor(() => expect(adapter).toHaveBeenCalledWith('claude'));
    await vi.waitFor(() => expect(m.snapshot(ref)?.linkDetail).not.toBe(CLAUDE_SDK_WAIT_DETAIL));
  });

  it('a Codex view is not held back', async () => {
    const { m, adapter } = rig({ brokers: [listing({ id: 'broker-codex-1', harness: 'codex' })], ready: () => false });
    m.attach({ projectId: 'p1', agentId: 'broker-codex-1' });
    await vi.waitFor(() => expect(adapter).toHaveBeenCalledWith('codex'));
  });
});
