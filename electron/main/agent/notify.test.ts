/** The OS notification for a new need is raised from main through an injected factory (no real Notification). */
import { beforeEach, describe, expect, it } from 'vitest';
import { createNeedNotifier, forgetOnEnd, type NotificationLike, type NotifyWindow } from './notify';

class FakeNotification implements NotificationLike {
  shown = 0;
  closed = 0;
  handlers: Record<string, () => void> = {};
  constructor(public options: { title: string; body: string; silent: boolean }) {}
  show = () => void (this.shown += 1);
  close = () => void (this.closed += 1);
  on = (ev: 'click' | 'close', l: () => void) => void (this.handlers[ev] = l);
}

let created: FakeNotification[];
let enabled: boolean;
let supported: boolean;
let win: (NotifyWindow & { calls: string[]; focused: boolean; minimized: boolean; destroyed: boolean }) | null;
let opened: Array<{ projectId: string; agentId: string }>;

const make = () =>
  createNeedNotifier({
    isSupported: () => supported,
    create: (o) => {
      const n = new FakeNotification(o);
      created.push(n);
      return n;
    },
    getWindow: () => win,
    enabled: () => enabled,
    sendOpen: (r) => opened.push(r),
  });

beforeEach(() => {
  created = [];
  opened = [];
  enabled = true;
  supported = true;
  const calls: string[] = [];
  win = {
    calls,
    focused: false,
    minimized: true,
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
    isFocused() {
      return this.focused;
    },
    isMinimized() {
      return this.minimized;
    },
    restore: () => void calls.push('restore'),
    show: () => void calls.push('show'),
    focus: () => void calls.push('focus'),
  };
});

const text = { title: 'Claude needs you', body: 'api · Alpha' };
const ref = { projectId: 'p1', agentId: 'a1' };

describe('main-process need notification', () => {
  it('shows the given text (silent false) when enabled and the window is not focused', () => {
    expect(make().show(ref, text)).toBe(true);
    expect(created).toHaveLength(1);
    expect(created[0]!.options).toEqual({ ...text, silent: false });
    expect(created[0]!.shown).toBe(1);
  });

  it('shows even with no window at all (hidden to tray / closed)', () => {
    win = null;
    expect(make().show(ref, text)).toBe(true);
  });

  it('re-checks the setting in main: off shows nothing', () => {
    enabled = false;
    expect(make().show(ref, text)).toBe(false);
    expect(created).toEqual([]);
  });

  it('shows nothing when the platform has no notifications or the window is focused', () => {
    supported = false;
    expect(make().show(ref, text)).toBe(false);
    supported = true;
    win!.focused = true;
    expect(make().show(ref, text)).toBe(false);
    expect(created).toEqual([]);
  });

  it('clips over-long text and replaces an earlier notification of the same tab', () => {
    const n = make();
    n.show(ref, { title: 't'.repeat(500), body: 'b'.repeat(900) });
    expect(created[0]!.options.title.length).toBeLessThanOrEqual(120);
    expect(created[0]!.options.body.length).toBeLessThanOrEqual(300);
    n.show(ref, text);
    expect(created[0]!.closed).toBe(1);
    n.show({ projectId: 'p1', agentId: 'a2' }, text);
    expect(created[1]!.closed).toBe(0);
  });

  it('a click restores, shows and focuses the window, then names the tab to the renderer', () => {
    make().show(ref, text);
    created[0]!.handlers['click']!();
    expect(win!.calls).toEqual(['restore', 'show', 'focus']);
    expect(opened).toEqual([ref]);
  });

  it('a click with the window gone still reaches the renderer path without throwing', () => {
    make().show(ref, text);
    win = null;
    expect(() => created[0]!.handlers['click']!()).not.toThrow();
    expect(opened).toEqual([ref]);
  });

  it('dispose closes what is still showing, not what was clicked or closed', () => {
    const n = make();
    n.show(ref, text);
    n.show({ projectId: 'p1', agentId: 'a2' }, text);
    created[0]!.handlers['close']!();
    n.dispose();
    expect(created[0]!.closed).toBe(0);
    expect(created[1]!.closed).toBe(1);
  });
});

describe('the live map does not keep a notification for a tab that is gone', () => {
  const other = { projectId: 'p2', agentId: 'a1' };

  it('forget closes and drops one tab\'s notification, and a later dispose does not close it again', () => {
    const n = make();
    n.show(ref, text);
    n.show(other, text);
    n.forget(ref);
    expect(created[0]!.closed).toBe(1);
    n.dispose();
    expect(created[0]!.closed).toBe(1);
    expect(created[1]!.closed).toBe(1);
    n.forget({ projectId: 'nope', agentId: 'x' }); // unknown: no throw
  });

  it('forgetProject closes every notification of that project only', () => {
    const n = make();
    n.show(ref, text);
    n.show({ projectId: 'p1', agentId: 'a2' }, text);
    n.show(other, text);
    n.forgetProject('p1');
    expect(created.map((c) => c.closed)).toEqual([1, 1, 0]);
    n.dispose();
    expect(created.map((c) => c.closed)).toEqual([1, 1, 1]);
  });

  it('forgetProject for ONE presence closes only the notifications of the agents on that host', () => {
    const n = make();
    n.show(ref, text);
    n.show({ projectId: 'p1', agentId: 'a2' }, text);
    n.show(other, text);
    // `a2` runs on the host whose presence went; the project's other agent is still known.
    n.forgetProject('p1', (agentId) => agentId === 'a2');
    expect(created.map((c) => c.closed)).toEqual([0, 1, 0]);
    n.dispose();
  });

  it('an ended or removed session on the status feed drops its notification; running and needs-you keep it', () => {
    const n = make();
    const pushed: unknown[] = [];
    const sink = forgetOnEnd(n, (p) => void pushed.push(p));
    n.show(ref, text);
    const att = (state: 'needs-you' | 'running' | 'ended') => ({ state, pending: 0, title: null, rev: 1, link: 'attached' as const });
    sink({ ...ref, attention: att('needs-you') });
    sink({ ...ref, attention: att('running') });
    expect(created[0]!.closed).toBe(0);
    sink({ ...ref, attention: att('ended') });
    expect(created[0]!.closed).toBe(1);
    n.show(ref, text);
    sink({ ...ref, attention: null });
    expect(created[1]!.closed).toBe(1);
    // Every push still reaches the renderer.
    expect(pushed).toHaveLength(4);
  });
});

