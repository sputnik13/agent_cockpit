import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  termPeek: vi.fn(),
  muxList: vi.fn(),
  /** `muxSessions.list`: the rows of every presence (a row of a presence on another host carries its scope id). */
  muxAll: vi.fn(),
}));

vi.mock('../terminal/terminalRegistry', () => ({ peek: h.termPeek }));
vi.mock('../providerClient', () => ({ agentCockpit: { muxSessions: { inventory: h.muxList, list: h.muxAll } } }));

/** The inventory main answers: `rows`, and the open projects whose inventory it could not read. */
const inventory = (rows: unknown[], unreadProjectIds: string[] = []) => ({ sessions: rows, unreadProjectIds });

import { useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { typeAtPrompt } from './terminalInput';
import { isVendorTab } from './vendorPane';
import type { TabKey } from './workspaceTabsStore';
import { muxPane, muxSession, muxSnapshot, muxWindow } from '../testing/muxFixtures';

const key = (backend: 'mux', id: string): TabKey & { kind: 'terminal' } => ({
  kind: 'terminal',
  backend,
  epoch: 'e',
  id,
});

const renderer = () => ({ ready: vi.fn().mockResolvedValue(undefined), paste: vi.fn(), focus: vi.fn() });

beforeEach(() => {
  vi.useRealTimers();
  h.termPeek.mockReset();
  h.muxList.mockReset().mockResolvedValue(inventory([]));
  h.muxAll.mockReset().mockResolvedValue([]);
  useMuxTopologyStore.setState({ byProject: {} });
});

describe('typeAtPrompt, cockpit-mux', () => {
  const topology = (broadcastKey?: string) => {
    useMuxTopologyStore.setState({
      byProject: {
        p1: {
          loaded: true,
          snapshot: muxSnapshot({
            sessions: [
              muxSession({
                windows: [
                  muxWindow({
                    windowId: 'w1',
                    activePaneId: 'pane-b',
                    panes: [muxPane({ paneId: 'pane-a', key: 'ka' }), muxPane({ paneId: 'pane-b', key: 'kb' })],
                  }),
                ],
              }),
            ],
          }),
        },
      },
    } as never);
    h.muxList.mockResolvedValue(
      inventory(['ka', 'kb'].map((k) => ({ projectId: 'p1', key: k, broadcast: k === broadcastKey, broadcastScope: 'window' }))),
    );
  };

  it('types into the window\'s ACTIVE pane (by the topology), not the first', async () => {
    topology();
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', key('mux', 'w1'), 'ls', vi.fn())).toEqual({ ok: true });
    expect(h.termPeek).toHaveBeenCalledWith('p1', 'terminal', 'kb');
    expect(r.paste).toHaveBeenCalledWith('ls');
  });

  it('refuses a pane with input broadcast on: the text would be typed into several panes', async () => {
    topology('kb');
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', key('mux', 'w1'), 'ls', vi.fn())).toMatchObject({ ok: false, reason: 'refused' });
    expect(r.paste).not.toHaveBeenCalled();
  });

  it('fails closed when the daemon inventory cannot be read (broadcast cannot be ruled out)', async () => {
    topology();
    h.muxList.mockRejectedValue(new Error('daemon down'));
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', key('mux', 'w1'), 'ls', vi.fn())).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(r.paste).not.toHaveBeenCalled();
  });

  it('fails closed when main could not read this project\'s inventory (its rows absent, the project named unread)', async () => {
    topology();
    // What main answers when this project's listMuxSessions() threw: no rows for it, another project's rows intact.
    h.muxList.mockResolvedValue(inventory([{ projectId: 'p2', key: 'kb', broadcast: false, broadcastScope: 'window' }], ['p1']));
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', key('mux', 'w1'), 'ls', vi.fn())).toMatchObject({
      ok: false,
      reason: 'unavailable',
      message: 'The terminal session list could not be read, so the tab was not typed into.',
    });
    expect(r.paste).not.toHaveBeenCalled();
  });

  it('fails closed when this project\'s inventory is empty: no row is not "broadcast off"', async () => {
    topology();
    h.muxList.mockResolvedValue(inventory([]));
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', key('mux', 'w1'), 'ls', vi.fn())).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(r.paste).not.toHaveBeenCalled();
  });

  it('fails closed when the active pane is absent from the inventory (a fresh split not listed yet)', async () => {
    topology();
    // The window's other pane is listed, broadcast off; the active pane `kb` is not.
    h.muxList.mockResolvedValue(inventory([{ projectId: 'p1', key: 'ka', broadcast: false, broadcastScope: 'window' }]));
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', key('mux', 'w1'), 'ls', vi.fn())).toMatchObject({
      ok: false,
      reason: 'unavailable',
      message: 'Whether input broadcast is on for that pane is not known yet, so the tab was not typed into. Try again in a moment.',
    });
    expect(r.paste).not.toHaveBeenCalled();
  });

  it('another project\'s unreadable inventory does not refuse a pane positively known to have broadcast off', async () => {
    topology();
    h.muxList.mockResolvedValue(
      inventory([{ projectId: 'p1', key: 'kb', broadcast: false, broadcastScope: 'window' }], ['p2']),
    );
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', key('mux', 'w1'), 'ls', vi.fn())).toEqual({ ok: true });
    expect(r.paste).toHaveBeenCalledWith('ls');
  });

  /** w1 holds a terminal pane `kt` and an agent pane `agent:a1`; `active` is the daemon's active pane. */
  const mixed = (active: 'pane-t' | 'pane-a') => {
    useMuxTopologyStore.setState({
      byProject: {
        p1: {
          loaded: true,
          snapshot: muxSnapshot({
            sessions: [
              muxSession({
                windows: [
                  muxWindow({
                    windowId: 'w1',
                    activePaneId: active,
                    panes: [
                      muxPane({ paneId: 'pane-t', key: 'kt' }),
                      muxPane({ sessionId: 's2', paneId: 'pane-a', key: 'agent:a1', kind: 'agent', hostRef: 'h/a1' }),
                    ],
                  }),
                ],
              }),
            ],
          }),
        },
      },
    } as never);
    h.muxList.mockResolvedValue(inventory([{ projectId: 'p1', key: 'kt', broadcast: false, broadcastScope: 'window' }]));
  };

  it('MAP9: in a mixed split a hand-off types into the terminal pane when that is the active one', async () => {
    mixed('pane-t');
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', key('mux', 'w1'), 'ls', vi.fn())).toEqual({ ok: true });
    expect(h.termPeek).toHaveBeenCalledWith('p1', 'terminal', 'kt');
    expect(r.paste).toHaveBeenCalledWith('ls');
  });

  it('MAP9: an agent pane is never a typing target: refused, nothing pasted, no other pane chosen for it', async () => {
    mixed('pane-a');
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', key('mux', 'w1'), 'ls', vi.fn())).toMatchObject({ ok: false, reason: 'refused' });
    expect(r.paste).not.toHaveBeenCalled();
    expect(h.termPeek).not.toHaveBeenCalled();
  });

  it('pastes into the pane\'s own terminal renderer, awaiting its readiness first', async () => {
    topology();
    const r = renderer();
    const order: string[] = [];
    r.ready.mockImplementation(async () => void order.push('ready'));
    r.paste.mockImplementation(() => void order.push('paste'));
    h.termPeek.mockReturnValue({ renderer: r });
    const reveal = vi.fn();
    expect(await typeAtPrompt('p1', key('mux', 'w1'), 'git status', reveal)).toEqual({ ok: true });
    expect(order).toEqual(['ready', 'paste']);
    expect(r.paste).toHaveBeenCalledExactlyOnceWith('git status');
    // Showing already: nothing to reveal.
    expect(reveal).not.toHaveBeenCalled();
  });

  it('a pane without a renderer yet: reveals the tab, waits for the renderer, then pastes (never creating one)', async () => {
    topology();
    const r = renderer();
    h.termPeek.mockReturnValueOnce(undefined).mockReturnValueOnce(undefined).mockReturnValue({ renderer: r });
    const reveal = vi.fn();
    expect(await typeAtPrompt('p1', key('mux', 'w1'), 'ls', reveal)).toEqual({ ok: true });
    expect(reveal).toHaveBeenCalledTimes(1);
    expect(r.paste).toHaveBeenCalledWith('ls');
  });

  it('a renderer that never appears is reported, not guessed at', async () => {
    topology();
    vi.useFakeTimers();
    h.termPeek.mockReturnValue(undefined);
    const p = typeAtPrompt('p1', key('mux', 'w1'), 'ls', vi.fn());
    await vi.advanceTimersByTimeAsync(3000);
    expect(await p).toMatchObject({ ok: false, reason: 'failed' });
  });

  it('a window the topology no longer has is gone', async () => {
    topology();
    expect(await typeAtPrompt('p1', key('mux', 'w9'), 'ls', vi.fn())).toMatchObject({ ok: false, reason: 'tab-gone' });
  });
});

describe('typeAtPrompt, a terminal in another presence of the project (its window is on host-b)', () => {
  const SCOPE = 'p1\u0000h2';
  const tab = { kind: 'terminal', backend: 'host', epoch: 'h2', id: 'rec-1' } as unknown as TabKey & { kind: 'terminal' };
  const away = { scopeId: SCOPE, paneKey: 'ka' };
  /** The presence's own window (first pane `ka`, active pane `kb`); the project folder's daemon repeats ids and keys. */
  const topology = () => {
    const window = (keys: [string, string]) =>
      muxSnapshot({
        sessions: [
          muxSession({
            windows: [
              muxWindow({
                windowId: 'w1',
                activePaneId: 'pane-b',
                panes: [muxPane({ paneId: 'pane-a', key: keys[0] }), muxPane({ paneId: 'pane-b', key: keys[1] })],
              }),
            ],
          }),
        ],
      });
    useMuxTopologyStore.setState({
      byProject: { p1: { loaded: true, snapshot: window(['ka', 'kb']) }, [SCOPE]: { loaded: true, snapshot: window(['ka', 'kb']) } },
    } as never);
  };
  const rows = (over: Array<Record<string, unknown>>) => h.muxAll.mockResolvedValue(over);
  const row = (scopeId: string | undefined, key: string, broadcast: boolean) => ({
    projectId: 'p1',
    key,
    broadcast,
    broadcastScope: 'window',
    ...(scopeId ? { scopeId, hostId: 'h2' } : {}),
  });

  it('types into the ACTIVE pane of the record\'s window, through that presence\'s own renderer', async () => {
    topology();
    rows([row(SCOPE, 'ka', false), row(SCOPE, 'kb', false)]);
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', tab, 'ls', vi.fn(), away)).toEqual({ ok: true });
    // The renderer is the presence's (its scope id), never the project folder's pane with the same key.
    expect(h.termPeek).toHaveBeenCalledWith(SCOPE, 'terminal', 'kb');
    expect(h.termPeek).not.toHaveBeenCalledWith('p1', 'terminal', 'kb');
    expect(r.paste).toHaveBeenCalledExactlyOnceWith('ls');
    // The project-keyed inventory is the project folder's: it is not what decides here.
    expect(h.muxList).not.toHaveBeenCalled();
  });

  it('with no record (a tab that still waits for its host) nothing is read or typed', async () => {
    topology();
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', tab, 'ls', vi.fn())).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(r.paste).not.toHaveBeenCalled();
    expect(h.muxList).not.toHaveBeenCalled();
    expect(h.muxAll).not.toHaveBeenCalled();
    expect(h.termPeek).not.toHaveBeenCalled();
  });

  it('refuses a pane with input broadcast on in that presence', async () => {
    topology();
    rows([row(SCOPE, 'ka', false), row(SCOPE, 'kb', true)]);
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', tab, 'ls', vi.fn(), away)).toMatchObject({ ok: false, reason: 'refused' });
    expect(r.paste).not.toHaveBeenCalled();
  });

  it('fails closed: a row of the project folder\'s presence or of another presence with the same pane key is not this pane\'s', async () => {
    topology();
    // Broadcast is off for `kb` on the project folder's daemon and in another project's presence on that host;
    // this presence lists nothing. Pane keys repeat across daemons: neither row says anything about this pane.
    rows([row(undefined, 'kb', false), { ...row('p2\u0000h2', 'kb', false), projectId: 'p2' }]);
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', tab, 'ls', vi.fn(), away)).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(r.paste).not.toHaveBeenCalled();
  });

  it('fails closed when the listing cannot be read', async () => {
    topology();
    h.muxAll.mockRejectedValue(new Error('daemon down'));
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', tab, 'ls', vi.fn(), away)).toMatchObject({
      ok: false,
      reason: 'unavailable',
      message: 'The terminal session list could not be read, so the tab was not typed into.',
    });
    expect(r.paste).not.toHaveBeenCalled();
  });

  it('a record whose window that presence no longer lists is gone, whatever the project folder\'s daemon has under the same key', async () => {
    topology();
    rows([row(SCOPE, 'kz', false)]);
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    expect(await typeAtPrompt('p1', tab, 'ls', vi.fn(), { scopeId: SCOPE, paneKey: 'kz' })).toMatchObject({ ok: false, reason: 'tab-gone' });
    expect(r.paste).not.toHaveBeenCalled();
  });
});

describe('a grok pane is never a typing target (T14)', () => {
  const seed = (vendorPane: 'active' | 'other'): void => {
    const pane = (paneId: string, key: string, vendor: boolean) => muxPane({ paneId, key, ...(vendor ? { vendor: 'grok' as const } : {}) });
    const snapshot = muxSnapshot({
      sessions: [
        muxSession({
          windows: [
            muxWindow({
              windowId: 'w1',
              activePaneId: 'pane-b',
              panes: [pane('pane-a', 'ka', vendorPane === 'other'), pane('pane-b', 'kb', vendorPane === 'active')],
            }),
          ],
        }),
      ],
    });
    useMuxTopologyStore.setState({ byProject: { p1: { loaded: true, snapshot }, 'p1\u0000h2': { loaded: true, snapshot } } } as never);
    h.muxList.mockResolvedValue(inventory(['ka', 'kb'].map((k) => ({ projectId: 'p1', key: k, broadcast: false, broadcastScope: 'window' }))));
    h.muxAll.mockResolvedValue(['ka', 'kb'].map((k) => ({ projectId: 'p1', key: k, broadcast: false, scopeId: 'p1\u0000h2' })));
  };
  const away = { scopeId: 'p1\u0000h2', paneKey: 'kb' };
  const host = { kind: 'terminal', backend: 'host', epoch: 'h2', id: 'rec-1' } as unknown as TabKey & { kind: 'terminal' };

  it('refuses the active grok pane, in the project folder and in another presence, and hides its tab', async () => {
    seed('active');
    const r = renderer();
    h.termPeek.mockReturnValue({ renderer: r });
    for (const result of [await typeAtPrompt('p1', key('mux', 'w1'), 'ls', vi.fn()), await typeAtPrompt('p1', host, 'ls', vi.fn(), away)]) {
      expect(result).toMatchObject({ ok: false, reason: 'refused', message: expect.stringContaining('Grok') });
    }
    expect(r.paste).not.toHaveBeenCalled();
    expect(isVendorTab('p1', key('mux', 'w1'))).toBe(true);
    expect(isVendorTab('p1', host, away)).toBe(true);
  });

  it('types into the shell beside it', async () => {
    seed('other');
    h.termPeek.mockReturnValue({ renderer: renderer() });
    expect(await typeAtPrompt('p1', key('mux', 'w1'), 'ls', vi.fn())).toEqual({ ok: true });
    expect(isVendorTab('p1', key('mux', 'w1'))).toBe(false);
  });
});
