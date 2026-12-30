/**
 * HT10 at the creation sites: a harness window replaces the shell in the env trampoline with the validated
 * harness argv at session.create, pane.split and window.new, and an invalid id or directory sends nothing.
 */
import { describe, expect, it, vi } from 'vitest';
import { RemoteMuxTerminalManager } from './muxTerminal';

const UUID = '01a26c9d-ae60-71a3-9155-e81e6ededac8';

type Topology = { resume_spec?: Uint8Array; exited?: boolean } | null;

function setup(opts: { topologyPane?: Topology; listed?: Array<{ key: string; exited: boolean }>; respawn?: 'ok' | 'unknown' | 'transient' | 'not-recovered' } = {}) {
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  const request = vi.fn(async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
    sent.push({ method, params: params ?? {} });
    if (method === 'session.create') return { session_id: 'session-root', pane_id: 'pane-root' };
    if (method === 'pane.split') return { session_id: 'session-split', pane_id: 'pane-split' };
    if (method === 'window.new') return { session_id: 'session-window', pane_id: 'pane-window' };
    if (method === 'session.list') {
      return {
        sessions: (opts.listed ?? []).map((l) => ({ session_id: 'session-root', pane_id: 'pane-root', broadcast: false, pinned: false, ...l })),
      };
    }
    if (method === 'session.attach') return { seed: new Uint8Array(), resume_sequence: 1 };
    if (method === 'pane.output') return { outputs: [] };
    if (method === 'session.topology') {
      const pane = opts.topologyPane;
      return {
        revision: 1,
        sessions: pane
          ? [{ session_id: 'session-root', windows: [{ window_id: 'w1', panes: [{ session_id: 'session-root', pane_id: 'pane-root', key: 'h1', exited: false, cols: 80, rows: 24, ...pane }] }] }]
          : [],
      };
    }
    if (method === 'pane.respawn') {
      if (opts.respawn === 'unknown') throw new Error('unknown mux operation: pane.respawn');
      if (opts.respawn === 'transient') throw new Error('mux channel closed');
      if (opts.respawn === 'not-recovered') throw new Error('mux pane is not a recovered pane');
      if (!(params as Record<string, unknown>)?.['command']) throw new Error('mux command is required');
      return {};
    }
    return {};
  });
  const connection = {
    open: vi.fn(async () => {}),
    current: () => ({ request }),
    close: vi.fn(),
    onAttached: new Set<(epoch: number) => void>(),
  } as unknown as ConstructorParameters<typeof RemoteMuxTerminalManager>[0];
  const manager = new RemoteMuxTerminalManager(connection, '/workspace', 'project-a', () => true);
  const calls = (method: string) => sent.filter((s) => s.method === method).map((s) => s.params);
  return { manager, calls, sent };
}

describe('harness windows on the mux', () => {
  it('session.create runs the harness in its own directory instead of the shell', async () => {
    const { manager, calls } = setup();
    await manager.open({ key: 'h1', cols: 80, rows: 24, harness: { harness: 'claude', cwd: '/proj', resume: UUID } });
    const [create] = calls('session.create');
    expect(create).toMatchObject({ command: '/usr/bin/env', cwd: '/proj', key: 'h1' });
    expect(create!.args).toEqual(['BYOBU_DISABLE=1', 'claude', '--resume', UUID]);
    await manager.close('h1', { kill: true });
  });

  it('pane.split and window.new take the harness too, and a plain call still runs the shell', async () => {
    const { manager, calls } = setup();
    await manager.open({ key: 'root', cols: 80, rows: 24 });
    await manager.split('root', 's', 'vertical', { harness: 'codex', cwd: '/proj', resume: UUID });
    await manager.newWindow('root', 'w', undefined, { harness: 'claude', cwd: '/proj', newSessionId: UUID });
    await manager.newWindow('root', 'plain');
    expect(calls('pane.split')[0]).toMatchObject({ cwd: '/proj' });
    expect(calls('pane.split')[0]!.args).toEqual(['BYOBU_DISABLE=1', 'codex', 'resume', UUID]);
    const windows = calls('window.new');
    expect(windows[0]!.args).toEqual(['BYOBU_DISABLE=1', 'claude', '--session-id', UUID]);
    expect(windows[1]).toMatchObject({ cwd: '/workspace' });
    expect(windows[1]!.args).toEqual(['BYOBU_DISABLE=1', '/bin/sh', '-c', 'exec "${SHELL:-/bin/sh}"']);
  });

  it('sends no daemon request for an invalid session id or directory', async () => {
    const { manager, calls } = setup();
    await manager.open({ key: 'root', cols: 80, rows: 24 });
    await expect(
      manager.newWindow('root', 'bad1', undefined, { harness: 'claude', cwd: '/proj', resume: '$(touch /tmp/x)' }),
    ).rejects.toThrow('invalid session id');
    await expect(
      manager.split('root', 'bad2', 'vertical', { harness: 'codex', cwd: 'relative', resume: UUID }),
    ).rejects.toThrow('absolute directory');
    await expect(
      manager.open({ key: 'bad3', cols: 80, rows: 24, harness: { harness: 'claude', cwd: '/p', resume: '--x' } }),
    ).rejects.toThrow('invalid session id');
    expect(calls('window.new')).toEqual([]);
    expect(calls('pane.split')).toEqual([]);
    expect(calls('session.create')).toHaveLength(1);
  });
});

describe('harness window resume spec and Resume', () => {
  const stored = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));
  const spec = { v: 1, harness: 'claude', sessionId: UUID, cwd: '/proj' };

  it('stores the resume spec at all three creation sites, and none for a plain window or a new Codex one', async () => {
    const { manager, calls } = setup();
    await manager.open({ key: 'root', cols: 80, rows: 24, harness: { harness: 'claude', cwd: '/proj', resume: UUID } });
    await manager.split('root', 's', 'vertical', { harness: 'codex', cwd: '/proj', resume: 'thread-1' });
    await manager.newWindow('root', 'w', undefined, { harness: 'claude', cwd: '/proj', newSessionId: UUID });
    await manager.newWindow('root', 'cx', undefined, { harness: 'codex', cwd: '/proj' });
    await manager.newWindow('root', 'plain');
    const decoded = (b: unknown) => JSON.parse(new TextDecoder().decode(b as Uint8Array));
    expect(decoded(calls('session.create')[0]!.resume_spec)).toEqual(spec);
    expect(decoded(calls('pane.split')[0]!.resume_spec)).toMatchObject({ harness: 'codex', sessionId: 'thread-1' });
    const windows = calls('window.new');
    expect(decoded(windows[0]!.resume_spec)).toEqual(spec);
    expect(windows[1]).not.toHaveProperty('resume_spec');
    expect(windows[2]).not.toHaveProperty('resume_spec');
  });

  it('Resume rebuilds the command from the stored spec in main and respawns that pane', async () => {
    const { manager, calls } = setup({ topologyPane: { resume_spec: stored(spec), exited: true } });
    await manager.open({ key: 'h1', cols: 80, rows: 24, harness: { harness: 'claude', cwd: '/proj', resume: UUID } });
    // The pane is recovered (read-only): main learned that from the daemon's own exited flag.
    await manager.resumeHarness('h1');
    const [respawn] = calls('pane.respawn').filter((c) => c['command']);
    expect(respawn).toMatchObject({ pane_id: 'pane-root', command: '/usr/bin/env', cwd: '/proj' });
    expect(respawn!.args).toEqual(['BYOBU_DISABLE=1', 'claude', '--resume', UUID]);
  });

  it('Resume sends the size the terminal kept while recovered, after the respawn', async () => {
    // A recovered pane (listed exited after a daemon restart): the terminal reattaches to a read-only screen.
    const { manager, sent } = setup({ topologyPane: { resume_spec: stored(spec), exited: true }, listed: [{ key: 'h1', exited: true }] });
    await manager.open({ key: 'h1', cols: 80, rows: 24, harness: { harness: 'claude', cwd: '/proj', resume: UUID } });
    // A layout change while the pane is a read-only screen: kept, not sent (the daemon has no pty to resize).
    await manager.resize('h1', 132, 41);
    expect(sent.filter((s) => s.method === 'pane.resize')).toEqual([]);
    await manager.resumeHarness('h1');
    const respawnAt = sent.findIndex((s) => s.method === 'pane.respawn' && s.params['command']);
    const resizes = sent.map((s, i) => [s, i] as const).filter(([s]) => s.method === 'pane.resize');
    expect(resizes.map(([s]) => s.params)).toEqual([expect.objectContaining({ pane_id: 'pane-root', cols: 132, rows: 41 })]);
    expect(resizes[0]![1]).toBeGreaterThan(respawnAt);
    await manager.close('h1', { kill: true });
  });

  it('refuses to resume a pane that is still running, a plain terminal, or a tampered spec', async () => {
    const live = setup({ topologyPane: { resume_spec: stored(spec), exited: false } });
    await live.manager.open({ key: 'h1', cols: 80, rows: 24, harness: { harness: 'claude', cwd: '/proj', resume: UUID } });
    await expect(live.manager.resumeHarness('h1')).rejects.toThrow('still running');
    const plain = setup({ topologyPane: {} });
    await plain.manager.open({ key: 'h1', cols: 80, rows: 24 });
    await expect(plain.manager.resumeHarness('h1')).rejects.toThrow('no recorded harness session');
    const bad = setup({ topologyPane: { resume_spec: stored({ ...spec, sessionId: '$(id)' }), exited: true } });
    await bad.manager.open({ key: 'h1', cols: 80, rows: 24 });
    await expect(bad.manager.resumeHarness('h1')).rejects.toThrow('no recorded harness session');
    for (const t of [live, plain, bad]) expect(t.calls('pane.respawn').filter((c) => c['command'])).toEqual([]);
  });

  it('answers for a pane this process has not attached (after an app restart), and null for a plain pane or an unlisted key', async () => {
    const harness = setup({ topologyPane: { resume_spec: stored(spec), exited: true }, listed: [{ key: 'h1', exited: true }] });
    // Never opened here: the daemon's own inventory finds the pane by key.
    await expect(harness.manager.harnessInfo('h1')).resolves.toMatchObject({ harness: 'claude', resume: UUID, cwd: '/proj', recovered: true });
    await expect(harness.manager.harnessInfo('other')).resolves.toBeNull();
    const plain = setup({ topologyPane: {}, listed: [{ key: 'h1', exited: false }] });
    await expect(plain.manager.harnessInfo('h1')).resolves.toBeNull();
  });

  it('degrades on a daemon without pane.respawn: a typed refusal, never a respawn', async () => {
    const { manager, calls } = setup({ topologyPane: { resume_spec: stored(spec), exited: true }, respawn: 'unknown' });
    await manager.open({ key: 'h1', cols: 80, rows: 24, harness: { harness: 'claude', cwd: '/proj', resume: UUID } });
    expect(await manager.canRespawn()).toBe(false);
    await expect(manager.resumeHarness('h1')).rejects.toThrow('cannot resume a pane');
    expect(calls('pane.respawn').filter((c) => c['command'])).toEqual([]);
  });

  it('canRespawn is a three-way answer: only the daemon\'s own "command is required" counts as support; a transient error is unknown, never a verdict', async () => {
    expect(await setup({ respawn: 'ok' }).manager.canRespawn()).toBe(true);
    expect(await setup({ respawn: 'unknown' }).manager.canRespawn()).toBe(false);
    expect(await setup({ respawn: 'transient' }).manager.canRespawn()).toBeNull();
    // Any other typed error (here a daemon that answers about recovery) is not the probe answer either.
    expect(await setup({ respawn: 'not-recovered' }).manager.canRespawn()).toBeNull();
    // An unknown answer never starts a resume.
    const { manager, calls } = setup({ topologyPane: { resume_spec: stored(spec), exited: true }, respawn: 'transient' });
    await manager.open({ key: 'h1', cols: 80, rows: 24, harness: { harness: 'claude', cwd: '/proj', resume: UUID } });
    await expect(manager.resumeHarness('h1')).rejects.toThrow('could not tell');
    expect(calls('pane.respawn').filter((c) => c['command'])).toEqual([]);
  });

  it('Resume starts in the approved directory and refuses when the stored spec is no longer the one approved', async () => {
    const mk = () => setup({ topologyPane: { resume_spec: stored(spec), exited: true } });
    const ok = mk();
    await ok.manager.open({ key: 'h1', cols: 80, rows: 24, harness: { harness: 'claude', cwd: '/proj', resume: UUID } });
    // The stored directory is /proj; the approved real path is /real/proj: the process starts there.
    await ok.manager.resumeHarness('h1', { harness: 'claude', sessionId: UUID, cwd: '/real/proj' });
    expect(ok.calls('pane.respawn').filter((c) => c['command'])[0]).toMatchObject({ cwd: '/real/proj' });
    for (const expected of [
      { harness: 'codex' as const, sessionId: UUID, cwd: '/real/proj' },
      { harness: 'claude' as const, sessionId: '01a26c9d-ae60-71a3-9155-e81e6ededac9', cwd: '/real/proj' },
    ]) {
      const other = mk();
      await other.manager.open({ key: 'h1', cols: 80, rows: 24, harness: { harness: 'claude', cwd: '/proj', resume: UUID } });
      await expect(other.manager.resumeHarness('h1', expected)).rejects.toThrow('changed while');
      expect(other.calls('pane.respawn').filter((c) => c['command'])).toEqual([]);
    }
  });

  it('probes capability with an empty command, which starts nothing', async () => {
    const { manager, calls } = setup();
    expect(await manager.canRespawn()).toBe(true);
    expect(calls('pane.respawn')).toEqual([{ pane_id: '', command: '' }]);
  });
});

describe("a harness pane on a remote host gets that host's PATH", () => {
  const remote = { harness: 'pi', cwd: '/proj', resume: UUID, toolAccess: 'tools-configured', exe: '/opt/pi', path: '/opt/node/bin:/usr/bin' } as const;

  it('passes it as one operand before the program at every creation site, and never stores it with the pane', async () => {
    const { manager, calls } = setup();
    await manager.open({ key: 'h1', cols: 80, rows: 24, harness: remote });
    await manager.split('h1', 's', 'vertical', remote);
    await manager.newWindow('h1', 'w', undefined, remote);
    for (const method of ['session.create', 'pane.split', 'window.new']) {
      const [request] = calls(method);
      expect(request!.args, method).toEqual(['BYOBU_DISABLE=1', 'PATH=/opt/node/bin:/usr/bin', '/opt/pi', '--session-id', UUID]);
      expect(new TextDecoder().decode(request!.resume_spec as Uint8Array), method).not.toContain('node');
    }
  });

  it('passes none without an executable of its own, nor one that is not clean', async () => {
    const { manager, calls } = setup();
    await manager.open({ key: 'root', cols: 80, rows: 24 });
    await manager.newWindow('root', 'a', undefined, { harness: 'claude', cwd: '/proj', resume: UUID, path: '/evil' });
    await manager.newWindow('root', 'b', undefined, { harness: 'claude', cwd: '/proj', resume: UUID, exe: '/opt/c', path: 'rel' });
    const [bare, unclean] = calls('window.new');
    expect(bare!.args).toEqual(['BYOBU_DISABLE=1', 'claude', '--resume', UUID]);
    expect(unclean!.args).toEqual(['BYOBU_DISABLE=1', '/opt/c', '--resume', UUID]);
  });

  it('takes the PATH read at Resume, not anything stored', async () => {
    const spec = new TextEncoder().encode(JSON.stringify({ v: 1, harness: 'claude', sessionId: UUID, cwd: '/proj', path: '/stored' }));
    const { manager, calls } = setup({ respawn: 'ok', topologyPane: { resume_spec: spec, exited: true }, listed: [{ key: 'h1', exited: true }] });
    await manager.open({ key: 'h1', cols: 80, rows: 24 });
    await manager.resumeHarness('h1', { harness: 'claude', sessionId: UUID, cwd: '/proj', exe: '/opt/c', path: '/now' });
    expect(calls('pane.respawn').at(-1)!.args).toEqual(['BYOBU_DISABLE=1', 'PATH=/now', '/opt/c', '--resume', UUID]);
  });
});
