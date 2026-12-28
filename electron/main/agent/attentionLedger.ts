/**
 * The attention inbox's ledger (docs/ARCHITECTURE.md "Attention Inbox";
 * docs/design/ui-host-project-model.md "Attention inbox"). Main-only: it reads the per-session attention feed
 * main already publishes (`evt:agent-status`), and nothing in the helper or the broker changes for it.
 *
 *  - A **need** exists exactly while a session's state is `needs-you`. It is never dismissed; it leaves when the
 *    session stops needing the user (answered, ended, closed, its project disconnected). While main only knows the
 *    session is reconnecting (`unknown` with link `connecting`) the need is held for `holdMs`, as the renderer's
 *    tab marks hold it, so the inbox and the tabs do not blink on a flap.
 *  - A **finished** event is recorded when a session goes from `running` to `idle`.
 *  - A **problem** is recorded when the helper says a session that was up (running, idle or needing the user) ended
 *    (`sessionEnded`: the harness exited, or the helper no longer has it) without main having stopped it
 *    (`expectEnd`: a close, a restart, a Pi tool-level change), or when a remembered session could not be started
 *    again (`startFailed`). An `ended` status alone is never a problem: a lost channel ends the view too while the
 *    session lives on, and main attaches again.
 *  - No event is recorded for the visible, focused window (the renderer says which agent tab of which project is
 *    on screen; main reads the window's focus). Events are cleared by visiting the window, by Dismiss and by
 *    Clear finished. One problem and one finished item at most per window: a newer one replaces the older.
 *  - Nothing is persisted: events do not survive an app restart (needs are derived again on connect).
 *
 * Keys are `(projectId, agentId)`, as the feed's (the proposal's step 4 re-addresses them to the host).
 */
import type { AgentAttention, AgentAttentionState, AgentStatusPush } from '@shared/agent/attention';
import type { InboxItem, InboxKind, InboxReason, InboxSnapshot, InboxUncovered } from '@shared/agent/inbox';
import type { HarnessId } from '@shared/agent/types';

export interface LedgerRef {
  projectId: string;
  agentId: string;
}

export interface AttentionLedgerDeps {
  now?: () => number;
  /** Whether the app window has keyboard focus right now. */
  isWindowFocused: () => boolean;
  /** What main remembers of a session: its harness and its tab's name. */
  describe?: (ref: LedgerRef) => { harness: HarnessId | null; name: string | null; host?: string | null } | null;
  /** The projects with remembered agent tabs that are not connected (their agents are not covered). */
  coverage?: () => InboxUncovered[];
  /** Told every change (the IPC layer forwards it as `evt:attention`). */
  publish?: (snapshot: InboxSnapshot) => void;
  /** How long a need is kept while its session only reconnects. */
  holdMs?: number;
  /** How long a close or a stop main was asked for excuses the end that follows it. */
  expectEndMs?: number;
}

/** The renderer's tab marks hold a busy status for as long (`UNKNOWN_HOLD_MS`). */
export const LEDGER_HOLD_MS = 30_000;
const EXPECT_END_MS = 30_000;
/** States after which an `ended` is the end of a session that was up. */
const UP: ReadonlySet<AgentAttentionState> = new Set(['running', 'idle', 'needs-you']);

const keyOf = (ref: LedgerRef): string => `${ref.projectId} ${ref.agentId}`;

export class AttentionLedger {
  private readonly items = new Map<string, InboxItem>();
  /** The last KNOWN state per session (`unknown` never replaces it): what a transition is measured from. */
  private readonly last = new Map<string, AgentAttentionState>();
  private readonly holds = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly expected = new Map<string, number>();
  /** Sessions seen up (running, idle, needing the user) since they last ended or their project disconnected. */
  private readonly upSeen = new Set<string>();
  /** The last state pushed per session, `unknown` included: tells a session coming up from one already up. */
  private readonly lastPushed = new Map<string, AgentAttentionState>();
  private visible: LedgerRef | null = null;
  private rev = 0;
  private seq = 0;
  private coverageJson = '[]';
  private uncovered: InboxUncovered[] = [];

  private publisher: ((snapshot: InboxSnapshot) => void) | null;

  constructor(private readonly deps: AttentionLedgerDeps) {
    this.publisher = deps.publish ?? null;
  }

  /** Install the one forwarder of every change (the IPC layer's `evt:attention`). */
  setPublisher(publish: (snapshot: InboxSnapshot) => void): void {
    this.publisher = publish;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Fold one status of the feed (a push or a snapshot entry); `attention` null means the session was closed. */
  apply(push: AgentStatusPush): void {
    const ref = { projectId: push.projectId, agentId: push.agentId };
    const k = keyOf(ref);
    const next = push.attention;
    if (!next) {
      this.release(k);
      this.last.delete(k);
      this.expected.delete(k);
      this.upSeen.delete(k);
      this.lastPushed.delete(k);
      if (this.removeWhere((i) => keyOf(i) === k)) this.emit();
      return;
    }
    let changed = false;
    const pushedBefore = this.lastPushed.get(k);
    this.lastPushed.set(k, next.state);
    // A session that comes up (again) is a new run: an end announced for the run before it is spent.
    if (UP.has(next.state) && !(pushedBefore !== undefined && UP.has(pushedBefore))) this.expected.delete(k);
    if (next.state === 'unknown') {
      // Not known yet: keep a waiting need for a while when only the link is down, never record an event.
      if (this.needOf(k) && next.link === 'connecting' && !next.restoring) {
        if (!this.holds.has(k)) {
          const timer = setTimeout(() => {
            this.holds.delete(k);
            if (this.items.delete(`need:${k}`)) this.emit();
          }, this.deps.holdMs ?? LEDGER_HOLD_MS);
          (timer as { unref?: () => void }).unref?.();
          this.holds.set(k, timer);
        }
      } else {
        this.release(k);
        changed = this.items.delete(`need:${k}`);
      }
      if (changed) this.emit();
      return;
    }
    this.release(k);
    const prev = this.last.get(k);
    this.last.set(k, next.state);
    if (UP.has(next.state)) this.upSeen.add(k);
    if (next.state === 'needs-you') {
      changed = this.upsertNeed(ref, next);
    } else {
      changed = this.items.delete(`need:${k}`);
      if (prev === 'running' && next.state === 'idle') {
        changed = this.record(ref, 'finished', 'finished', null) || changed;
      }
      // An `ended` here may be a lost channel (main attaches again): only the helper's answer (`sessionEnded`) is a
      // problem.
    }
    if (changed) this.emit();
  }

  /**
   * The helper says this session ended (the harness exited, or the helper no longer has it). A problem when the
   * session was seen up and main did not stop it itself.
   */
  sessionEnded(ref: LedgerRef, why: string): void {
    const k = keyOf(ref);
    const wasUp = this.upSeen.delete(k);
    const expected = this.takeExpected(k);
    if (!wasUp || expected) return;
    if (this.record(ref, 'problem', 'stopped', why)) this.emit();
  }

  /** A close or a stop of this session was asked for: the end that follows is not a problem. */
  expectEnd(ref: LedgerRef): void {
    this.expected.set(keyOf(ref), this.now() + (this.deps.expectEndMs ?? EXPECT_END_MS));
  }

  /** The close or stop announced with `expectEnd` did not happen. */
  cancelExpectEnd(ref: LedgerRef): void {
    this.expected.delete(keyOf(ref));
  }

  /** A remembered session could not be started again. */
  startFailed(ref: LedgerRef, reason: string): void {
    if (this.record(ref, 'problem', 'failed-to-start', reason)) this.emit();
  }

  /**
   * Which agent tab is on screen (the active tab of the active project), or null for none. Visiting a window
   * clears its events when the app window has focus.
   */
  setVisible(ref: LedgerRef | null): void {
    this.visible = ref ? { projectId: ref.projectId, agentId: ref.agentId } : null;
    this.visit();
  }

  /** The app window gained focus: the window on screen is being looked at now. */
  windowFocused(): void {
    this.visit();
  }

  /** Dismiss a problem or a finished item. A need cannot be dismissed: false, and nothing changes. */
  dismiss(id: string): boolean {
    const item = this.items.get(id);
    if (!item || item.kind === 'need') return false;
    this.items.delete(id);
    this.emit();
    return true;
  }

  /** Remove every finished item, or only one project's. */
  clearFinished(projectId?: string | null): void {
    if (this.removeWhere((i) => i.kind === 'finished' && (!projectId || i.projectId === projectId))) this.emit();
  }

  /** The inbox was opened: every problem and finished item is seen (nothing is removed). */
  markSeen(): void {
    let changed = false;
    for (const [id, item] of this.items) {
      if (!item.seen) {
        this.items.set(id, { ...item, seen: true });
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  /**
   * The project disconnected (or its session was evicted): what its sessions need is no longer known, so its needs
   * leave (the coverage line names it instead). Its problems and finished items stay: they happened. `only`: just
   * the agents it accepts (the project's agents on the one host whose presence went; its others are still known).
   */
  dropNeeds(projectId: string, only?: (agentId: string) => boolean): void {
    const prefix = `${projectId} `;
    const mine = (k: string): boolean => k.startsWith(prefix) && (!only || only(k.slice(prefix.length)));
    for (const k of [...this.holds.keys()]) if (mine(k)) this.release(k);
    for (const k of [...this.last.keys()]) if (mine(k)) this.last.delete(k);
    for (const k of [...this.upSeen]) if (mine(k)) this.upSeen.delete(k);
    for (const k of [...this.lastPushed.keys()]) if (mine(k)) this.lastPushed.delete(k);
    const changed = this.removeWhere((i) => i.kind === 'need' && i.projectId === projectId && (!only || only(i.agentId)));
    this.refresh(changed);
  }

  /** The project was removed: everything of it goes. */
  removeProject(projectId: string): void {
    for (const k of [...this.holds.keys()]) if (k.startsWith(`${projectId} `)) this.release(k);
    for (const k of [...this.last.keys()]) if (k.startsWith(`${projectId} `)) this.last.delete(k);
    for (const k of [...this.expected.keys()]) if (k.startsWith(`${projectId} `)) this.expected.delete(k);
    for (const k of [...this.upSeen]) if (k.startsWith(`${projectId} `)) this.upSeen.delete(k);
    for (const k of [...this.lastPushed.keys()]) if (k.startsWith(`${projectId} `)) this.lastPushed.delete(k);
    if (this.visible?.projectId === projectId) this.visible = null;
    const changed = this.removeWhere((i) => i.projectId === projectId);
    this.refresh(changed);
  }

  /** Read the coverage again (a project connected, disconnected, was added or removed) and publish on a change. */
  refresh(force = false): void {
    const uncovered = this.readCoverage();
    const json = JSON.stringify(uncovered);
    if (json !== this.coverageJson) {
      this.coverageJson = json;
      this.uncovered = uncovered;
      force = true;
    }
    if (force) this.emit(false);
  }

  snapshot(): InboxSnapshot {
    return { rev: this.rev, items: [...this.items.values()], uncovered: this.uncovered };
  }

  dispose(): void {
    for (const t of this.holds.values()) clearTimeout(t);
    this.holds.clear();
  }

  // ---- internals ----

  private readCoverage(): InboxUncovered[] {
    try {
      return this.deps.coverage?.() ?? [];
    } catch {
      return this.uncovered;
    }
  }

  private needOf(k: string): InboxItem | undefined {
    return this.items.get(`need:${k}`);
  }

  private release(k: string): void {
    const t = this.holds.get(k);
    if (t) clearTimeout(t);
    this.holds.delete(k);
  }

  private takeExpected(k: string): boolean {
    const until = this.expected.get(k);
    this.expected.delete(k);
    return until !== undefined && until >= this.now();
  }

  private isLookedAt(ref: LedgerRef): boolean {
    const v = this.visible;
    return !!v && v.projectId === ref.projectId && v.agentId === ref.agentId && this.deps.isWindowFocused();
  }

  private visit(): void {
    const v = this.visible;
    if (!v || !this.deps.isWindowFocused()) return;
    const k = keyOf(v);
    if (this.removeWhere((i) => i.kind !== 'need' && keyOf(i) === k)) this.emit();
  }

  private describe(ref: LedgerRef): { harness: HarnessId | null; name: string | null; host?: string | null } {
    try {
      return this.deps.describe?.(ref) ?? { harness: null, name: null };
    } catch {
      return { harness: null, name: null };
    }
  }

  private upsertNeed(ref: LedgerRef, a: AgentAttention): boolean {
    const id = `need:${keyOf(ref)}`;
    const cur = this.items.get(id);
    const reason: InboxReason = a.waiting ?? cur?.reason ?? 'approval';
    if (cur && cur.title === a.title && cur.pending === a.pending && cur.reason === reason) return false;
    const who = cur ? { harness: cur.harness, name: cur.name, host: cur.host ?? null } : this.describe(ref);
    this.items.set(id, {
      id,
      kind: 'need',
      reason,
      projectId: ref.projectId,
      agentId: ref.agentId,
      harness: who.harness,
      name: who.name,
      host: who.host ?? null,
      title: a.title,
      pending: a.pending,
      since: cur?.since ?? this.now(),
      seen: true,
    });
    return true;
  }

  /** Record an event unless its window is being looked at; it replaces an older one of the same kind. */
  private record(ref: LedgerRef, kind: Exclude<InboxKind, 'need'>, reason: InboxReason, title: string | null): boolean {
    if (this.isLookedAt(ref)) return false;
    const k = keyOf(ref);
    this.removeWhere((i) => i.kind === kind && keyOf(i) === k);
    const id = `${kind}:${(this.seq += 1)}`;
    this.items.set(id, {
      id,
      kind,
      reason,
      projectId: ref.projectId,
      agentId: ref.agentId,
      ...this.describe(ref),
      title,
      pending: 0,
      since: this.now(),
      seen: false,
    });
    return true;
  }

  private removeWhere(pred: (i: InboxItem) => boolean): boolean {
    let changed = false;
    for (const [id, item] of [...this.items]) {
      if (pred(item)) {
        this.items.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  private emit(readCoverage = true): void {
    if (readCoverage) {
      const uncovered = this.readCoverage();
      const json = JSON.stringify(uncovered);
      if (json !== this.coverageJson) {
        this.coverageJson = json;
        this.uncovered = uncovered;
      }
    }
    this.rev += 1;
    this.publisher?.(this.snapshot());
  }
}
