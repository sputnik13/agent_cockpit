/**
 * Registry of the mounted unified workspace's tab cycling, keyed by project. The
 * terminal backends' own shortcut handlers (control-mode ⌘⇧[ / ⌘⇧], the byobu prefix
 * n/p, the mux window.move) delegate here so cycling follows the UNIFIED strip order
 * (terminal and agent tabs) instead of the backend's windows only. With no entry
 * (workspace not mounted) `cycleUnifiedTab` returns false and the backend cycles its own.
 */
import type { HarnessId } from '@shared/agent/types';

type Cycle = (dir: -1 | 1) => void;
const byProject = new Map<string, Cycle>();

export function registerUnifiedTabNav(projectId: string, cycle: Cycle): () => void {
  byProject.set(projectId, cycle);
  return () => {
    if (byProject.get(projectId) === cycle) byProject.delete(projectId);
  };
}

/** True when the unified workspace handled the cycle. */
export function cycleUnifiedTab(projectId: string | null | undefined, dir: -1 | 1): boolean {
  const cycle = projectId ? byProject.get(projectId) : undefined;
  if (!cycle) return false;
  cycle(dir);
  return true;
}

/**
 * Same for creating a terminal tab: the backends' own new-tab shortcuts (control-mode and mux
 * primary+T) delegate here so the tab opens in the launching tab's directory and is selected
 * through the strip. With no entry (workspace not mounted) `createUnifiedTerminal` returns
 * false and the backend creates its own, as before.
 */
const createByProject = new Map<string, () => void>();

export function registerUnifiedCreate(projectId: string, create: () => void): () => void {
  createByProject.set(projectId, create);
  return () => {
    if (createByProject.get(projectId) === create) createByProject.delete(projectId);
  };
}

/** True when the unified workspace handled the new-terminal shortcut. */
export function createUnifiedTerminal(projectId: string | null | undefined): boolean {
  const create = projectId ? createByProject.get(projectId) : undefined;
  if (!create) return false;
  create();
  return true;
}

/**
 * Closing a harness terminal from a backend shortcut (mux ⌘W): the workspace owns the confirmation a harness tab
 * asks for, so it registers a handler that takes the backend window id and returns true when it handled the
 * close (only for a window that holds a harness session; any other close stays with the backend).
 */
const closeByProject = new Map<string, (windowId: string) => boolean>();

export function registerUnifiedClose(projectId: string, close: (windowId: string) => boolean): () => void {
  closeByProject.set(projectId, close);
  return () => {
    if (closeByProject.get(projectId) === close) closeByProject.delete(projectId);
  };
}

export function closeUnifiedHarnessTerminal(projectId: string | null | undefined, windowId: string): boolean {
  const close = projectId ? closeByProject.get(projectId) : undefined;
  return close ? close(windowId) : false;
}

/** How a select moves focus into the body it shows. */
export interface UnifiedSelectOptions {
  /**
   * A jump to an agent window that needs the user: focus its waiting request card, not the composer. It travels
   * with this one select only, so a later ordinary selection of the tab focuses the composer as usual.
   */
  focusRequest?: boolean;
}

/**
 * Selecting a tab from outside the strip (the attention jump, a notification click): the
 * mounted workspace registers the SAME path a click uses (`selectAndFocus`: select the tab,
 * then move keyboard focus into its body) plus read access to the strip's order and active
 * tab. Nothing here touches any other dock panel. With no entry (the terminal group is not
 * mounted, e.g. its panel was closed) the callers report "unavailable" and change nothing;
 * a request for a project whose workspace has not mounted yet is held and delivered once
 * it registers (a notification click switches project first).
 */
export interface UnifiedSelectHandle {
  /** Select the tab and focus its body: exactly what a click on the strip does. */
  select: (tabId: string, opts?: UnifiedSelectOptions) => void;
  /** Tab ids in strip order. */
  order: () => string[];
  activeId: () => string | null;
  /** The strip's tabs as shown now (Go to lists them by name); absent from an older registration. */
  tabs?: () => readonly UnifiedTabSummary[];
}

/** What Go to (⇧⌘P) reads of a shown strip tab. */
export interface UnifiedTabSummary {
  id: string;
  label: string;
  type: 'terminal' | 'agent';
  harness?: HarnessId | null;
  pending?: boolean;
  offline?: true;
  host?: { hostId: string };
}

const selectByProject = new Map<string, UnifiedSelectHandle>();
interface HeldSelect {
  tabId: string;
  expires: number;
  opts?: UnifiedSelectOptions;
  /** Told once when the request expires undelivered (never when it is delivered, replaced or cleared). */
  onExpired?: () => void;
  timer?: ReturnType<typeof setTimeout>;
}
const pendingSelect = new Map<string, HeldSelect>();

/** Hold `entry` in `map` under `projectId`, replacing (silently) what was held; arms its expiry when it has a teller. */
function hold<T extends { expires: number; onExpired?: () => void; timer?: ReturnType<typeof setTimeout> }>(
  map: Map<string, T>,
  projectId: string,
  entry: T,
): void {
  const prev = map.get(projectId);
  if (prev?.timer) clearTimeout(prev.timer);
  map.set(projectId, entry);
  if (entry.onExpired && Number.isFinite(entry.expires)) {
    entry.timer = setTimeout(() => {
      if (map.get(projectId) !== entry) return;
      map.delete(projectId);
      entry.onExpired?.();
    }, Math.max(0, entry.expires - Date.now()));
  }
}

/** Take what is held for `projectId` (delivered, cleared or replaced): its expiry no longer fires. */
function release<T extends { timer?: ReturnType<typeof setTimeout> }>(map: Map<string, T>, projectId: string): void {
  const prev = map.get(projectId);
  if (prev?.timer) clearTimeout(prev.timer);
  map.delete(projectId);
}

/** Drop a project's held request (activation failed, the project was removed). */
export function clearUnifiedSelect(projectId: string): void {
  release(pendingSelect, projectId);
}

export function registerUnifiedSelect(projectId: string, handle: UnifiedSelectHandle): () => void {
  selectByProject.set(projectId, handle);
  flushUnifiedSelect(projectId);
  return () => {
    if (selectByProject.get(projectId) === handle) selectByProject.delete(projectId);
  };
}

/**
 * Deliver a held request once the strip lists its tab. The workspace calls this whenever its
 * tabs change; a request whose tab never appears stays held until it is replaced by the next one,
 * cleared, or past its expiry (a held request must not select a tab long after the click).
 */
export function flushUnifiedSelect(projectId: string): void {
  const handle = selectByProject.get(projectId);
  const waiting = pendingSelect.get(projectId);
  if (waiting && waiting.expires <= Date.now()) {
    release(pendingSelect, projectId);
    waiting.onExpired?.();
    return;
  }
  if (!handle || !waiting || !handle.order().includes(waiting.tabId)) return;
  release(pendingSelect, projectId);
  if (waiting.opts) handle.select(waiting.tabId, waiting.opts);
  else handle.select(waiting.tabId);
}

export function unifiedSelectHandle(projectId: string | null | undefined): UnifiedSelectHandle | null {
  return (projectId ? selectByProject.get(projectId) : undefined) ?? null;
}

/**
 * Select now when the project's workspace is mounted and lists the tab, else when it does, for at
 * most `ttlMs` (default: no expiry). `onExpired` is told when the tab never showed in that time.
 */
export function requestUnifiedSelect(
  projectId: string,
  tabId: string,
  ttlMs = Infinity,
  opts?: UnifiedSelectOptions,
  onExpired?: () => void,
): void {
  hold(pendingSelect, projectId, { tabId, expires: Date.now() + ttlMs, ...(opts ? { opts } : {}), ...(onExpired ? { onExpired } : {}) });
  flushUnifiedSelect(projectId);
}

/**
 * Opening a new tab in a project from outside its strip (a refused move's "Open a new terminal there"): the mounted
 * workspace registers its own create (`createTab`: a terminal, or a session of a harness, in the launching tab's
 * directory). A request for a project whose workspace has not mounted yet (the action switches project first) is
 * held until it registers, for at most `ttlMs`.
 */
export type UnifiedNewTabKind = 'terminal' | HarnessId;
const newTabByProject = new Map<string, (kind: UnifiedNewTabKind) => void>();
const pendingNewTab = new Map<
  string,
  { kind: UnifiedNewTabKind; expires: number; onExpired?: () => void; timer?: ReturnType<typeof setTimeout> }
>();

function flushUnifiedNewTab(projectId: string): void {
  const create = newTabByProject.get(projectId);
  const waiting = pendingNewTab.get(projectId);
  if (!waiting) return;
  if (waiting.expires <= Date.now()) {
    release(pendingNewTab, projectId);
    waiting.onExpired?.();
    return;
  }
  if (!create) return;
  release(pendingNewTab, projectId);
  create(waiting.kind);
}

export function registerUnifiedNewTab(projectId: string, create: (kind: UnifiedNewTabKind) => void): () => void {
  newTabByProject.set(projectId, create);
  flushUnifiedNewTab(projectId);
  return () => {
    if (newTabByProject.get(projectId) === create) newTabByProject.delete(projectId);
  };
}

/** `onExpired` is told when the project's workspace never took the request in `ttlMs` (it is then dropped). */
export function requestUnifiedNewTab(projectId: string, kind: UnifiedNewTabKind, ttlMs = 10_000, onExpired?: () => void): void {
  hold(pendingNewTab, projectId, { kind, expires: Date.now() + ttlMs, ...(onExpired ? { onExpired } : {}) });
  flushUnifiedNewTab(projectId);
}

/** Test-only. */
export function resetUnifiedSelectForTest(): void {
  selectByProject.clear();
  for (const id of [...pendingSelect.keys()]) release(pendingSelect, id);
  newTabByProject.clear();
  for (const id of [...pendingNewTab.keys()]) release(pendingNewTab, id);
}
