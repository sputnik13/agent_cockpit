/**
 * Agent panes of a local project on the cockpit mux (docs/design/mux-agent-panes.md). The daemon owns
 * placement (window, layout, active pane, order); `BrokerAgentManager` owns existence, liveness and activity.
 * Nothing here is stored: every fact is read from one of the two owners when it is needed.
 *
 *  - bind: a started session gets a pane (a new window, or a split of a pane the caller names);
 *  - reconcile (connect, reconnect): a live session without a pane gets exactly one, in a new last window; a
 *    pane whose session is gone is reported `ended` and kept; another profile's pane is not looked at;
 *  - close: the session is stopped first, the pane destroyed only after that succeeded;
 *  - bind into a new window and reconcile restore the active window the daemon moved off (a new window is not the
 *    user's choice of window).
 *
 * Besides those two owners, main keeps the RESUME facts of each placed agent (harness, directory, harness session
 * id, whether a turn was sent from the app; `resumeFacts.ts`, stored by host in `agentWindowFacts.ts`), because
 * neither owner can answer them once the session is gone. They are returned for an `ended` pane only and never
 * decide placement or liveness. The one exception is the `closed` mark of an agent the user closed while its pane
 * could not be destroyed: such a pane is never reported, and a short bounded retry or the next reconcile destroys it
 * (the agent id is known closed, which a lost host is not).
 * The same facts file is the project's memory of its agent tabs (`restore.ts`): an entry marked as a tab is kept
 * without a pane and without a session, and is removed here only when the user closes the agent.
 * The last published report per project is kept only to re-publish it without an agent whose close could not read
 * a fresh one; it is dropped when the project's connection ends, when a reconcile fails and on an `unsupported`
 * answer, so a report of an earlier connection is never re-published.
 *
 * A failure that is not "this daemon has no agent panes" is not a report: reconcile rejects and publishes nothing,
 * so the renderer keeps the last report it had (an `unsupported` answer would make it drop every placement).
 *
 * Everything for one project runs one at a time, so a bind racing a reconcile cannot place two panes for one
 * session. A project whose terminal backend is not the local mux, or whose daemon predates agent panes, gets
 * today's behaviour: no pane, no failure.
 *
 * Agent panes are of the project folder's host only. An agent that runs on another host the project is present on
 * (`awayFacts`) is a tab with no pane: it is never placed, its facts are kept in that host's tab memory, and its
 * close stops the session and removes its entry there. A reconcile lists and prunes the project folder's host only.
 */
import {
  agentPaneKey,
  type AgentPaneEntry,
  type AgentPanePlace,
  type AgentPaneResume,
  type AgentPanesReport,
} from '@shared/agent/panes';
import type { AgentHostInfo } from '@shared/agent/types';
import type {
  AgentPanePlacement,
  MuxAgentPaneApi,
  MuxSessionInfo,
  MuxTopologyPane,
  MuxTopologySnapshot,
} from '@shared/providers/types';
import { AgentPanesUnsupportedError } from '../providers/remote/muxTerminal';
import type { PaneRef } from './brokerManager';
import { conversedBefore, memoryResumeFacts, type ResumeFactsStore } from './resumeFacts';

export interface MuxPanesDeps {
  profileHash: () => string;
  /** The project's mux, or null when it is not a local project on the cockpit mux. */
  mux: (projectId: string) => MuxAgentPaneApi | null;
  /** The project's sessions in this profile's helper (live, or whose binary ended): the manager's list. */
  hosts: (projectId: string) => Promise<AgentHostInfo[]>;
  /** The manager's close: stops the session; rejects when it refuses. */
  closeHost: (ref: PaneRef) => Promise<void>;
  publish: (report: AgentPanesReport) => void;
  /** Resume facts of placed agents (kept across an app restart); in memory when absent. */
  resume?: ResumeFactsStore;
  /**
   * The tab memory of an agent that runs on another host than the project folder's; null for one on the project
   * folder's host. Absent: every agent is on the project folder's host.
   */
  awayFacts?: (ref: PaneRef) => ResumeFactsStore | null;
  /**
   * Main is starting this agent's session again (`restore.ts`): its pane is reported `live`, never `ended`, so no
   * Resume is offered that would race that start. The restore reconciles again once its pass settled.
   */
  restoring?: (ref: PaneRef) => boolean;
  /**
   * The agent's window record is in another project (it moved): its pane here is the old view of a moved
   * window, never reported and destroyed by the next reconcile (the session keeps running; the target places its own).
   */
  movedAway?: (projectId: string, agentId: string) => boolean;
  warn?: (message: string) => void;
}

/** The daemon's reference to a session: qualified by the profile, so another profile's pane is recognised. */
export const hostRefOf = (profileHash: string, agentId: string): string => `${profileHash}/${agentId}`;

export function parseHostRef(ref: string | null): { profileHash: string; agentId: string } | null {
  const at = ref ? ref.indexOf('/') : -1;
  if (!ref || at <= 0 || at === ref.length - 1) return null;
  return { profileHash: ref.slice(0, at), agentId: ref.slice(at + 1) };
}

const unsupportedReport = (projectId: string): AgentPanesReport => ({
  projectId,
  supported: false,
  canCreate: false,
  panes: [],
  created: [],
});

/**
 * Delays of the bounded retry that destroys the pane of an agent closed while its destroy (or the topology read)
 * failed. After the last one the pane waits for the next reconcile (connect, reconnect) or the Sessions dialog.
 */
export const CLOSED_PANE_RETRY_MS = [1_000, 5_000, 15_000];

export class MuxAgentPanes {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly resume: ResumeFactsStore;
  /** The last report published per project: what the renderer holds, for a close whose fresh report cannot be read. */
  private readonly lastReport = new Map<string, AgentPanesReport>();
  private readonly closedRetry = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: MuxPanesDeps) {
    this.resume = deps.resume ?? memoryResumeFacts();
  }

  /**
   * Place a started session. Never throws: the session exists whatever happens to its pane. `facts` (the start's
   * harness, resolved directory and resumed session id) are kept for the pane's resume path once it has a pane.
   * A split target that is gone (closed meanwhile) places the session in a new window instead.
   */
  async bind(ref: PaneRef, place?: AgentPanePlace, facts?: AgentPaneResume): Promise<void> {
    // An agent on another host is a tab only: nothing of it is placed on the project's mux.
    if (this.away(ref)) return;
    await this.serial(ref.projectId, async () => {
      const mux = this.deps.mux(ref.projectId);
      if (!mux || !mux.supported()) return;
      try {
        const hostRef = hostRefOf(this.deps.profileHash(), ref.agentId);
        const topology = await mux.topology();
        const have = agentPanesOf(topology, this.deps.profileHash());
        if (!have.some((p) => p.agentId === ref.agentId)) {
          const target = place?.paneId && hasPane(topology, place.paneId) ? place : undefined;
          const activeBefore = new Map(topology.sessions.map((s) => [s.sessionId, s.activeWindowId] as const));
          const create = (at: AgentPanePlace | undefined) =>
            mux.createAgentPane({
              key: agentPaneKey(ref.agentId),
              hostRef,
              ...(at ? { paneId: at.paneId, ...(at.direction ? { direction: at.direction } : {}) } : {}),
            });
          let placement: AgentPanePlacement;
          let newWindow = !target;
          try {
            placement = await create(target);
          } catch (err) {
            if (err instanceof AgentPanesUnsupportedError || !target) throw err;
            // The target pane may have gone between the read and the create: then a new window, never a second pane.
            const again = await mux.topology();
            if (hasPane(again, target.paneId) || agentPanesOf(again, this.deps.profileHash()).some((p) => p.agentId === ref.agentId)) {
              throw err;
            }
            placement = await create(undefined);
            newWindow = true;
          }
          // A new window is the agent's own tab, shown by its own body: the daemon activated it, but the terminal
          // body and the strip must keep showing the terminal window the user was in (as after a reconcile), or the
          // panel would fall back to another window than the strip's terminal tab.
          if (newWindow) {
            await this.restoreActive(mux, new Map([[placement.logicalSessionId, placement.windowId]]), activeBefore);
          }
        }
        if (facts) this.remember(ref.projectId, ref.agentId, this.carryConversed(ref.projectId, facts), true);
        this.publish(await this.report(ref.projectId, mux, [], undefined));
      } catch (err) {
        if (!(err instanceof AgentPanesUnsupportedError)) this.warn(`agent pane bind failed: ${errorText(err)}`);
      }
    });
  }

  /**
   * A resumed session has a conversation only when the session it resumes had one: the facts of a placed agent of
   * this project that ran the same harness session (the ended pane being resumed) and saw a turn. A resume id alone
   * proves nothing ("Try to resume" is offered for a session the app never saw a turn in).
   */
  private carryConversed(projectId: string, facts: AgentPaneResume): AgentPaneResume {
    const { conversed: _ignored, ...rest } = facts;
    try {
      return conversedBefore(this.resume, projectId, facts.harness, facts.sessionId) ? { ...rest, conversed: true } : rest;
    } catch {
      return rest;
    }
  }

  /** The harness reported its own session id (Codex only knows it once the thread exists): keep it for a resume. */
  noteSession(ref: PaneRef, sessionId: string): void {
    const store = this.away(ref) ?? this.resume;
    const cur = store.get(ref.projectId, ref.agentId);
    // Only an agent that has an entry (a pane, or a remembered tab); nothing else is recorded.
    if (cur) this.remember(ref.projectId, ref.agentId, { ...cur, sessionId }, false, store);
  }

  /** A turn was sent to the session from the app: its harness has a conversation a resume can find. */
  noteTurn(ref: PaneRef): void {
    try {
      (this.away(ref) ?? this.resume).noteTurn(ref.projectId, ref.agentId);
    } catch (err) {
      this.warn(`agent pane resume facts not saved: ${errorText(err)}`);
    }
  }

  /**
   * Compare the topology's agent panes with this profile's live sessions and answer how they line up. Safe to
   * run any number of times: a session that has a pane is never given a second.
   */
  reconcile(projectId: string): Promise<AgentPanesReport> {
    return this.serial(projectId, async () => {
      const mux = this.deps.mux(projectId);
      if (!mux || !mux.supported()) return this.unsupported(projectId);
      try {
        const hosts = await this.deps.hosts(projectId);
        const profile = this.deps.profileHash();
        const topology = await this.destroyClosed(projectId, mux, await mux.topology(), hosts);
        const placed = new Set(agentPanesOf(topology, profile).map((p) => p.agentId));
        const missing = hosts.filter((h) => !placed.has(h.agentId));
        const created: string[] = [];
        const target = topology.activeSessionId ?? topology.sessions[0]?.sessionId;
        const activeBefore = new Map(topology.sessions.map((s) => [s.sessionId, s.activeWindowId] as const));
        /** Per logical session, the window the daemon last created (and activated) here. */
        const touched = new Map<string, string>();
        try {
          for (const host of missing) {
            const placement = await mux.createAgentPane({
              key: agentPaneKey(host.agentId),
              hostRef: hostRefOf(profile, host.agentId),
              ...(target ? { sessionId: target } : {}),
            });
            created.push(host.agentId);
            touched.set(placement.logicalSessionId, placement.windowId);
          }
        } finally {
          // The daemon activates a new window; a reconcile is not the user's choice of window. Also after a create
          // failed part way: the windows already created must not keep the user's focus.
          await this.restoreActive(mux, touched, activeBefore);
        }
        const report = await this.report(projectId, mux, created, hosts);
        // Neither a pane nor a session is left: nothing can be resumed or closed there any more. (A closed agent's
        // pane that could not be destroyed is left out of the report but is still there: its mark stays.) An agent
        // the project remembers a tab for is kept: its session is started again from this entry (`restore.ts`).
        const panesNow = new Set([...report.panes.map((p) => p.agentId), ...agentPanesOf(topology, profile).map((p) => p.agentId)]);
        const alive = new Set(hosts.map((h) => h.agentId));
        const tabs = new Set(this.resume.tabs(projectId).map((t) => t.agentId));
        for (const agentId of this.resume.agents(projectId)) {
          if (!panesNow.has(agentId) && !alive.has(agentId) && !tabs.has(agentId)) this.forget(projectId, agentId);
        }
        this.publish(report);
        return report;
      } catch (err) {
        if (err instanceof AgentPanesUnsupportedError) return this.unsupported(projectId);
        // Not an answer about the daemon: say nothing, so the last report stands (the caller sees the failure). It
        // can no longer be vouched for, so a close never re-publishes it (see `forgetProject`).
        this.lastReport.delete(projectId);
        this.warn(`agent pane reconcile failed: ${errorText(err)}`);
        throw err;
      }
    });
  }

  /**
   * The project's connection ended (disconnect, failed, eviction): drop its last report. That report described panes
   * of a channel that is gone; a close that cannot read a fresh report must never re-publish it (it would restore
   * placements of an earlier connection). Also dropped on a failed reconcile and on an `unsupported` answer.
   */
  forgetProject(projectId: string): void {
    this.lastReport.delete(projectId);
  }

  isEndedPlacement(projectId: string, agentId: string, paneId: string): boolean {
    return this.lastReport.get(projectId)?.panes.some((pane) => pane.agentId === agentId && pane.paneId === paneId && pane.state === 'ended') === true;
  }

  /** The `unsupported` answer: placements are not this daemon's, so no earlier report is re-published either. */
  private unsupported(projectId: string): AgentPanesReport {
    this.lastReport.delete(projectId);
    return unsupportedReport(projectId);
  }

  /**
   * Whether the Sessions dialog may destroy an agent pane with this host reference (it destroys the daemon pane only,
   * never the session). Another profile's pane, or one with an unreadable reference, can never be closed app-first
   * here, so it is removable. A pane of THIS profile is removable only once its agent was closed here and is no longer
   * live in the helper (its pane could not be destroyed then); otherwise it rejects: the agent is closed from its tab.
   * Fails closed: a helper or facts read that fails refuses.
   */
  async assertPaneRemovable(projectId: string, hostRef: string | null): Promise<void> {
    const owner = parseHostRef(hostRef);
    if (!owner || owner.profileHash !== this.deps.profileHash()) return;
    const hosts = await this.deps.hosts(projectId);
    if (hosts.some((h) => h.agentId === owner.agentId)) {
      throw new Error('this agent session is still running in this app; close it from its tab');
    }
    if (!this.isClosed(projectId, owner.agentId)) {
      throw new Error('this agent pane belongs to an agent of this app that was not closed; close it from its tab');
    }
  }

  /**
   * Re-select the window that was active before a create, in each logical session the create activated a new window
   * of. Only while that new window is still the active one (read right before restoring): a window the user switched
   * to during the awaits is the user's choice and is never reverted.
   */
  private async restoreActive(
    mux: MuxAgentPaneApi,
    touched: ReadonlyMap<string, string>,
    activeBefore: ReadonlyMap<string, string | null>,
  ): Promise<void> {
    if (touched.size === 0) return;
    try {
      const now = await mux.topology();
      for (const [sessionId, created] of touched) {
        const before = activeBefore.get(sessionId);
        if (!before) continue;
        if (now.sessions.find((s) => s.sessionId === sessionId)?.activeWindowId === created) {
          await mux.selectWindow(sessionId, before).catch(() => undefined);
        }
      }
    } catch {
      // The selection stays where the daemon put it; the report decides nothing about it.
    }
  }

  /**
   * App-first close: stop the session, and only when that succeeded destroy its pane. A session that refuses to
   * stop rejects here and the pane stays. A pane that cannot be destroyed now (the backend is not the mux, the daemon
   * refused, the topology could not be read) is marked closed in the resume facts: it is left out of every report from
   * then on (the renderer drops its placement and body), a bounded retry on the mux destroys it shortly, and failing
   * that the next reconcile on the mux does. When the report after the close cannot be read either, the last report
   * is published without the agent, so the renderer stops waiting for it.
   */
  close(ref: PaneRef): Promise<void> {
    return this.serial(ref.projectId, async () => {
      // Read before the stop: the close removes the record that says where the agent runs.
      const away = this.away(ref);
      await this.deps.closeHost(ref);
      if (away) {
        // It never had a pane: its entry (and with it its tab) goes from its own host's memory.
        try {
          away.forget(ref.projectId, ref.agentId);
        } catch (err) {
          this.warn(`agent pane resume facts not removed: ${errorText(err)}`);
        }
        return;
      }
      const mux = this.deps.mux(ref.projectId);
      if (!mux || !mux.supported()) {
        // A pane it may still have on the mux is destroyed by the next reconcile there; an agent that never had one
        // (a remote project, another backend) leaves nothing behind.
        if (this.mayHavePane(ref.projectId, ref.agentId)) this.markClosed(ref.projectId, ref.agentId);
        else this.forget(ref.projectId, ref.agentId);
        return;
      }
      try {
        const pane = agentPanesOf(await mux.topology(), this.deps.profileHash()).find((p) => p.agentId === ref.agentId);
        if (pane) await mux.destroyPane(pane.pane.sessionId);
        // The pane is closed: its resume facts go with it.
        this.forget(ref.projectId, ref.agentId);
      } catch (err) {
        this.markClosed(ref.projectId, ref.agentId);
        this.warn(`agent pane close failed: ${errorText(err)}`);
        // The pane would otherwise stay an empty box until the next connect: try again shortly (bounded).
        this.retryClosed(ref.projectId);
      }
      try {
        this.publish(await this.report(ref.projectId, mux, [], undefined));
      } catch (err) {
        this.warn(`agent pane report after close failed: ${errorText(err)}`);
        // The renderer still holds a report listing the agent (it would wait for its tab and keep the strip's saved
        // order frozen): publish the last report without it. Nothing else in it is claimed anew.
        const last = this.lastReport.get(ref.projectId);
        if (last?.supported) {
          this.publish({ ...last, panes: last.panes.filter((p) => p.agentId !== ref.agentId), created: [] });
        }
      }
    });
  }

  /**
   * Destroy the panes of agents the user closed while their pane could not go (`markClosed`). Only this profile's
   * panes, only of agents the helper no longer lists; a destroy that fails is retried at the next reconcile. Answers
   * the topology to continue with (read again when anything was destroyed).
   */
  private async destroyClosed(
    projectId: string,
    mux: MuxAgentPaneApi,
    topology: MuxTopologySnapshot,
    hosts: AgentHostInfo[],
  ): Promise<MuxTopologySnapshot> {
    const alive = new Set(hosts.map((h) => h.agentId));
    let destroyed = false;
    for (const placed of agentPanesOf(topology, this.deps.profileHash())) {
      const moved = this.isMovedAway(projectId, placed.agentId);
      if (!moved && (alive.has(placed.agentId) || !this.isClosed(projectId, placed.agentId))) continue;
      try {
        await mux.destroyPane(placed.pane.sessionId);
        if (!moved) this.forget(projectId, placed.agentId);
        destroyed = true;
      } catch (err) {
        this.warn(`agent pane of a closed agent not destroyed: ${errorText(err)}`);
      }
    }
    return destroyed ? mux.topology() : topology;
  }

  /** The report from a fresh topology; `hosts` (when already read) decides each pane's state. */
  private async report(
    projectId: string,
    mux: MuxAgentPaneApi,
    created: string[],
    knownHosts: AgentHostInfo[] | undefined,
  ): Promise<AgentPanesReport> {
    const topology = await mux.topology();
    const hosts = knownHosts ?? (await this.deps.hosts(projectId));
    const live = new Map(hosts.map((h) => [h.agentId, h] as const));
    // An agent the user closed is never reported again, even while its pane is still there (see `close`).
    const placed = agentPanesOf(topology, this.deps.profileHash()).filter(
      (p) => !this.isClosed(projectId, p.agentId) && !this.isMovedAway(projectId, p.agentId),
    );
    const panes: AgentPaneEntry[] = placed.map(({ agentId, pane, windowId, logicalSessionId }) => {
      const host = live.get(agentId);
      // A live session's facts are refreshed from the helper's own record while it still has them.
      if (host) this.remember(projectId, agentId, { harness: host.harness, cwd: host.root, sessionId: host.sessionId }, true);
      const restoring = !host && this.isRestoring({ projectId, agentId });
      const resume = host || restoring ? null : this.resume.get(projectId, agentId);
      return {
        agentId,
        key: pane.key,
        state: host || restoring ? 'live' : 'ended',
        paneId: pane.paneId,
        sessionId: pane.sessionId,
        windowId,
        logicalSessionId,
        ...(resume ? { resume } : {}),
      };
    });
    // Any agent pane (of any profile) proves the daemon has them; so does a create on this connection.
    const canCreate = mux.created() || topology.sessions.some((s) => s.windows.some((w) => w.panes.some((p) => p.kind === 'agent')));
    return { projectId, supported: true, canCreate, panes, created };
  }

  private isMovedAway(projectId: string, agentId: string): boolean {
    try {
      return this.deps.movedAway?.(projectId, agentId) === true;
    } catch (err) {
      this.warn(`agent window record not read: ${errorText(err)}`);
      return false;
    }
  }

  private publish(report: AgentPanesReport): void {
    this.lastReport.set(report.projectId, report);
    this.deps.publish(report);
  }

  /**
   * Destroy the panes of closed agents again after a delay (see {@link CLOSED_PANE_RETRY_MS}), publishing the fresh
   * report. One timer per project; a retry that still leaves a closed agent's pane schedules the next delay.
   */
  private retryClosed(projectId: string, attempt = 0): void {
    const delay = CLOSED_PANE_RETRY_MS[attempt];
    if (delay === undefined || this.closedRetry.has(projectId)) return;
    const timer = setTimeout(() => {
      this.closedRetry.delete(projectId);
      void this.serial(projectId, async () => {
        const mux = this.deps.mux(projectId);
        // Off the mux the next reconcile on it destroys the pane.
        if (!mux || !mux.supported()) return;
        try {
          const hosts = await this.deps.hosts(projectId);
          const topology = await this.destroyClosed(projectId, mux, await mux.topology(), hosts);
          this.publish(await this.report(projectId, mux, [], hosts));
          const alive = new Set(hosts.map((h) => h.agentId));
          const left = agentPanesOf(topology, this.deps.profileHash()).some(
            (p) => !alive.has(p.agentId) && this.isClosed(projectId, p.agentId),
          );
          if (left) this.retryClosed(projectId, attempt + 1);
        } catch (err) {
          if (err instanceof AgentPanesUnsupportedError) return;
          this.warn(`agent pane of a closed agent not destroyed on retry: ${errorText(err)}`);
          this.retryClosed(projectId, attempt + 1);
        }
      });
    }, delay);
    timer.unref?.();
    this.closedRetry.set(projectId, timer);
  }

  /** Resume bookkeeping never fails a placement, a report or a close: a write that fails is only logged. */
  private remember(projectId: string, agentId: string, facts: AgentPaneResume, placed = false, store: ResumeFactsStore = this.resume): void {
    try {
      store.record(projectId, agentId, facts);
      // Known to have a pane: a close off the mux must leave its mark for the reconcile that destroys the pane.
      if (placed) store.mark(projectId, agentId, { placed: true });
    } catch (err) {
      this.warn(`agent pane resume facts not saved: ${errorText(err)}`);
    }
  }

  private markClosed(projectId: string, agentId: string): void {
    try {
      this.resume.markClosed(projectId, agentId);
    } catch (err) {
      this.warn(`agent pane close not recorded: ${errorText(err)}`);
    }
  }

  /** The tab memory of an agent on another host than the project folder's; null on the project folder's host. */
  private away(ref: PaneRef): ResumeFactsStore | null {
    return this.deps.awayFacts?.(ref) ?? null;
  }

  private isRestoring(ref: PaneRef): boolean {
    try {
      return this.deps.restoring?.(ref) === true;
    } catch {
      return false;
    }
  }

  private mayHavePane(projectId: string, agentId: string): boolean {
    try {
      return this.resume.mayHavePane(projectId, agentId);
    } catch {
      // Not known: keep the mark, so a pane is never left behind.
      return true;
    }
  }

  private isClosed(projectId: string, agentId: string): boolean {
    try {
      return this.resume.isClosed(projectId, agentId);
    } catch {
      return false;
    }
  }

  private forget(projectId: string, agentId: string): void {
    try {
      this.resume.forget(projectId, agentId);
    } catch (err) {
      this.warn(`agent pane resume facts not removed: ${errorText(err)}`);
    }
  }

  private serial<T>(projectId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(projectId) ?? Promise.resolve();
    const next = previous.then(task, task);
    const tail = next.catch(() => undefined);
    this.queues.set(projectId, tail);
    void tail.then(() => {
      if (this.queues.get(projectId) === tail) this.queues.delete(projectId);
    });
    return next;
  }

  private warn(message: string): void {
    this.deps.warn?.(message);
  }
}

interface PlacedAgentPane {
  agentId: string;
  pane: MuxTopologyPane;
  windowId: string;
  logicalSessionId: string;
}

const hasPane = (topology: MuxTopologySnapshot, paneId: string): boolean =>
  topology.sessions.some((s) => s.windows.some((w) => w.panes.some((p) => p.paneId === paneId)));

/** The agent panes of THIS profile in a topology; another profile's, and any with an unreadable reference, are left out. */
function agentPanesOf(topology: MuxTopologySnapshot, profileHash: string): PlacedAgentPane[] {
  const out: PlacedAgentPane[] = [];
  for (const session of topology.sessions) {
    for (const window of session.windows) {
      for (const pane of window.panes) {
        if (pane.kind !== 'agent') continue;
        const ref = parseHostRef(pane.hostRef);
        if (!ref || ref.profileHash !== profileHash) continue;
        out.push({ agentId: ref.agentId, pane, windowId: window.windowId, logicalSessionId: session.sessionId });
      }
    }
  }
  return out;
}

/**
 * The Sessions dialog's destroy of a mux pane: an agent pane is destroyed only when `panes` says it may be (see
 * {@link MuxAgentPanes.assertPaneRemovable}); a terminal pane as before. The pane is looked up on a fresh listing, so a
 * renderer's stale view decides nothing. Fails closed: a listing that fails refuses, and so does a pane the listing
 * does not contain (its kind is then unknown; a provider whose mux is not open lists nothing, though its destroy
 * would still reach the daemon).
 */
export async function destroyMuxSessionChecked(
  target: { listMuxSessions(): Promise<MuxSessionInfo[]>; destroyMuxSession(sessionId: string): Promise<void> },
  panes: Pick<MuxAgentPanes, 'assertPaneRemovable'>,
  projectId: string,
  sessionId: string,
): Promise<void> {
  const pane = (await target.listMuxSessions()).find((s) => s.sessionId === sessionId);
  if (!pane) throw new Error('this mux session is not in the current session list; refresh the list and try again');
  if (pane.kind === 'agent') await panes.assertPaneRemovable(projectId, pane.hostRef);
  await target.destroyMuxSession(sessionId);
}

/**
 * The terminal panel's close of a whole mux window: every pane of the window goes, so each agent pane in it must be
 * removable exactly as in {@link destroyMuxSessionChecked} (a window of terminal panes only closes as before). The
 * window is read from a fresh topology; a read that fails, or a window it does not contain, refuses. An agent is
 * closed from its own tab (`agent:close`), which destroys its pane by its own route, not through this one.
 */
export async function destroyMuxWindowChecked(
  target: {
    listMuxTopology(): Promise<MuxTopologySnapshot>;
    destroyMuxWindow(sessionId: string, windowId: string): Promise<MuxTopologySnapshot>;
  },
  panes: Pick<MuxAgentPanes, 'assertPaneRemovable'>,
  projectId: string,
  sessionId: string,
  windowId: string,
  /** Called with the window as listed, once the daemon destroyed it (never on a refusal or a failed destroy). */
  onDestroyed?: (window: MuxTopologySnapshot['sessions'][number]['windows'][number]) => void,
): Promise<MuxTopologySnapshot> {
  const window = (await target.listMuxTopology()).sessions
    .find((s) => s.sessionId === sessionId)
    ?.windows.find((w) => w.windowId === windowId);
  if (!window) throw new Error('this mux window is not in the current topology; refresh and try again');
  for (const pane of window.panes) {
    if (pane.kind === 'agent') await panes.assertPaneRemovable(projectId, pane.hostRef);
  }
  const snapshot = await target.destroyMuxWindow(sessionId, windowId);
  onDestroyed?.(window);
  return snapshot;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
