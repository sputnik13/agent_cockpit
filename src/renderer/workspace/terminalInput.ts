/**
 * Types text at the prompt of a terminal tab's ACTIVE pane through the same path a user's paste takes:
 * `PaneRenderer.paste` (xterm's own paste handler or wterm's), whose output reaches the pane through
 * `terminalRegistry`'s `onData` wiring (`terminal.write(key, data, 'input', projectId)`), keyed by the
 * window's active pane's terminal key.
 *
 * Bracketed-paste markers are the renderer's, added only while the pane's application enabled DECSET 2004;
 * nothing here adds a marker or a newline. A pane that is not showing may have no live renderer yet; the
 * caller's `reveal` shows the tab (never creating a renderer here, which would open a session on a guess),
 * and this waits briefly for the renderer to exist.
 *
 * Refused where one keystroke stream would reach more than the chosen pane: a mux pane with input broadcast
 * on. The daemon's inventory is read for that pane, and an inventory that cannot be read, or that does not list the
 * pane, refuses (fail closed).
 *
 * A terminal tab runs in one presence of the project: the project folder's (addressed by the project id), or the
 * one on another of its hosts (addressed by that presence's scope id, {@link AwayTerminal}). Every lookup here (the
 * topology, the inventory rows, the live renderer) is of that one presence: pane keys repeat across daemons, so a
 * row or a renderer of another presence is never read for it.
 */
import * as terminalRegistry from '../terminal/terminalRegistry';
import { muxSliceOf, useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { muxTabState } from '../terminal/muxTabState';
import { isAgentPane, orderedMuxWindows } from '../terminal/muxTopologyModel';
import { agentCockpit } from '../providerClient';
import type { PaneRenderer } from '../terminal/paneRenderer';
import type { HandoffResult } from './handoff';
import type { TabKey } from './workspaceTabsStore';
import { ipcErrorText } from '../providerClient/ipcError';

type TerminalTabKey = TabKey & { kind: 'terminal' };

/**
 * A terminal tab that does not run on the project folder's host, as main's window record names it: the terminal
 * scope its presence is addressed by, and the pane key of the window's first terminal pane (which finds the window
 * in that presence's topology).
 */
export interface AwayTerminal {
  scopeId: string;
  paneKey: string;
}

const fail = (reason: Extract<HandoffResult, { ok: false }>['reason'], message: string): HandoffResult => ({
  ok: false,
  reason,
  message,
});

const GONE = fail('tab-gone', 'That terminal tab was closed. Choose another one.');
const NOT_READY = fail('failed', 'The terminal is not ready yet. Try again in a moment.');

/** How long a renderer is awaited after the tab is shown (it is created as the pane mounts). */
const RENDERER_WAIT_MS = 2500;
const RENDERER_POLL_MS = 40;

/** A resolved pane: how to find its renderer, or why it cannot be used. */
type Resolved = { ok: true; find: () => { renderer: PaneRenderer } | undefined } | { ok: false; result: HandoffResult };

const AGENT_PANE_REFUSAL = fail(
  'refused',
  'The selected pane of that window is an agent, not a terminal. Select a terminal pane in that window first.',
);

const VENDOR_PANE_REFUSAL = fail(
  'refused',
  'The selected pane of that window runs Grok, where the text would be a prompt to the model. Choose a shell terminal.',
);

const BROADCAST_ON = fail(
  'refused',
  'Input broadcast is on for that pane, so the text would be typed into several panes. Turn it off first.',
);
/** A tab whose window record is not known (it still waits for its host, or its record was just removed). */
const NOT_RESOLVED = fail('unavailable', 'That terminal tab is not open on its host right now, so nothing was typed.');
const UNREAD = fail('unavailable', 'The terminal session list could not be read, so the tab was not typed into.');
const BROADCAST_UNKNOWN = fail(
  'unavailable',
  'Whether input broadcast is on for that pane is not known yet, so the tab was not typed into. Try again in a moment.',
);

async function resolveMux(projectId: string, tab: TerminalTabKey): Promise<Resolved> {
  const { snapshot } = muxSliceOf(useMuxTopologyStore.getState(), projectId);
  const session =
    snapshot.sessions.find((s) => s.sessionId === snapshot.activeSessionId) ?? snapshot.sessions[0];
  const window = session ? orderedMuxWindows(session).find((w) => w.windowId === tab.id) : undefined;
  if (!window) return { ok: false, result: GONE };
  const pane = window.panes.find((p) => p.paneId === window.activePaneId) ?? window.panes[0];
  if (!pane || (pane.exited && !isAgentPane(pane))) return { ok: false, result: GONE };
  // An agent pane is never a typing target: its body is not a terminal. Not redirected to another pane of the
  // window either (the text would land where the user did not point): the refusal says how to proceed.
  if (isAgentPane(pane)) return { ok: false, result: AGENT_PANE_REFUSAL };
  // Nor a grok pane: a command typed there is a prompt to the model.
  if (pane.vendor) return { ok: false, result: VENDOR_PANE_REFUSAL };
  // Fail closed: broadcast must be positively known to be off. The inventory failing, this project's part of it
  // being unreadable (main names it, its rows absent) or the pane missing from it (a split the daemon has not
  // listed yet) leaves broadcast unknown, never "off".
  let broadcast: boolean | undefined;
  try {
    const inventory = await agentCockpit.muxSessions.inventory();
    if (inventory.unreadProjectIds.includes(projectId)) return { ok: false, result: UNREAD };
    broadcast = muxTabState(inventory.sessions, projectId).broadcast[pane.key];
  } catch {
    return { ok: false, result: UNREAD };
  }
  if (broadcast === undefined) return { ok: false, result: BROADCAST_UNKNOWN };
  if (broadcast) return { ok: false, result: BROADCAST_ON };
  return { ok: true, find: () => terminalRegistry.peek(projectId, 'terminal', pane.key) };
}

/**
 * The same resolution for a window in another presence of the project. Its broadcast state is read from that
 * presence's own rows of the every-presence listing (`muxSessions.list`, each row of such a presence carrying its
 * scope id): a listing that fails, or that holds no row of this scope for the pane, leaves broadcast unknown and
 * refuses. A row with another scope id, or with none (the project folder's presence), is never this pane's.
 */
async function resolveAway(away: AwayTerminal): Promise<Resolved> {
  const { snapshot } = muxSliceOf(useMuxTopologyStore.getState(), away.scopeId);
  const window = snapshot.sessions.flatMap((s) => s.windows).find((w) => w.panes.some((p) => p.key === away.paneKey));
  if (!window) return { ok: false, result: GONE };
  const pane = window.panes.find((p) => p.paneId === window.activePaneId) ?? window.panes[0];
  if (!pane || (pane.exited && !isAgentPane(pane))) return { ok: false, result: GONE };
  if (isAgentPane(pane)) return { ok: false, result: AGENT_PANE_REFUSAL };
  if (pane.vendor) return { ok: false, result: VENDOR_PANE_REFUSAL };
  let broadcast: boolean | undefined;
  try {
    const rows = await agentCockpit.muxSessions.list();
    broadcast = rows.find((r) => r.scopeId === away.scopeId && r.key === pane.key)?.broadcast;
  } catch {
    return { ok: false, result: UNREAD };
  }
  if (broadcast === undefined) return { ok: false, result: BROADCAST_UNKNOWN };
  if (broadcast) return { ok: false, result: BROADCAST_ON };
  return { ok: true, find: () => terminalRegistry.peek(away.scopeId, 'terminal', pane.key) };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Type `text` at the prompt of `tab`'s active pane. `reveal` shows the tab (without moving focus) and is
 * called only when the pane has no renderer yet. `away` names the presence of a tab that does not run on the project
 * folder's host; such a tab with no `away` is refused (its window is not known). Which tabs a hand-off may reach is
 * the caller's rule (the tabs on the host the hand-off comes from); this only types where it was addressed.
 * Resolves a typed outcome; never throws.
 */
export async function typeAtPrompt(
  projectId: string,
  tab: TerminalTabKey,
  text: string,
  reveal: () => void,
  away?: AwayTerminal,
): Promise<HandoffResult> {
  if (tab.backend === 'host' && !away) return NOT_RESOLVED;
  try {
    const resolved = tab.backend === 'host' && away ? await resolveAway(away) : await resolveMux(projectId, tab);
    if (!resolved.ok) return resolved.result;
    let found = resolved.find();
    if (!found) {
      reveal();
      for (let waited = 0; !found && waited < RENDERER_WAIT_MS; waited += RENDERER_POLL_MS) {
        await sleep(RENDERER_POLL_MS);
        found = resolved.find();
      }
      if (!found) return NOT_READY;
    }
    // wterm boots its core asynchronously; its paste mode flag is only meaningful after that.
    await found.renderer.ready();
    found.renderer.paste(text);
    return { ok: true };
  } catch (err) {
    return fail('failed', ipcErrorText(err));
  }
}
