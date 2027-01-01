/**
 * A project remembers its agent sessions and starts them again when it connects
 * (docs/design/unified-tabs.md "Remembered sessions").
 *
 * The helper holds a session only while its broker runs: a broker with nothing attached and nothing happening ends
 * itself after its idle period, and one killed with its host is gone too. Until now the tab went with it, although
 * the harness still had the conversation. The app's own memory of the project's tabs (`resumeFacts.ts`, the `tab`
 * mark: harness, directory, the harness's session id, title) is what brings it back: on a project's connect, every
 * remembered tab whose broker is gone is started again under its OWN agent id, resuming the harness's session. The
 * agent id is what the strip's saved order, the user's name for the tab, the permission record and a mux pane are
 * keyed by, so all of them apply again without being copied. The helper learns nothing about tabs: it is asked what
 * it still runs and to start a session, as for any start.
 *
 * The memory is keyed by host underneath (`agentWindowFacts.ts`) and every tab is a window record. A project is
 * restored PER PRESENCE: its agents on the project folder's host on that presence's own connect, and its agents on any
 * other host it is present on (`hostId`) on THAT presence's connect, each with its own pass, marks and reasons, so one
 * host going or coming back never touches another host's sessions; nothing here removes a tab because a listing lacks it (an empty, failed or disconnected listing
 * removes nothing). A tab leaves only by its close or by the plan's `forget` (nothing can resume it, or another tab
 * shows its session), which also removes its record.
 *
 * {@link planRestore} decides, without side effects; {@link SessionRestorer} acts and is the manager's
 * {@link SessionMemory}. The pass runs in the BACKGROUND: nothing that lists, watches or lines up the project's agents
 * waits for it, so the tabs appear at once. A session whose start is planned or in flight is `restoring`
 * ({@link SessionRestorer.restoring}): the manager shows it as such (no Restart, no Close, no resume of its
 * harness session elsewhere) until its start settles, and then looks at it again (`recheck`), so its tab turns
 * running, or not running with the reason, through the usual status push.
 *
 *  - consent is enforced where it always is: the start goes through the manager with `consentedRoot`, so a directory
 *    that is not approved starts nothing and writes nothing; its tab comes back not running and asks;
 *  - nothing is sent to a harness (a resume replays its history and waits), and no tab is activated;
 *  - never a duplicate: a session the helper still runs is left alone (attached to as before), a harness session
 *    another running session already runs is not started a second time (one Codex app-server may write a thread), and
 *    two remembered tabs of one harness session start it once;
 *  - bounded: one pass per project connection (shared by every caller, a new connection's pass waits for the last
 *    one to settle); a start that fails leaves the tab not running with the reason (`halted`) and is not tried again
 *    by itself; so does a session whose harness had ended; and a session that was started again
 *    {@link MAX_AUTO_STARTS} times without ever coming up is left for the user to restart; a start refused only for
 *    now (a grok terminal tab holds the session, or the terminal tabs could not be read) is not a failed start: it
 *    writes nothing, the tab says why, and the next connect tries it again;
 *  - single-flight per agent id: from the moment a pass is asked for until that session's start settled, nothing
 *    else starts it (the manager refuses a Restart, a Close and a resume of the same harness session).
 */
import { CLAUDE_SDK_NAME, CLAUDE_SDK_REQUIRED, isClaudeSdkRequired } from '@shared/agent/claudeSdk';
import { HARNESS_LABELS, isConsentRequired, resumesWithoutTurn, type AgentHostInfo, type HarnessId } from '@shared/agent/types';
import { isHeldForNow, isStartInFlight, type ListedSession, type PaneRef, type RecalledSession, type SessionMemory } from './brokerManager';
import { conversedBefore, type RememberedSession, type ResumeFactsStore } from './resumeFacts';

/** Automatic starts of one session without it ever being seen up, after which it is left for the user. */
export const MAX_AUTO_STARTS = 3;
/** Why a session whose harness ended is not started again by itself. */
export const REASON_ENDED = 'its harness had ended';

export type RestoreStep = { agentId: string } & (
  | { kind: 'held' }
  /** The helper still lists a dead broker under this id and there is nothing to start it again from: as before. */
  | { kind: 'leave' }
  /** The entry goes: another session runs its harness session, or there is nothing to resume. */
  | { kind: 'forget'; why: 'superseded' | 'nothing-to-resume' }
  /** The tab comes back not running, with the reason. */
  | { kind: 'halted'; reason: string }
  | { kind: 'resume'; sessionId: string }
);

const sessionKey = (harness: HarnessId, sessionId: string, cwd: string, namespace?: string): string =>
  JSON.stringify([namespace, harness, sessionId, namespace && harness === 'pi' ? cwd : null]);

/**
 * What to do with each remembered tab of a project, given what its helper lists now. Pure.
 *
 * A harness session can be resumed when it has an id and, for Claude, a turn was seen in it (Claude names a session
 * before any turn, and resuming one that never had a turn finds no conversation); Codex resumes any real thread. A
 * tab with nothing to resume is forgotten quietly: a normal reopen would not bring it back either.
 */
export function planRestore(
  tabs: readonly RememberedSession[],
  listed: readonly ListedSession[],
  maxStarts: number = MAX_AUTO_STARTS,
  namespaceOf: (agentId: string) => string | undefined = () => undefined,
): RestoreStep[] {
  const byId = new Map(listed.map((l) => [l.agentId, l] as const));
  /** Harness sessions a running broker holds, or an earlier step starts. */
  const claimed = new Set<string>();
  for (const l of listed) {
    if (l.sessionId && l.live && !l.exited) claimed.add(sessionKey(l.harness, l.sessionId, l.root, namespaceOf(l.agentId)));
  }
  const steps: RestoreStep[] = [];
  for (const tab of tabs) {
    const { agentId } = tab;
    const own = byId.get(agentId);
    if (own?.live) {
      steps.push({ agentId, kind: 'held' });
      continue;
    }
    /** Without a start the entry goes, unless the helper still lists the id (its tab is the helper's to show). */
    const gone = (why: 'superseded' | 'nothing-to-resume'): RestoreStep => (own ? { agentId, kind: 'leave' } : { agentId, kind: 'forget', why });
    const resumable = tab.sessionId !== null && (resumesWithoutTurn(tab.harness) || tab.conversed === true);
    const namespace = namespaceOf(agentId);
    const claim = tab.sessionId === null ? null : sessionKey(tab.harness, tab.sessionId, tab.cwd, namespace);
    if (claim !== null && claimed.has(claim)) steps.push(gone('superseded'));
    else if (!resumable && namespace !== undefined && !own) {
      steps.push({ agentId, kind: 'halted', reason: tab.halted ?? 'No conversation is saved for this window. Restart it to open the same launch profile.' });
    }
    else if (!resumable || tab.sessionId === null || claim === null) steps.push(gone('nothing-to-resume'));
    else if (tab.halted) steps.push({ agentId, kind: 'halted', reason: tab.halted });
    else if (tab.tries >= maxStarts) {
      steps.push({ agentId, kind: 'halted', reason: `it was started again ${tab.tries} times without coming up; restart it from its tab` });
    } else {
      claimed.add(claim);
      steps.push({ agentId, kind: 'resume', sessionId: tab.sessionId });
    }
  }
  return steps;
}

export interface RestoreDeps {
  /** The app's memory of the tabs (the resume facts file), on the project folder's host. */
  store: ResumeFactsStore;
  /** The same memory over the project's agents on another host (a presence there). Absent: one host only. */
  storeOn?: (hostId: string) => ResumeFactsStore;
  /**
   * The host of an address as this module keys it: undefined on the project folder's own host; else the host named,
   * or (none named) the host main's own window record of the agent names. Absent: every project has one host.
   */
  presenceHost?: (projectId: string, hostId: string | undefined, agentId?: string) => string | undefined;
  /** The saved broker namespace of a named window. Ordinary windows return undefined. */
  namespaceOf?: (ref: PaneRef) => string | undefined;
  /** What the project's helper lists now (`hostId`: the helper of its presence on another host). */
  sessions: (projectId: string, hostId?: string) => Promise<ListedSession[]>;
  /**
   * Start a remembered session again under its own id (the manager's `revive`, with consent enforced for the
   * directory): rejects when it may not or cannot start.
   */
  revive: (
    ref: PaneRef,
    kept: { harness: HarnessId; root: string; sessionId: string; title: string },
  ) => Promise<'started' | 'held' | 'elsewhere'>;
  /** Attach main to a session (so its status is published without a mounted tab). */
  attach: (ref: PaneRef) => void;
  /**
   * The session's restore settled (started, failed, or not to be started after all): main looks again at a session
   * it holds that is not attached, so a tab shown restoring turns running or not running. Nothing when it holds none.
   */
  recheck?: (ref: PaneRef) => void;
  /** A pass that had sessions to restore ended (any outcome): what was shown while they were restoring is read again. */
  passSettled?: (projectId: string, hostId?: string) => void;
  /** Whether the presence (the project folder's, or the one on `hostId`) is connected now. */
  isConnected: (projectId: string, hostId?: string) => boolean;
  /** A remembered session could not be started again (it is now `halted` with this reason): the attention inbox's problem. */
  onStartFailed?: (ref: PaneRef, reason: string) => void;
  warn?: (message: string) => void;
  maxStarts?: number;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** The key of a presence in this module's maps: the project id on its own folder's host, else project and host. */
const presenceKey = (projectId: string, hostId: string | undefined): string => (hostId === undefined ? projectId : `${projectId}\0${hostId}`);

export class SessionRestorer implements SessionMemory {
  /** The pass of each presence's current connection: every caller shares it. All maps here are keyed by presence. */
  private readonly passes = new Map<string, Promise<void>>();
  /** The newest pass of each presence, of any connection: the next one starts only after it settled. */
  private readonly tails = new Map<string, Promise<void>>();
  /** Rises when a presence's connection ends: a pass of an earlier connection stops before its next start. */
  private readonly connection = new Map<string, number>();
  /** Why a tab is not running that is not kept across connections (consent can be given at any time). */
  private readonly reasons = new Map<string, string>();
  /**
   * Per presence, the agent ids whose automatic start is planned or in flight on its current connection. One set per
   * pass: a pass of an earlier connection only ever empties its own set, never the current one.
   */
  private readonly inFlight = new Map<string, Set<string>>();

  constructor(private readonly deps: RestoreDeps) {}

  /** The host as this module addresses it: undefined for the project folder's own host, whatever the caller named. */
  private hostOf(projectId: string, hostId: string | undefined, agentId?: string): string | undefined {
    return this.deps.presenceHost?.(projectId, hostId, agentId);
  }

  /** The host of the agent `ref` names (the one it carries, else the one main's record of it names). */
  private hostOfRef(ref: PaneRef): string | undefined {
    return this.hostOf(ref.projectId, ref.hostId, ref.agentId);
  }

  /** The tab memory of the presence. */
  private storeOf(hostId: string | undefined): ResumeFactsStore {
    return hostId === undefined ? this.deps.store : (this.deps.storeOn?.(hostId) ?? this.deps.store);
  }

  private refOf(projectId: string, agentId: string, hostId: string | undefined): PaneRef {
    return hostId === undefined ? { projectId, agentId } : { projectId, agentId, hostId };
  }

  private plan(projectId: string, hostId: string | undefined, tabs: readonly RememberedSession[], listed: readonly ListedSession[]): RestoreStep[] {
    const scopes = new Map<string, string | undefined>();
    const refused = new Map<string, string>();
    for (const { agentId } of [...tabs, ...listed]) {
      if (scopes.has(agentId) || refused.has(agentId)) continue;
      try {
        scopes.set(agentId, this.deps.namespaceOf?.(this.refOf(projectId, agentId, hostId)));
      } catch (err) {
        refused.set(agentId, errorText(err));
      }
    }
    const steps = planRestore(tabs.filter(({ agentId }) => !refused.has(agentId)), listed.filter(({ agentId }) => !refused.has(agentId)),
      this.deps.maxStarts, (agentId) => scopes.get(agentId));
    return [...steps, ...tabs.flatMap(({ agentId }): RestoreStep[] => {
      const reason = refused.get(agentId);
      return reason === undefined ? [] : [{ agentId, kind: 'halted', reason }];
    })];
  }

  private refKey(ref: PaneRef): string {
    return `${presenceKey(ref.projectId, this.hostOfRef(ref))} ${ref.agentId}`;
  }

  /**
   * Start again the remembered sessions of a project whose broker is gone. Once per connection of the project:
   * a second call returns the same pass. Rejects when the helper could not be asked, and a pass cut short by the
   * connection going is not kept either (the next call tries again). The sessions it may start are `restoring` from
   * this call on (synchronously), so a listing or a tab that asks right after sees them so.
   */
  restore(projectId: string, hostId?: string): Promise<void> {
    const host = this.hostOf(projectId, hostId);
    const k = presenceKey(projectId, host);
    const store = this.storeOf(host);
    const running = this.passes.get(k);
    if (running) return running;
    // Not a connection to restore in (a late call after a disconnect): nothing is done, and nothing is kept of it.
    if (!this.deps.isConnected(projectId, host)) return Promise.resolve();
    const connection = this.connection.get(k) ?? 0;
    const current = (): boolean => (this.connection.get(k) ?? 0) === connection && this.deps.isConnected(projectId, host);
    // Before the helper is asked, every remembered tab that could be started is held back (the plan with nothing
    // listed); the pass narrows this to what it does start once it knows what the helper runs.
    const marks = new Set(
      this.plan(projectId, host, this.read(() => store.tabs(projectId), []), [])
        .filter((step) => step.kind === 'resume')
        .map((step) => step.agentId),
    );
    // Whether this pass ever held a session back (the pass may add one the helper still lists as a dead broker).
    const held = { any: marks.size > 0 };
    this.inFlight.set(k, marks);
    const pass: Promise<void> = (this.tails.get(k) ?? Promise.resolve())
      .then(() => this.pass(projectId, host, current, marks, held))
      .finally(() => {
        // Whatever the outcome: nothing of this pass is restoring any more once it is answered.
        for (const agentId of [...marks]) this.unmark(projectId, host, marks, agentId);
        if (this.inFlight.get(k) === marks) this.inFlight.delete(k);
        if (held.any) this.notify(() => (host === undefined ? this.deps.passSettled?.(projectId) : this.deps.passSettled?.(projectId, host)));
      })
      .then((done) => {
        // Cut short because the connection went or wavered (a `reconnecting` has no disconnect edge): not kept as
        // this connection's pass, so the next call goes on from where it stopped.
        if (!done && this.passes.get(k) === pass) this.passes.delete(k);
      });
    const settled = pass.then(
      () => undefined,
      (err: unknown) => {
        if (this.passes.get(k) === pass) this.passes.delete(k);
        this.deps.warn?.(`remembered agent sessions not restored: ${errorText(err)}`);
      },
    );
    this.passes.set(k, pass);
    this.tails.set(k, settled);
    void settled.then(() => {
      if (this.tails.get(k) === settled) this.tails.delete(k);
    });
    return pass;
  }

  /**
   * A presence's connection ended (disconnect, failed, eviction): its next connect restores afresh. Only that
   * presence: the project's sessions on its other hosts keep their pass, marks and reasons.
   */
  forgetProject(projectId: string, hostId?: string): void {
    const k = presenceKey(projectId, this.hostOf(projectId, hostId));
    this.passes.delete(k);
    this.inFlight.delete(k);
    this.connection.set(k, (this.connection.get(k) ?? 0) + 1);
    const prefix = `${k} `;
    for (const key of [...this.reasons.keys()]) if (key.startsWith(prefix)) this.reasons.delete(key);
  }

  /** Whether this session's automatic start is planned or in flight on its presence's current connection. */
  restoring(ref: PaneRef): boolean {
    return this.inFlight.get(presenceKey(ref.projectId, this.hostOfRef(ref)))?.has(ref.agentId) === true;
  }

  /** Whether a session of the presence being started again resumes this harness session. */
  restoringSession(projectId: string, harness: HarnessId, sessionId: string, hostId?: string, namespace?: string, cwd?: string): boolean {
    const host = this.hostOf(projectId, hostId);
    const marks = this.inFlight.get(presenceKey(projectId, host));
    if (!marks) return false;
    for (const agentId of marks) {
      const kept = this.read(() => this.storeOf(host).entry(projectId, agentId), null);
      if (kept?.harness === harness && kept.sessionId === sessionId &&
        (!namespace || harness !== 'pi' || kept.cwd === cwd) &&
        this.deps.namespaceOf?.(this.refOf(projectId, agentId, host)) === namespace) return true;
    }
    return false;
  }

  /**
   * The project's agent tabs, at once: the sessions its helper lists, then the remembered ones it does not (being
   * started again, or not running: their tabs say which). A remembered tab the pass forgets (another running
   * session runs its harness session, or there is nothing to resume) is not listed: it would never come up.
   */
  tabs(projectId: string, listed: readonly ListedSession[], hostId?: string): AgentHostInfo[] {
    const have = new Set(listed.map((h) => h.agentId));
    const host = this.hostOf(projectId, hostId);
    const store = this.storeOf(host);
    const remembered = this.read(() => store.tabs(projectId), []);
    const forgotten = new Set(
      this.plan(projectId, host, remembered, listed)
        .filter((step) => step.kind === 'forget')
        .map((step) => step.agentId),
    );
    const kept = remembered
      .filter((t) => !have.has(t.agentId) && !forgotten.has(t.agentId))
      .map<AgentHostInfo>((t) => ({
        agentId: t.agentId,
        harness: t.harness,
        root: t.cwd,
        title: t.title,
        startedAt: null,
        sessionId: t.sessionId,
      }));
    return [...listed.map(({ live: _live, exited: _exited, ...host }) => host), ...kept];
  }

  recall(ref: PaneRef): RecalledSession | null {
    const kept = this.storeOf(this.hostOfRef(ref)).entry(ref.projectId, ref.agentId);
    if (!kept?.tab) return null;
    return {
      harness: kept.harness,
      root: kept.cwd,
      sessionId: kept.sessionId,
      title: kept.title,
      conversed: kept.conversed === true,
      reason: this.reasons.get(this.refKey(ref)) ?? kept.halted,
    };
  }

  /**
   * The session now belongs in `root` (a `/cd`): what it is resumed in from here, also when the start there fails.
   * Only an agent with an entry; nothing else of it changes.
   */
  moved(ref: PaneRef, root: string): void {
    const store = this.storeOf(this.hostOfRef(ref));
    const kept = store.get(ref.projectId, ref.agentId);
    if (kept) store.record(ref.projectId, ref.agentId, { ...kept, cwd: root });
  }

  started(ref: PaneRef, facts: { harness: HarnessId; root: string; sessionId: string | null; title: string; resumed: boolean }): void {
    this.reasons.delete(this.refKey(ref));
    const store = this.storeOf(this.hostOfRef(ref));
    // A resumed session has a conversation only when the session it resumes had one.
    const namespace = this.deps.namespaceOf?.(ref);
    const conversed = facts.resumed && conversedBefore(store, ref.projectId, facts.harness, facts.sessionId, (agentId) => {
      const sameHome = this.deps.namespaceOf?.(this.refOf(ref.projectId, agentId, this.hostOfRef(ref))) === namespace;
      return sameHome && (!namespace || facts.harness !== 'pi' || store.get(ref.projectId, agentId)?.cwd === facts.root);
    });
    store.openTab(
      ref.projectId,
      ref.agentId,
      { harness: facts.harness, cwd: facts.root, sessionId: facts.sessionId, ...(conversed ? { conversed: true as const } : {}), title: facts.title },
      facts.resumed ? 'resumed' : 'new',
    );
  }

  seen(ref: PaneRef, state: 'up' | 'ended', conversed: boolean): void {
    const store = this.storeOf(this.hostOfRef(ref));
    if (conversed) store.noteTurn(ref.projectId, ref.agentId);
    if (state === 'ended') {
      store.mark(ref.projectId, ref.agentId, { halted: REASON_ENDED });
      return;
    }
    this.reasons.delete(this.refKey(ref));
    store.mark(ref.projectId, ref.agentId, { halted: null, tries: 0 });
  }

  /** One pass. False when it was cut short because the connection went. */
  private async pass(
    projectId: string,
    host: string | undefined,
    current: () => boolean,
    marks: Set<string>,
    held: { any: boolean },
  ): Promise<boolean> {
    if (!current()) return false;
    const store = this.storeOf(host);
    const listed = await (host === undefined ? this.deps.sessions(projectId) : this.deps.sessions(projectId, host));
    if (!current()) return false;
    // Every session the helper lists has a tab: remember it (one started before the memory existed is adopted here).
    for (const l of listed) {
      this.write(() => {
        if (store.isClosed(projectId, l.agentId)) return;
        store.openTab(projectId, l.agentId, { harness: l.harness, cwd: l.root, sessionId: l.sessionId, title: l.title });
        if (l.live && l.exited && !store.entry(projectId, l.agentId)?.halted) store.mark(projectId, l.agentId, { halted: REASON_ENDED });
      });
    }
    const here = new Set(listed.map((l) => l.agentId));
    const steps = this.plan(projectId, host, this.read(() => store.tabs(projectId), []), listed);
    // Only what is started stays restoring; each is attached now, so its tab shows it restoring without being
    // mounted, and turns running or not running when its start settles.
    const resuming = new Set(steps.filter((step) => step.kind === 'resume').map((step) => step.agentId));
    for (const agentId of [...marks]) if (!resuming.has(agentId)) this.unmark(projectId, host, marks, agentId);
    for (const agentId of resuming) {
      marks.add(agentId);
      held.any = true;
      this.attachTo(this.refOf(projectId, agentId, host));
    }
    for (const step of steps) {
      const ref = this.refOf(projectId, step.agentId, host);
      if (step.kind === 'forget') this.write(() => store.forget(projectId, step.agentId));
      else if (step.kind === 'halted') this.reasons.set(this.refKey(ref), step.reason);
      else if (step.kind === 'resume') {
        // The connection went: that says nothing about the sessions; its next connect goes on from here.
        if (!current()) return false;
        const up = await this.resume(ref, step.sessionId, current);
        if (up) here.add(step.agentId);
        this.unmark(projectId, host, marks, step.agentId);
      }
    }
    if (!current()) return false;
    // A tab that stays not running is attached to as well, so its status (ended) reaches the strip unmounted.
    for (const tab of this.read(() => store.tabs(projectId), [])) {
      if (here.has(tab.agentId) || resuming.has(tab.agentId)) continue;
      this.attachTo(this.refOf(projectId, tab.agentId, host));
    }
    return true;
  }

  /** The session is no longer restoring (by this pass): main looks at it again. */
  private unmark(projectId: string, host: string | undefined, marks: Set<string>, agentId: string): void {
    if (!marks.delete(agentId)) return;
    this.notify(() => this.deps.recheck?.(this.refOf(projectId, agentId, host)));
  }

  private attachTo(ref: PaneRef): void {
    try {
      this.deps.attach(ref);
    } catch (err) {
      this.deps.warn?.(`remembered agent session not attached: ${errorText(err)}`);
    }
  }

  /** A hook into the manager never fails a pass: an error is only logged. */
  private notify(call: () => void): void {
    try {
      call();
    } catch (err) {
      this.deps.warn?.(`agent session restore: ${errorText(err)}`);
    }
  }

  /** Start one remembered session again. True when the helper runs it afterwards. */
  private async resume(ref: PaneRef, sessionId: string, current: () => boolean): Promise<boolean> {
    const store = this.storeOf(this.hostOfRef(ref));
    const tab = this.read(() => store.entry(ref.projectId, ref.agentId), null);
    if (!tab) return false;
    const tries = tab.tries + 1;
    try {
      const how = await this.deps.revive(ref, {
        harness: tab.harness,
        root: tab.cwd,
        sessionId,
        title: tab.title ?? HARNESS_LABELS[tab.harness],
      });
      if (how === 'elsewhere') {
        this.write(() => store.forget(ref.projectId, ref.agentId));
        return false;
      }
      // Counted until main sees the session up (`seen`): a session that never comes up is not started for ever.
      if (how === 'started') this.write(() => store.mark(ref.projectId, ref.agentId, { tries }));
      return true;
    } catch (err) {
      if (isConsentRequired(err)) {
        // Nothing is started and nothing is written: the tab asks, as a restart of it does.
        this.reasons.set(this.refKey(ref), `${HARNESS_LABELS[tab.harness]} is not approved to run in its directory; restart it to approve`);
        return false;
      }
      if (isClaudeSdkRequired(err)) {
        // A restore never asks for the SDK download: nothing is started or written (no `halted`), so the tab's
        // Restart, which may ask, starts it; so does the next connect once the SDK is installed.
        this.reasons.set(this.refKey(ref), `${CLAUDE_SDK_REQUIRED}: ${CLAUDE_SDK_NAME} is not installed; restart the tab to install it`);
        return false;
      }
      if (isHeldForNow(err)) {
        // A terminal tab holds the session, or the terminal tabs could not be read: not a verdict on the session.
        // Nothing is started or written (no `halted`, no try counted), so the next connect starts it once the
        // terminal tab is closed or the read works; the tab says why meanwhile, and its Restart asks again.
        this.deps.warn?.(`remembered agent session not started for now: ${errorText(err)}`);
        this.reasons.set(this.refKey(ref), errorText(err));
        return false;
      }
      this.deps.warn?.(`remembered agent session not started again: ${errorText(err)}`);
      // Another start of this agent id (a Restart from its tab) is in flight: that one decides, not this.
      if (isStartInFlight(err)) return false;
      if (!current()) {
        // The connection went during the start: not a verdict on the session, but still an attempt.
        this.write(() => store.mark(ref.projectId, ref.agentId, { tries }));
        return false;
      }
      const halted = `it could not be started again: ${errorText(err)}`;
      this.write(() => store.mark(ref.projectId, ref.agentId, { halted }));
      this.notify(() => this.deps.onStartFailed?.(ref, halted));
      return false;
    }
  }

  /** The memory never fails a restore: a write that fails is only logged. */
  private write(change: () => void): void {
    try {
      change();
    } catch (err) {
      this.deps.warn?.(`agent tab memory not saved: ${errorText(err)}`);
    }
  }

  private read<T>(get: () => T, fallback: T): T {
    try {
      return get();
    } catch (err) {
      this.deps.warn?.(`agent tab memory not read: ${errorText(err)}`);
      return fallback;
    }
  }
}
