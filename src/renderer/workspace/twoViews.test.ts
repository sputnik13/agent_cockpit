// @vitest-environment jsdom
/**
 * UT10: the two views of one session. Ends one view and opens the SAME session id in the other, with every
 * pre-check before anything is ended, the slot kept, the draft carried, and the first view put back when the
 * second cannot start.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HarnessTerminalSpec } from '@shared/agent/terminalCommand';
import type { HarnessId } from '@shared/agent/types';

const api = vi.hoisted(() => ({
  close: vi.fn(),
  start: vi.fn(),
  consentCheck: vi.fn(),
  harnessSupport: vi.fn(),
  harnessInfo: vi.fn(),
  order: [] as string[],
}));
vi.mock('../providerClient', () => ({
  agentCockpit: {
    agent: { close: api.close, start: api.start, consentCheck: api.consentCheck },
    terminal: { harnessSupport: api.harnessSupport, harnessInfo: api.harnessInfo },
  },
}));

import { useHarnessStore } from '../agent/harnessStore';
import { agentSlotKey, resetAgentStoreForTest, useAgentStore } from '../agent/agentStore';
import { draftKey, useDraftStore } from '../agent/draftStore';
import { useAttentionStore } from '../agent/attentionStore';
import { emptyAgentView } from '@shared/agent/fold';
import { useHarnessTabsStore } from './harnessTabsStore';
import { tabLabelsOf, useTerminalTabLabelsStore } from './terminalTabLabelsStore';
import { useWorkspaceTabsStore } from './workspaceTabsStore';
import {
  GROK_NO_VIEW_SWITCH,
  agentTabBusy,
  beginToggle,
  harnessSpec,
  openHarnessTerminalTab,
  postToggleNotice,
  switchToNative,
  switchToTui,
  takeToggleNotice,
  tuiLabel,
  twoViewsTiming,
  useResumablePaneKey,
} from './twoViews';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { muxPane, muxSession, muxSnapshot, muxWindow } from '../testing/muxFixtures';
import { WindowUnknownError } from './terminalTabsSource';
import { wasEvicted } from './harnessTabsStore';
import type { TerminalHealth } from './terminalTabsSource';
import type { StripTab, UnifiedStrip } from './useUnifiedStrip';
import { installFakeLocalStorage } from '../testing/fakeLocalStorage';

const DEFAULT_TIMING = { ...twoViewsTiming };
const SID = '01a26c9d-ae60-71a3-9155-e81e6ededac8';
const P = 'p1';

/**
 * A strip that behaves like the real one where it matters to a hand-off: what `tabs` reports is a SNAPSHOT that
 * lags the truth by `lagMs` (the real hook recomputes on a later render), a close can resolve late or fail or
 * leave the tab, a create can return before the tab is listed, and the TUI can fail or exit right after it opens.
 */
interface FakeOpts {
  lagMs?: number;
  closeMs?: number;
  closeFails?: string;
  /** The backend close resolves but the tab is still listed (the daemon did not destroy the window). */
  closeLeavesTab?: boolean;
  /** `create` resolves at once; the tab shows up in the list this long after. */
  listedAfterMs?: number;
  /** A tab someone else made (a concurrent Cmd+T) is listed the moment `create` returns, before the reserved one. */
  foreignTabFirst?: boolean;
  /** Runs when `create` is about to return (the window exists by then). */
  onCreate?: () => void;
  /** After it is listed, the harness exits (the tab vanishes) this long later. */
  exitsAfterMs?: number;
  health?: (id: string) => TerminalHealth | null;
  /** The strip knows nothing it can end under that id (it is no terminal id of this backend): close resolves false. */
  closeUnknown?: boolean;
}
const cleanups: Array<() => void> = [];

function fakeStrip(initial: string[], opts: FakeOpts = {}) {
  const termTab = (id: string): StripTab => ({ key: { kind: 'terminal', backend: 'mux', epoch: 'e', id }, id, label: id, type: 'terminal' });
  let live: StripTab[] = initial.filter((id) => !id.startsWith('agent:')).map(termTab);
  const compose = (): StripTab[] => {
    const agents: StripTab[] = (useHarnessStore.getState().byProject[P]?.tabs ?? []).map((t) => ({
      key: { kind: 'agent', id: t.agentId },
      id: `agent:${t.agentId}`,
      label: t.title,
      type: 'agent' as const,
    }));
    const saved = useWorkspaceTabsStore.getState().byProject[P]?.order ?? [];
    const rank = (id: string): number => (saved.includes(id) ? saved.indexOf(id) : saved.length);
    return [...live, ...agents].sort((x, y) => rank(x.id) - rank(y.id));
  };
  let snapshot = compose();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (ms: number, fn: () => void): void => {
    if (ms <= 0) return fn();
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
  };
  const refresh = (): void => later(opts.lagMs ?? 0, () => (snapshot = compose()));
  cleanups.push(useHarnessStore.subscribe(refresh), useWorkspaceTabsStore.subscribe(refresh), () => timers.forEach(clearTimeout));
  const specs: HarnessTerminalSpec[] = [];
  const backendClosed: string[] = [];
  let seq = 0;
  const strip = {
    get tabs() {
      return snapshot;
    },
    activeId: null,
    termReady: true,
    select: vi.fn(),
    create: vi.fn(async (_kind: string, o?: { harness?: HarnessTerminalSpec }) => {
      if (o?.harness) specs.push(o.harness);
      const id = `term:mux:e:k${++seq}`;
      if (opts.foreignTabFirst) {
        live = [...live, termTab('term:mux:e:foreign')];
        refresh();
      }
      later(opts.listedAfterMs ?? 0, () => {
        live = [...live, termTab(id)];
        useWorkspaceTabsStore.getState().setOrder(P, live.map((t) => t.id));
        refresh();
        if (opts.exitsAfterMs !== undefined) {
          later(opts.exitsAfterMs, () => {
            live = live.filter((t) => t.id !== id);
            refresh();
          });
        }
      });
      opts.onCreate?.();
      return id;
    }),
    // The real contract (useUnifiedStrip.close): an id in the list is ended by its backend; an id the list does not
    // show but that names a key of this backend is ended by that key; any other id resolves false and ends nothing.
    close: vi.fn(async (id: string) => {
      await new Promise((r) => setTimeout(r, opts.closeMs ?? 0));
      if (opts.closeFails) throw new Error(opts.closeFails);
      if (opts.closeUnknown || !id.startsWith('term:mux:e:')) return false;
      backendClosed.push(id);
      if (!opts.closeLeavesTab) {
        live = live.filter((t) => t.id !== id);
        refresh();
      }
      return true;
    }),
    health: vi.fn((id: string) => (opts.health ? opts.health(id) : { state: 'running' as const })),
  } as unknown as UnifiedStrip;
  return { strip, specs, backendClosed, listed: () => live.map((t) => t.id) };
}

const host = (strip: UnifiedStrip) => ({ projectId: P, strip: () => strip });

function seedNative(over: { sessionId?: string | null; draft?: string; harness?: HarnessId } = {}): void {
  useHarnessStore.getState().addTab(
    P,
    { agentId: 'a1', title: 'Fix login', harness: over.harness ?? 'claude', sessionId: over.sessionId === undefined ? SID : over.sessionId, cwd: '/repo' },
    true,
  );
  if (over.draft) useDraftStore.getState().set(P, 'a1', over.draft);
  useWorkspaceTabsStore.getState().setOrder(P, ['term:mux:e:t0', 'agent:a1', 'term:mux:e:t1']);
}

afterEach(() => {
  cleanups.splice(0).forEach((fn) => fn());
});

beforeEach(() => {
  Object.assign(twoViewsTiming, { waitMs: 600, confirmMs: 500, settleMs: 100, pollMs: 10 });
    installFakeLocalStorage();
  api.close.mockReset().mockResolvedValue(undefined);
  api.start.mockReset().mockResolvedValue('a2');
  api.consentCheck.mockReset().mockResolvedValue({ consented: true, path: '/repo' });
  api.harnessSupport.mockReset().mockResolvedValue({ open: true, resume: true });
  useHarnessStore.setState({ byProject: {}, listFailed: {} });
  useHarnessTabsStore.setState({ byProject: {} });
  useDraftStore.setState({ byKey: {} });
  useWorkspaceTabsStore.setState({ byProject: {} });
  useTerminalTabLabelsStore.setState({ byProject: {} });
  useAttentionStore.setState({ byProject: {} });
  resetAgentStoreForTest();
});

describe('native -> TUI', () => {
  it('ends the host, opens the SAME session id in a terminal tab in the same strip slot, and carries the draft', async () => {
    seedNative({ draft: 'half typed' });
    // The tab is listed 40 ms after create returned, and the strip's snapshot lags the stores by 25 ms.
    const { strip, specs } = fakeStrip(['term:mux:e:t0', 'agent:a1', 'term:mux:e:t1'], { lagMs: 25, listedAfterMs: 40 });
    expect(await switchToTui(host(strip), 'a1')).toEqual({ ok: true });
    expect(api.close).toHaveBeenCalledWith({ projectId: P, agentId: 'a1', switchToTerminal: true });
    expect(specs).toEqual([{ harness: 'claude', cwd: '/repo', resume: SID }]);
    // The native tab is gone; the terminal tab is labelled so it is recognisable, linked, and takes the slot.
    expect(useHarnessStore.getState().byProject[P]!.tabs).toEqual([]);
    const tabId = 'term:mux:e:k1';
    expect(tabLabelsOf(useTerminalTabLabelsStore.getState(), P)[tabId]).toBe('Claude · Fix login');
    expect(useHarnessTabsStore.getState().byProject[P]![tabId]).toMatchObject({ sessionId: SID, cwd: '/repo', draft: 'half typed' });
    expect(useWorkspaceTabsStore.getState().byProject[P]!.order).toEqual(['term:mux:e:t0', tabId, 'term:mux:e:t1']);
    expect(strip.select).toHaveBeenCalledWith(tabId);
    // The unsent text is held in the link, not the (ended) composer.
    expect(useDraftStore.getState().byKey[draftKey(P, 'a1')]).toBeUndefined();
  });

  it('the user\'s name for the native tab carries to the terminal tab and back (the name store keys on the tab id)', async () => {
    seedNative();
    useTerminalTabLabelsStore.getState().rename(P, 'agent:a1', 'My login fix');
    const f = fakeStrip(['agent:a1']);
    expect(await switchToTui(host(f.strip), 'a1')).toEqual({ ok: true });
    const tabId = 'term:mux:e:k1';
    expect(tabLabelsOf(useTerminalTabLabelsStore.getState(), P)[tabId]).toBe('Claude · My login fix');
    expect(useHarnessTabsStore.getState().byProject[P]![tabId]).toMatchObject({ sessionId: SID });
    api.start.mockResolvedValue('a2');
    expect(await switchToNative(host(f.strip), tabId)).toEqual({ ok: true });
    expect(api.start).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'My login fix' }));
    expect(useHarnessStore.getState().byProject[P]!.tabs[0]).toMatchObject({ agentId: 'a2', title: 'My login fix' });
  });

  it('refuses before ending anything: backend cannot run a harness window, directory no longer approved, no session id', async () => {
    seedNative();
    const { strip } = fakeStrip(['agent:a1']);
    api.harnessSupport.mockResolvedValue({ open: false, resume: false });
    expect(await switchToTui(host(strip), 'a1')).toMatchObject({ ok: false, message: expect.stringContaining('cannot run a harness') });
    api.harnessSupport.mockResolvedValue({ open: true, resume: true });
    api.consentCheck.mockResolvedValue({ consented: false, path: '/repo' });
    expect(await switchToTui(host(strip), 'a1')).toMatchObject({ ok: false, message: expect.stringContaining('no longer approved') });
    api.consentCheck.mockResolvedValue({ consented: true, path: '/repo' });
    useHarnessStore.setState({ byProject: {} });
    seedNative({ sessionId: null });
    expect(await switchToTui(host(strip), 'a1')).toMatchObject({ ok: false, message: expect.stringContaining('has not reported') });
    seedNative();
    useHarnessStore.setState({ byProject: {} });
    seedNative({ sessionId: '$(touch /tmp/x)' });
    expect(await switchToTui(host(strip), 'a1')).toMatchObject({ ok: false, message: expect.stringContaining('cannot be opened') });
    expect(api.close).not.toHaveBeenCalled();
    expect(strip.create).not.toHaveBeenCalled();
  });

  it('leaves the native host intact when it cannot be ended', async () => {
    seedNative();
    api.close.mockRejectedValue(new Error('stop timed out'));
    const { strip } = fakeStrip(['agent:a1']);
    expect(await switchToTui(host(strip), 'a1')).toMatchObject({ ok: false, message: expect.stringContaining('nothing changed') });
    expect(strip.create).not.toHaveBeenCalled();
    expect(useHarnessStore.getState().byProject[P]!.tabs).toHaveLength(1);
  });

  it('puts the native view back with the same session id when the terminal tab cannot start', async () => {
    seedNative({ draft: 'keep me' });
    const { strip } = fakeStrip(['agent:a1']);
    (strip.create as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('window.new refused'));
    const r = await switchToTui(host(strip), 'a1');
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining('native view was restored') });
    expect(api.start).toHaveBeenCalledWith({ projectId: P, cwd: '/repo', harness: 'claude', resume: SID, title: 'Fix login' });
    const tabs = useHarnessStore.getState().byProject[P]!.tabs;
    expect(tabs.map((t) => t.agentId)).toEqual(['a2']);
    expect(useDraftStore.getState().byKey[draftKey(P, 'a2')]).toBe('keep me');
  });


  it('ends the terminal that cannot start BEFORE restoring the native view, and says why', async () => {
    seedNative({ draft: 'keep me' });
    const f = fakeStrip(['agent:a1'], {
      listedAfterMs: 20,
      closeMs: 40,
      health: () => ({ state: 'failed', detail: 'consent gate refused' }),
    });
    const atStart: boolean[] = [];
    api.start.mockImplementation(async () => {
      atStart.push(f.listed().includes('term:mux:e:k1'));
      return 'a2';
    });
    const r = await switchToTui(host(f.strip), 'a1');
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining('consent gate refused') });
    expect((r as { message: string }).message).toContain('native view was restored');
    expect(f.strip.close).toHaveBeenCalledWith('term:mux:e:k1');
    // The failed terminal was already gone when the native host started: never two live views.
    expect(atStart).toEqual([false]);
    expect(useDraftStore.getState().byKey[draftKey(P, 'a2')]).toBe('keep me');
  });

  it('rolls back to native with a message when the harness exits right after it opened (resume failed, binary missing)', async () => {
    seedNative();
    // The tab is listed, then vanishes 40 ms later: neither view would remain without the rollback.
    const { strip, listed } = fakeStrip(['agent:a1'], { listedAfterMs: 10, exitsAfterMs: 40, lagMs: 10 });
    const r = await switchToTui(host(strip), 'a1');
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining('exited right away') });
    expect(api.start).toHaveBeenCalledWith({ projectId: P, cwd: '/repo', harness: 'claude', resume: SID, title: 'Fix login' });
    expect(useHarnessStore.getState().byProject[P]!.tabs.map((t) => t.agentId)).toEqual(['a2']);
    expect(listed()).toEqual([]);
    expect(useHarnessTabsStore.getState().byProject[P]?.['term:mux:e:k1']).toBeUndefined();
  });

  it('never restarts the native view while the failed terminal still exists', async () => {
    seedNative();
    const { strip, listed } = fakeStrip(['agent:a1'], {
      health: () => ({ state: 'failed', detail: 'spawn failed' }),
      closeFails: 'the window could not be destroyed',
    });
    const r = await switchToTui(host(strip), 'a1');
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining('could not be ended') });
    expect(api.start).not.toHaveBeenCalled();
    expect(listed()).toEqual(['term:mux:e:k1']);
  });

  it('a project switch during the create does not restore native over the running TUI: it links the tab and is done', async () => {
    seedNative();
    let away = false;
    const f = fakeStrip(['agent:a1'], { onCreate: () => (away = true) }); // the window exists; the user left the project
    const r = await switchToTui({ projectId: P, strip: () => (away ? null : f.strip) }, 'a1');
    expect(r).toEqual({ ok: true });
    expect(api.start).not.toHaveBeenCalled();
    expect(useHarnessTabsStore.getState().byProject[P]!['term:mux:e:k1']).toMatchObject({ sessionId: SID, harness: 'claude' });
  });

  it('links the tab the backend reserved, never another terminal tab made at the same moment (a concurrent Cmd+T)', async () => {
    seedNative();
    const { strip } = fakeStrip(['agent:a1'], { foreignTabFirst: true, listedAfterMs: 30 });
    expect(await switchToTui(host(strip), 'a1')).toEqual({ ok: true });
    const links = useHarnessTabsStore.getState().byProject[P]!;
    expect(Object.keys(links)).toEqual(['term:mux:e:k1']);
    expect(strip.select).toHaveBeenCalledWith('term:mux:e:k1');
  });

  it('a project switch during the native close leaves a view: the terminal cannot be made off screen, so the native view returns', async () => {
    seedNative();
    const f = fakeStrip(['agent:a1']);
    let away = false;
    api.close.mockImplementation(async () => {
      away = true; // the user left the project while the host was being stopped
    });
    const r = await switchToTui({ projectId: P, strip: () => (away ? null : f.strip) }, 'a1');
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining('native view was restored') });
    expect(useHarnessStore.getState().byProject[P]!.tabs.map((t) => t.agentId)).toEqual(['a2']);
  });

  it('never restores the native view when a window may exist whose key is unknown (create read the topology back and failed)', async () => {
    seedNative();
    const { strip } = fakeStrip(['agent:a1']);
    (strip.create as ReturnType<typeof vi.fn>).mockRejectedValue(new WindowUnknownError('the daemon topology could not be read'));
    const r = await switchToTui(host(strip), 'a1');
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining('may have started') });
    expect(api.start).not.toHaveBeenCalled();
  });

  it('a tab that never listed is still ended by its backend key before the native view returns (the listing is not the judge)', async () => {
    seedNative();
    const f = fakeStrip(['agent:a1'], { listedAfterMs: 5000 });
    const r = await switchToTui(host(f.strip), 'a1');
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining('did not appear') });
    expect(f.strip.close).toHaveBeenCalledWith('term:mux:e:k1');
    expect(f.backendClosed).toEqual(['term:mux:e:k1']); // the backend really ended it, not just the strip call
    expect(api.start).toHaveBeenCalledTimes(1);
  });

  it('a close the strip cannot act on (resolves false) is not an ended window: the native view is not restarted', async () => {
    seedNative();
    const f = fakeStrip(['agent:a1'], { listedAfterMs: 5000, closeUnknown: true });
    const r = await switchToTui(host(f.strip), 'a1');
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining('could not be ended') });
    expect(f.backendClosed).toEqual([]);
    // the native host was ended by the toggle (api.close) but no second host is started on a session id a window may run
    expect(api.start).not.toHaveBeenCalled();
  });

  it('notices a harness that exits well inside the window (the watch is not a token 0.7 s)', async () => {
    expect(DEFAULT_TIMING.settleMs).toBeGreaterThanOrEqual(2000);
    expect(DEFAULT_TIMING.confirmMs).toBeGreaterThan(DEFAULT_TIMING.settleMs);
    seedNative();
    const t0 = Date.now();
    const f = fakeStrip(['agent:a1'], {
      health: () => (Date.now() - t0 > 60 ? { state: 'gone', detail: 'the process exited' } : { state: 'running' }),
    });
    const r = await switchToTui(host(f.strip), 'a1');
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining('exited right away') });
  });

  it('one toggle per session: a second request while the first runs is refused, and the session is free again afterwards', async () => {
    seedNative();
    const f = fakeStrip(['agent:a1'], { listedAfterMs: 20 });
    api.close.mockImplementation(() => new Promise((r) => setTimeout(r, 60)));
    const first = switchToTui(host(f.strip), 'a1');
    await new Promise((r) => setTimeout(r, 10));
    expect(await switchToTui(host(f.strip), 'a1')).toMatchObject({ ok: false, message: expect.stringContaining('already being switched') });
    expect(await first).toEqual({ ok: true });
    expect(api.close).toHaveBeenCalledTimes(1);
    const again = beginToggle(P, SID);
    expect(again).not.toBeNull();
    again?.();
  });

  it('says so plainly when neither view can be had', async () => {
    seedNative();
    const { strip } = fakeStrip(['agent:a1']);
    (strip.create as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('window.new refused'));
    api.start.mockRejectedValue(new Error('spawn failed'));
    const r = await switchToTui(host(strip), 'a1');
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining('could not be restarted') });
    expect((r as { message: string }).message).toContain('New session with options');
  });
});

describe('TUI -> native', () => {
  function seedTui(sessionId: string | null = SID, opts: FakeOpts = {}): ReturnType<typeof fakeStrip> {
    const f = fakeStrip(['term:mux:e:t0', 'term:mux:e:k1', 'term:mux:e:t1'], opts);
    useHarnessTabsStore.getState().set(P, 'term:mux:e:k1', { harness: 'claude', sessionId, cwd: '/repo', title: 'Fix login', draft: 'held draft' });
    useWorkspaceTabsStore.getState().setOrder(P, ['term:mux:e:t0', 'term:mux:e:k1', 'term:mux:e:t1']);
    return f;
  }

  it('ends the TUI, starts a host with the SAME session id, restores title, draft and slot', async () => {
    // A close that resolves late and a strip snapshot that lags a render behind the stores.
    const { strip } = seedTui(SID, { closeMs: 30, lagMs: 25 });
    expect(await switchToNative(host(strip), 'term:mux:e:k1')).toEqual({ ok: true });
    expect(strip.close).toHaveBeenCalledWith('term:mux:e:k1');
    expect(api.start).toHaveBeenCalledWith({ projectId: P, cwd: '/repo', harness: 'claude', resume: SID, title: 'Fix login' });
    expect(useHarnessStore.getState().byProject[P]!.tabs[0]).toMatchObject({ agentId: 'a2', sessionId: SID, title: 'Fix login' });
    expect(useDraftStore.getState().byKey[draftKey(P, 'a2')]).toBe('held draft');
    expect(useWorkspaceTabsStore.getState().byProject[P]!.order).toEqual(['term:mux:e:t0', 'agent:a2', 'term:mux:e:t1']);
    expect(useHarnessTabsStore.getState().byProject[P]!['term:mux:e:k1']).toBeUndefined();
  });


  it('starts the native host only after the terminal window is CONFIRMED gone (a close that resolves late)', async () => {
    const { strip, listed } = seedTui(SID, { closeMs: 120, lagMs: 20 });
    const seen: string[] = [];
    api.start.mockImplementation(async () => {
      seen.push(`start (terminal still listed: ${listed().includes('term:mux:e:k1')})`);
      return 'a2';
    });
    expect(await switchToNative(host(strip), 'term:mux:e:k1')).toEqual({ ok: true });
    expect(seen).toEqual(['start (terminal still listed: false)']);
  });

  it('keeps the TUI and does NOT start a native host when the terminal window fails to end', async () => {
    const { strip, listed } = seedTui(SID, { closeFails: 'daemon destroy failed', closeMs: 20 });
    const r = await switchToNative(host(strip), 'term:mux:e:k1');
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining('daemon destroy failed') });
    expect(api.start).not.toHaveBeenCalled();
    expect(listed()).toContain('term:mux:e:k1');
    expect(useHarnessTabsStore.getState().byProject[P]!['term:mux:e:k1']).toBeDefined();
  });

  it('a RESOLVED close is the confirmation: the listing is not consulted (a stale snapshot never turns it into a failure)', async () => {
    const { strip } = seedTui(SID, { closeLeavesTab: true });
    expect(await switchToNative(host(strip), 'term:mux:e:k1')).toEqual({ ok: true });
    expect(api.start).toHaveBeenCalledTimes(1);
  });

  it('a project switch DURING the close does not undo it: the native host still starts and the switch completes', async () => {
    const f = seedTui(SID, { closeMs: 40 });
    let away = false;
    setTimeout(() => (away = true), 10);
    const r = await switchToNative({ projectId: P, strip: () => (away ? null : f.strip) }, 'term:mux:e:k1');
    expect(r).toEqual({ ok: true });
    expect(api.start).toHaveBeenCalledWith({ projectId: P, cwd: '/repo', harness: 'claude', resume: SID, title: 'Fix login' });
    expect(useHarnessStore.getState().byProject[P]!.tabs.map((t) => t.agentId)).toEqual(['a2']);
    expect(useHarnessTabsStore.getState().byProject[P]!['term:mux:e:k1']).toBeUndefined();
  });

  it('keeps the strip position even when the strip snapshot lags the new native tab by a render', async () => {
    // The agent tab shows up in the strip's snapshot 60 ms after the store got it; placement must wait for it.
    const { strip } = seedTui(SID, { lagMs: 60 });
    expect(await switchToNative(host(strip), 'term:mux:e:k1')).toEqual({ ok: true });
    expect(useWorkspaceTabsStore.getState().byProject[P]!.order).toEqual(['term:mux:e:t0', 'agent:a2', 'term:mux:e:t1']);
  });

  it('refuses a window that recorded no session id, or a directory no longer approved, without closing it', async () => {
    const { strip } = seedTui(null);
    expect(await switchToNative(host(strip), 'term:mux:e:k1')).toMatchObject({ ok: false, message: expect.stringContaining('did not record') });
    useHarnessTabsStore.getState().set(P, 'term:mux:e:k1', { harness: 'claude', sessionId: SID, cwd: '/repo', title: 't', draft: '' });
    api.consentCheck.mockResolvedValue({ consented: false, path: '/repo' });
    expect(await switchToNative(host(strip), 'term:mux:e:k1')).toMatchObject({ ok: false, message: expect.stringContaining('no longer approved') });
    expect(strip.close).not.toHaveBeenCalled();
    expect(api.start).not.toHaveBeenCalled();
  });

  it('reopens the terminal tab with the same session when the native host cannot start', async () => {
    const { strip, specs } = seedTui();
    api.start.mockRejectedValue(new Error('agent-consent-required'));
    const r = await switchToNative(host(strip), 'term:mux:e:k1');
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining('terminal tab was restored') });
    expect(specs).toEqual([{ harness: 'claude', cwd: '/repo', resume: SID }]);
    expect(Object.values(useHarnessTabsStore.getState().byProject[P]!)[0]).toMatchObject({ sessionId: SID, draft: 'held draft' });
  });
});

describe('the confirmation rule', () => {
  const slot = (state: 'idle' | 'running' | 'waiting') =>
    useAgentStore.setState({
      bySlot: {
        [agentSlotKey(P, 'a1')]: {
          agentId: 'a1', loaded: true, absent: false, cwd: '/repo', harness: 'claude', link: 'attached', linkDetail: null,
          view: { ...emptyAgentView('e'), state }, early: [],
        },
      },
    });

  it('asks while a turn runs or a request waits, never for an idle or pending tab', () => {
    slot('idle');
    expect(agentTabBusy(P, 'a1', false)).toBe(false);
    slot('running');
    expect(agentTabBusy(P, 'a1', false)).toBe(true);
    expect(agentTabBusy(P, 'a1', true)).toBe(false);
    slot('waiting');
    expect(agentTabBusy(P, 'a1', false)).toBe(true);
  });
});

describe('the TUI label', () => {
  it('names the harness and the session, and has a plain form for an unnamed one', () => {
    expect(tuiLabel('codex', 'Add tests')).toBe('Codex · Add tests');
    expect(tuiLabel('claude', 'Claude')).toBe('Claude (terminal)');
  });
});

describe('opening a session from the picker as a terminal tab', () => {
  it('rejects with why when the terminal fails to start, carrying the tab to end; accepts one that stays unconfirmed', async () => {
    const spec = { harness: 'claude' as const, cwd: '/repo', resume: SID };
    const failing = fakeStrip(['term:mux:e:t0'], { health: () => ({ state: 'failed', detail: 'refused' }) });
    await expect(openHarnessTerminalTab(host(failing.strip), spec, 'x')).rejects.toMatchObject({
      message: expect.stringContaining('refused'),
      tabId: 'term:mux:e:k1',
    });
    // No outcome within the bounded watch (a terminal that never mounted): accepted, not failed.
    const silent = fakeStrip(['term:mux:e:t0'], { health: () => ({ state: 'starting' }) });
    await expect(openHarnessTerminalTab(host(silent.strip), spec, 'x')).resolves.toBe('term:mux:e:k1');
  });

  it('an agy session has no terminal view (AT30): no spec is built, and the switch refuses before ending anything', async () => {
    expect(() => harnessSpec('agy', '/repo', null)).toThrow(/no terminal view/);
    expect(() => harnessSpec('agy', '/repo', '325bfd55-a66d-4959-b6b1-533b63671451')).toThrow(/no terminal view/);
    seedNative({ harness: 'agy', sessionId: '325bfd55-a66d-4959-b6b1-533b63671451' });
    const { strip, specs } = fakeStrip(['agent:a1']);
    expect(await switchToTui(host(strip), 'a1')).toMatchObject({ ok: false, message: expect.stringContaining('no terminal view') });
    expect(api.close).not.toHaveBeenCalled();
    expect(specs).toEqual([]);
  });

  it('a new Claude session records a generated id, a new Codex one records nothing, an earlier one resumes', () => {
    const fresh = harnessSpec('claude', '/repo', null);
    expect(fresh).toMatchObject({ harness: 'claude', cwd: '/repo' });
    expect(fresh.newSessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(harnessSpec('codex', '/repo', null)).toEqual({ harness: 'codex', cwd: '/repo' });
    expect(harnessSpec('codex', '/repo', 'thread-1')).toEqual({ harness: 'codex', cwd: '/repo', resume: 'thread-1' });
  });

  it('creates the tab, labels and links it, selects it, and rejects with the refusal when the create fails', async () => {
    const { strip, specs } = fakeStrip(['term:mux:e:t0']);
    const spec = { harness: 'claude' as const, cwd: '/repo', resume: SID };
    const id = await openHarnessTerminalTab(host(strip), spec, 'Fix login');
    expect(specs).toEqual([spec]);
    expect(tabLabelsOf(useTerminalTabLabelsStore.getState(), P)[id]).toBe('Claude · Fix login');
    expect(useHarnessTabsStore.getState().byProject[P]![id]).toMatchObject({ sessionId: SID, harness: 'claude', draft: '' });
    expect(strip.select).toHaveBeenCalledWith(id);
    (strip.create as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('agent-consent-required: not approved'));
    await expect(openHarnessTerminalTab(host(strip), spec, 'x')).rejects.toThrow('agent-consent-required');
  });
});

describe('failure notices and evicted projects', () => {
  it('a failure of a switch that ended off screen is kept for the project until it is taken once', () => {
    postToggleNotice('p9', 'it failed');
    expect(takeToggleNotice('p9')).toBe('it failed');
    expect(takeToggleNotice('p9')).toBeNull();
  });

  it('a late link write for a removed project does not bring its slice back', async () => {
    const f = fakeStrip(['term:mux:e:t0']);
    useHarnessTabsStore.getState().evict(P);
    await openHarnessTerminalTab(host(f.strip), { harness: 'claude', cwd: '/repo', resume: SID }, 'x');
    expect(wasEvicted(P)).toBe(true);
    expect(useHarnessTabsStore.getState().byProject[P]).toBeUndefined();
    // A late mux recognition writes through the store itself.
    useHarnessTabsStore.getState().set(P, 'late', { harness: 'claude', sessionId: SID, cwd: '/repo', title: 't', draft: '' });
    expect(useHarnessTabsStore.getState().byProject[P]).toBeUndefined();
  });
});

describe('a grok terminal tab', () => {
  const tabId = 'term:mux:e:k1';
  // A project no earlier test evicted: a link is not written for an evicted one.
  const G = 'p-grok';
  const gHost = (strip: UnifiedStrip) => ({ projectId: G, strip: () => strip });
  const topology = (exited = false): void => {
    useMuxTopologyStore.setState({
      byProject: {
        [G]: {
          loaded: true,
          snapshot: muxSnapshot({
            sessions: [muxSession({ windows: [muxWindow({ windowId: 'k1', panes: [muxPane({ paneId: 'p', key: 'kp', exited })] })] })],
          }),
        },
      },
    } as never);
  };

  it('names neither id nor executable, and learns the id main picked from the pane', async () => {
    topology();
    api.harnessInfo.mockResolvedValue({ harness: 'grok', sessionId: SID, cwd: '/repo', recovered: false });
    const { strip, specs } = fakeStrip([]);
    await openHarnessTerminalTab(gHost(strip), harnessSpec('grok', '/repo', null), 'Grok');
    expect(specs).toEqual([{ harness: 'grok', cwd: '/repo' }]);
    expect(api.harnessInfo).toHaveBeenCalledWith('kp', G);
    expect(useHarnessTabsStore.getState().byProject[G]![tabId]).toMatchObject({ harness: 'grok', sessionId: SID });
    expect(tabLabelsOf(useTerminalTabLabelsStore.getState(), G)[tabId]).toBe('Grok (terminal)');
  });

  // The one-writer rule: a grok conversation is in one of its two views; neither is turned into the other.
  it('is not switched to the native view: nothing is ended and nothing is started', async () => {
    useHarnessTabsStore.getState().set(G, tabId, { harness: 'grok', sessionId: SID, cwd: '/repo', title: 'Grok', draft: '' });
    const { strip } = fakeStrip([tabId]);
    expect(await switchToNative(gHost(strip), tabId)).toEqual({ ok: false, message: GROK_NO_VIEW_SWITCH });
    expect(strip.close).not.toHaveBeenCalled();
    expect(api.start).not.toHaveBeenCalled();
  });

  it('a native grok tab is not switched to the terminal: its host is not ended and no terminal opens', async () => {
    seedNative({ harness: 'grok' });
    const { strip } = fakeStrip(['agent:a1']);
    expect(await switchToTui(host(strip), 'a1')).toEqual({ ok: false, message: GROK_NO_VIEW_SWITCH });
    expect(api.close).not.toHaveBeenCalled();
    expect(strip.create).not.toHaveBeenCalled();
    expect(api.harnessSupport).not.toHaveBeenCalled();
  });

  it('offers no Resume for an exited pane (T31); another harness does', async () => {
    topology(true);
    for (const [harness, expected] of [['grok', null], ['claude', 'kp']] as const) {
      api.harnessInfo.mockReset().mockResolvedValue({ harness, sessionId: SID, cwd: '/repo', recovered: true });
      const hook = renderHook(() => useResumablePaneKey(G, 'k1', true, true));
      await waitFor(() => expect(api.harnessInfo).toHaveBeenCalled());
      await act(async () => {});
      expect(hook.result.current).toBe(expected);
      hook.unmount();
    }
  });
});
