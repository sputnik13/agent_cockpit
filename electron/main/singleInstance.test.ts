import { describe, expect, it, vi } from 'vitest';
import {
  abandonStartup,
  claimSingleInstance,
  focusExistingWindow,
  type FocusableWindow,
  type SingleInstanceApp,
} from './singleInstance';

function fakeApp(locked: boolean): SingleInstanceApp & { handlers: Map<string, () => void>; quit: ReturnType<typeof vi.fn> } {
  const handlers = new Map<string, () => void>();
  return {
    handlers,
    requestSingleInstanceLock: () => locked,
    getPath: () => '/profiles/agent-cockpit',
    on: (event, listener) => handlers.set(event, listener),
    quit: vi.fn(),
  };
}

function fakeWindow(over: Partial<FocusableWindow> = {}): FocusableWindow & Record<'restore' | 'show' | 'focus', ReturnType<typeof vi.fn>> {
  return {
    isDestroyed: () => false,
    isMinimized: () => false,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    ...over,
  } as FocusableWindow & Record<'restore' | 'show' | 'focus', ReturnType<typeof vi.fn>>;
}

describe('claimSingleInstance', () => {
  it('a second instance on the same profile quits, logs why, and wires nothing', () => {
    const app = fakeApp(false);
    const log = vi.fn();
    expect(claimSingleInstance(app, { mainWindow: () => null, log })).toBe(false);
    expect(app.quit).toHaveBeenCalledTimes(1);
    expect(app.handlers.size).toBe(0);
    expect(log).toHaveBeenCalledWith('info', expect.stringContaining('/profiles/agent-cockpit'));
  });

  it('the first instance keeps running and focuses its window when a later launch hands over', () => {
    const app = fakeApp(true);
    const win = fakeWindow({ isMinimized: () => true });
    expect(claimSingleInstance(app, { mainWindow: () => win, log: vi.fn() })).toBe(true);
    expect(app.quit).not.toHaveBeenCalled();
    app.handlers.get('second-instance')!();
    expect(win.restore).toHaveBeenCalled();
    expect(win.show).toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalled();
  });
});

describe('focusExistingWindow (the second-instance handler)', () => {
  it('is safe with no window, a destroyed one, or one that throws', () => {
    const log = vi.fn();
    expect(() => focusExistingWindow({ mainWindow: () => null, log })).not.toThrow();
    const gone = fakeWindow({ isDestroyed: () => true });
    focusExistingWindow({ mainWindow: () => gone, log });
    expect(gone.focus).not.toHaveBeenCalled();
    const broken = fakeWindow({
      isMinimized: () => {
        throw new Error('object has been destroyed');
      },
    });
    expect(() => focusExistingWindow({ mainWindow: () => broken, log })).not.toThrow();
    expect(log).toHaveBeenLastCalledWith('warn', expect.stringContaining('object has been destroyed'));
  });
});

describe('abandonStartup', () => {
  it('a lock holder whose startup threw logs why, releases the profile and quits', () => {
    const calls: string[] = [];
    const app = {
      releaseSingleInstanceLock: vi.fn(() => calls.push('release')),
      quit: vi.fn(() => calls.push('quit')),
    };
    const log = vi.fn();
    abandonStartup(app, new Error('store.db is locked'), log);
    expect(calls).toEqual(['release', 'quit']);
    expect(log).toHaveBeenCalledWith('error', expect.stringContaining('store.db is locked'));
  });

  it('still quits when releasing the lock throws', () => {
    const app = {
      releaseSingleInstanceLock: vi.fn(() => {
        throw new Error('not held');
      }),
      quit: vi.fn(),
    };
    const log = vi.fn();
    abandonStartup(app, 'boom', log);
    expect(app.quit).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('error', expect.stringContaining('not held'));
  });
});
