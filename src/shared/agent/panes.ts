import type { HarnessId } from './types';

/**
 * Agent panes in the cockpit mux topology (docs/design/mux-agent-panes.md). The daemon owns
 * placement (window, layout, active pane); `BrokerAgentManager` owns whether the session exists and what it
 * is doing. This is main's report of how the two line up for one project: derived on demand, never stored.
 */

/** The topology key of an agent tab: the same `agent:<id>` the unified strip uses. */
export const agentPaneKey = (agentId: string): string => `agent:${agentId}`;

/** The agent id a topology pane key names, or null for a terminal pane's key. */
export const agentIdOfPaneKey = (key: string): string | null =>
  key.startsWith('agent:') && key.length > 'agent:'.length ? key.slice('agent:'.length) : null;

/**
 *  - `live`: the session exists in this profile's helper (its harness may still have ended; that is the
 *    attention feed's `ended`), or main is starting it again on the project's connect (its tab shows it restoring);
 *  - `ended`: the session is gone. The pane stays where it is, shown as ended with the harness's resume
 *    path; it never becomes a terminal pane and is removed only when the user closes it.
 */
export type AgentPaneState = 'live' | 'ended';

/**
 * What main last knew about a pane's session, for the harness's own resume path: the daemon stores none of it, and
 * the helper forgets a session that is gone. Main keeps it per profile, for agents that have a pane only, from the
 * start of the session (and again once the harness reports its own session id) until the pane is closed. It is
 * resume bookkeeping, never placement or liveness. A Resume still goes through `agent:start`, which re-checks consent.
 */
export interface AgentPaneResume {
  harness: HarnessId;
  /** The directory the session ran in (main's resolved real path). */
  cwd: string;
  /** The harness's own session id; null when it never reported one (nothing to resume). */
  sessionId: string | null;
  /**
   * True once a turn was sent to the session through the app, so the harness has a conversation to resume. Absent
   * means the app cannot say (no turn sent from the app, a turn typed in the harness's terminal view, or an entry
   * written before this was recorded): a resume may then find no conversation.
   */
  conversed?: true;
}

export interface AgentPaneEntry {
  agentId: string;
  /** `agent:<agentId>`. */
  key: string;
  state: AgentPaneState;
  /** The daemon's ids for the pane: use them for select, zoom and resize of the pane. */
  paneId: string;
  /** The pane's own runtime session id (what `session.destroy` addresses). */
  sessionId: string;
  windowId: string;
  /** The logical session (window order, active window) the pane lives in. */
  logicalSessionId: string;
  /** `ended` panes only: what the harness resume needs, when main still knows it. */
  resume?: AgentPaneResume;
}

/**
 * `agent:panes-reconcile` answer and `evt:agent-panes` push. `supported` is false for a project whose
 * terminal backend is not the local cockpit mux and for a daemon without the operation (agent tabs then keep
 * today's behaviour; `panes` is empty). Any other failure is not a report: the request rejects (no push), and the
 * renderer keeps the last report it had. `created` lists the agents a reconcile gave a new pane (new last
 * window); empty on every later run.
 */
export interface AgentPanesReport {
  projectId: string;
  supported: boolean;
  /**
   * The daemon is known to create agent panes (one was created on this connection, or the topology already holds
   * one): only then is "start an agent beside this pane" offered. False with `supported` while the daemon was never
   * asked, so an older daemon never shows the action.
   */
  canCreate: boolean;
  panes: AgentPaneEntry[];
  created: string[];
}

/** Where a started agent goes: a split of this daemon pane (absent: a new window). */
export interface AgentPanePlace {
  paneId: string;
  direction?: 'horizontal' | 'vertical';
}
