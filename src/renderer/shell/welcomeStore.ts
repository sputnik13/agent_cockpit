import { create } from 'zustand';
import type { SetupCheckResult } from '@shared/setupCheck';
import { ipcErrorText } from '../providerClient/ipcError';

/**
 * First run (docs/design/ui-ux-revamp.md, "First run"): whether the welcome was hidden, and the last setup
 * check. The welcome shows only while main reports no projects and the user has not hidden it.
 *
 * Hiding it is remembered in renderer storage under its own key, written only when the user hides it and
 * removed when they show it again. It is a new key: no existing key or default changes, and an older build
 * never reads it (it shows its own one-line hint instead).
 */
export const WELCOME_DISMISSED_KEY = 'agent-cockpit:welcome-dismissed';

function readDismissed(): boolean {
  try {
    return globalThis.localStorage?.getItem(WELCOME_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

export type SetupCheckLoad = 'idle' | 'checking' | 'ready' | 'error';

interface WelcomeState {
  dismissed: boolean;
  /** Hide the welcome (remembered). */
  dismiss: () => void;
  /** Show it again (forgets the choice). */
  restore: () => void;
  setup: SetupCheckResult | null;
  setupLoad: SetupCheckLoad;
  setupError: string | null;
  /** Run the setup check in main. A result on screen stays while it runs again. */
  check: () => Promise<void>;
}

let seq = 0;

export const useWelcomeStore = create<WelcomeState>((set) => ({
  dismissed: readDismissed(),
  dismiss: () => {
    try {
      globalThis.localStorage?.setItem(WELCOME_DISMISSED_KEY, '1');
    } catch {
      /* storage unavailable: hidden for this window only */
    }
    set({ dismissed: true });
  },
  restore: () => {
    try {
      globalThis.localStorage?.removeItem(WELCOME_DISMISSED_KEY);
    } catch {
      /* storage unavailable */
    }
    set({ dismissed: false });
  },
  setup: null,
  setupLoad: 'idle',
  setupError: null,
  check: async () => {
    const mine = ++seq;
    set({ setupLoad: 'checking', setupError: null });
    try {
      if (typeof window.api?.setup?.check !== 'function') throw new Error('this window cannot run the setup check');
      const setup = await window.api.setup.check();
      if (mine === seq) set({ setup, setupLoad: 'ready' });
    } catch (err) {
      if (mine === seq) set({ setupLoad: 'error', setupError: ipcErrorText(err) });
    }
  },
}));

/** Re-read the remembered choice (tests, and a storage change). */
export function resetWelcomeForTest(): void {
  seq = 0;
  useWelcomeStore.setState({ dismissed: readDismissed(), setup: null, setupLoad: 'idle', setupError: null });
}

/** The welcome is the body of the window: main listed no projects, and the user has not hidden it. */
export function shouldShowWelcome(loaded: boolean, projectCount: number, dismissed: boolean): boolean {
  return loaded && projectCount === 0 && !dismissed;
}
