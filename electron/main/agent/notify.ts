/**
 * The optional OS notification for a new agent need (docs/design/unified-tabs.md
 * "Attention, jump and notification"). Raised from MAIN with Electron's `Notification` (no web permission
 * involved, so `security.ts`'s deny-by-default handler is irrelevant) so it works while the
 * window is hidden or minimized, where a renderer notification may be throttled or blocked.
 *
 * The renderer decides "this is a new need" and names the tab; main re-checks the setting
 * (default off) and the platform, and ignores the request when the window is already focused.
 * A click restores, shows and focuses the window and tells the renderer which tab to select.
 * The platform parts are injected so tests never touch a real Notification.
 */
import type { AgentStatusPush } from '@shared/agent/attention';
import type { AgentPaneRef } from '@shared/ipc/channels';

export interface NotificationLike {
  show: () => void;
  close: () => void;
  on: (event: 'click' | 'close', listener: () => void) => unknown;
}

export interface NotifyWindow {
  isDestroyed: () => boolean;
  isFocused: () => boolean;
  isMinimized: () => boolean;
  restore: () => void;
  show: () => void;
  focus: () => void;
}

export interface NeedNotifierDeps {
  isSupported: () => boolean;
  create: (options: { title: string; body: string; silent: boolean }) => NotificationLike;
  getWindow: () => NotifyWindow | null;
  /** The current `agentNotify` setting, read at the moment of each request. */
  enabled: () => boolean;
  /** Tell the renderer which tab a clicked notification names. */
  sendOpen: (ref: AgentPaneRef) => void;
}

export interface NeedNotifier {
  /** Raise the notification; false when it was not shown (setting off, unsupported, window focused). */
  show: (ref: AgentPaneRef, text: { title: string; body: string }) => boolean;
  /** Close and drop one tab's notification (its session ended or was closed). */
  forget: (ref: AgentPaneRef) => void;
  /**
   * Close and drop every notification of a project (it disconnected or was removed). `only`: just the agents it
   * accepts (the project's agents on the one host whose presence went).
   */
  forgetProject: (projectId: string, only?: (agentId: string) => boolean) => void;
  /** Close every notification still showing. */
  dispose: () => void;
}

/**
 * Wrap the status feed's sink so an ended session or a removed one drops its notification (a clicked or
 * closed one already leaves the live map; one nobody touched would otherwise stay until the app quits).
 */
export function forgetOnEnd(
  notifier: Pick<NeedNotifier, 'forget'>,
  next: (push: AgentStatusPush) => void,
): (push: AgentStatusPush) => void {
  return (push) => {
    if (!push.attention || push.attention.state === 'ended') {
      notifier.forget({ projectId: push.projectId, agentId: push.agentId });
    }
    next(push);
  };
}

const TITLE_LIMIT = 120;
const BODY_LIMIT = 300;
const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

export function createNeedNotifier(deps: NeedNotifierDeps): NeedNotifier {
  // One live notification per tab (a newer one replaces it); the map also keeps each reachable
  // until it is clicked or closed, so it is not collected while showing.
  const live = new Map<string, NotificationLike>();
  return {
    show: (ref, text) => {
      if (!deps.enabled() || !deps.isSupported()) return false;
      const win = deps.getWindow();
      if (win && !win.isDestroyed() && win.isFocused()) return false;
      const key = `${ref.projectId} ${ref.agentId}`;
      live.get(key)?.close();
      const n = deps.create({ title: clip(text.title, TITLE_LIMIT), body: clip(text.body, BODY_LIMIT), silent: false });
      live.set(key, n);
      n.on('click', () => {
        if (live.get(key) === n) live.delete(key);
        const w = deps.getWindow();
        if (w && !w.isDestroyed()) {
          if (w.isMinimized()) w.restore();
          w.show();
          w.focus();
        }
        deps.sendOpen({ projectId: ref.projectId, agentId: ref.agentId });
      });
      n.on('close', () => {
        if (live.get(key) === n) live.delete(key);
      });
      n.show();
      return true;
    },
    forget: (ref) => {
      const key = `${ref.projectId} ${ref.agentId}`;
      const n = live.get(key);
      live.delete(key);
      n?.close();
    },
    forgetProject: (projectId, only) => {
      const prefix = `${projectId} `;
      for (const [key, n] of [...live]) {
        if (key.startsWith(prefix) && (!only || only(key.slice(prefix.length)))) {
          live.delete(key);
          n.close();
        }
      }
    },
    dispose: () => {
      for (const n of live.values()) n.close();
      live.clear();
    },
  };
}
