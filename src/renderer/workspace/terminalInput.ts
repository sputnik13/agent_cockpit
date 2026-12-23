/**
 * Types text at the prompt of a terminal tab's ACTIVE pane, on each terminal backend, through the same
 * path a user's paste takes: `PaneRenderer.paste` (xterm's own paste handler or wterm's), whose output
 * reaches the pane through the pane's own `onData` wiring:
 *
 * - control-mode: `controlPaneRegistry`'s `onData` -> `tmuxStore.sendInput(projectId, paneId, ...)` ->
 *   main's chunked `send-keys -H` (CLAUDE.md "Control-mode input is chunked by SIZE only"); the pane is
 *   resolved by an explicitly addressed `display-message` (CLAUDE.md "tmux control commands must be
 *   explicitly addressed"), never from the ambient active window;
 * - session-per-tab: `terminalRegistry`'s `onData` -> `terminal.write(key, data, 'input', projectId)`;
 * - cockpit-mux: the same registry, keyed by the window's active pane's terminal key.
 *
 * Bracketed-paste markers are the renderer's, added only while the pane's application enabled DECSET 2004;
 * nothing here adds a marker or a newline. A pane that is not showing has no live renderer on a backend
 * that creates it lazily; the caller's `reveal` shows the tab (never creating a renderer here, which would
 * open or seed a session on a guess), and this waits briefly for the renderer to exist.
 *
 * Refused where one keystroke stream would reach more than the chosen pane, or would not be typed text:
 * a mux pane with input broadcast on, a tmux pane whose window synchronizes panes, and a tmux pane in a
 * mode (copy-mode reads the first byte as a command, possibly a plugin's copy-pipe). On both tmux
 * backends the state is read from tmux for that exact pane and an unreadable answer refuses.
 */
import { useTmuxStore } from '../tmux/tmuxStore';
import * as controlRegistry from '../tmux/controlPaneRegistry';
import * as terminalRegistry from '../terminal/terminalRegistry';
import { muxSliceOf, useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { muxTabState } from '../terminal/muxTabState';
import { isAgentPane, orderedMuxWindows } from '../terminal/muxTopologyModel';
import { agentCockpit } from '../providerClient';
import type { PaneRenderer } from '../tmux/paneRenderer';
import type { HandoffResult } from './handoff';
import type { TabKey } from './workspaceTabsStore';

type TerminalTabKey = TabKey & { kind: 'terminal' };

const WINDOW_ID = /^@\d+$/;
const PANE_ID = /^%\d+$/;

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
type Resolved =
  | { ok: true; find: () => { renderer: PaneRenderer } | undefined; recheck?: () => Promise<HandoffResult | null> }
  | { ok: false; result: HandoffResult };

const AGENT_PANE_REFUSAL = fail(
  'refused',
  'The selected pane of that window is an agent, not a terminal. Select a terminal pane in that window first.',
);
const SYNC_REFUSAL = fail(
  'refused',
  'Input is synchronized across the panes of that tab, so the text would be typed into all of them. Turn synchronize-panes off first.',
);
const MODE_REFUSAL = fail(
  'refused',
  'That pane is in copy mode (or another tmux mode), where typed text is read as commands. Leave the mode (press q or Escape in it) first.',
);
const UNREADABLE = fail(
  'refused',
  'Could not tell whether that pane is in copy mode or synchronized, so the text was not typed into it.',
);

/** Fail closed: only the exact flags "0" (and "0") let text through; anything else is a refusal. */
function paneGate(synchronized: string | undefined, inMode: string | undefined): HandoffResult | null {
  if ((synchronized !== '0' && synchronized !== '1') || (inMode !== '0' && inMode !== '1')) return UNREADABLE;
  if (synchronized === '1') return SYNC_REFUSAL;
  if (inMode === '1') return MODE_REFUSAL;
  return null;
}

async function queryControl(
  projectId: string,
  tab: TerminalTabKey,
): Promise<{ paneId: string } | { result: HandoffResult }> {
  let reply;
  try {
    // A window id targets that window's active pane.
    reply = await useTmuxStore
      .getState()
      .command(`display-message -p -t ${tab.id} '#{pane_id} #{pane_synchronized} #{pane_in_mode}'`, projectId);
  } catch {
    return { result: fail('unavailable', 'The terminal session is not reachable.') };
  }
  const [paneId, synchronized, inMode] = (reply.lines[0] ?? '').trim().split(/\s+/);
  if (reply.error || !paneId || !PANE_ID.test(paneId)) return { result: GONE };
  const refusal = paneGate(synchronized, inMode);
  return refusal ? { result: refusal } : { paneId };
}

async function resolveControl(projectId: string, tab: TerminalTabKey): Promise<Resolved> {
  if (!WINDOW_ID.test(tab.id)) return { ok: false, result: GONE };
  const first = await queryControl(projectId, tab);
  if ('result' in first) return { ok: false, result: first.result };
  const { paneId } = first;
  return {
    ok: true,
    find: () => controlRegistry.peek(projectId, paneId),
    // After a wait for the renderer the pane may have entered a mode or become another pane.
    recheck: async () => {
      const again = await queryControl(projectId, tab);
      if ('result' in again) return again.result;
      return again.paneId === paneId ? null : GONE;
    },
  };
}

/**
 * Session-per-tab is a real tmux client (mouse on), so its pane may be in copy-mode or have synchronized
 * panes just like a control-mode one. Main asks tmux for exactly that session; local projects only, and
 * "cannot be known" (a remote host, no tmux, a failed call) refuses like the mux's unreadable inventory.
 */
async function sessionGate(projectId: string, tab: TerminalTabKey): Promise<HandoffResult | null> {
  let state;
  try {
    state = await agentCockpit.terminal.paneState(tab.id, projectId);
  } catch {
    return UNREADABLE;
  }
  if (!state) return UNREADABLE;
  return paneGate(state.synchronized ? '1' : '0', state.inMode ? '1' : '0');
}

async function resolveSession(projectId: string, tab: TerminalTabKey): Promise<Resolved> {
  const refusal = await sessionGate(projectId, tab);
  if (refusal) return { ok: false, result: refusal };
  return {
    ok: true,
    find: () => terminalRegistry.peek(projectId, 'terminal', tab.id),
    recheck: () => sessionGate(projectId, tab),
  };
}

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
  // Fail closed: when the daemon's inventory cannot be read, broadcast cannot be ruled out.
  let broadcast: boolean | undefined;
  try {
    broadcast = muxTabState(await agentCockpit.muxSessions.list(), projectId).broadcast[pane.key];
  } catch {
    return { ok: false, result: fail('unavailable', 'The terminal session list could not be read, so the tab was not typed into.') };
  }
  if (broadcast) {
    return {
      ok: false,
      result: fail('refused', 'Input broadcast is on for that pane, so the text would be typed into several panes. Turn it off first.'),
    };
  }
  return { ok: true, find: () => terminalRegistry.peek(projectId, 'terminal', pane.key) };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Type `text` at the prompt of `tab`'s active pane. `reveal` shows the tab (without moving focus) and is
 * called only when the pane has no renderer yet. Resolves a typed outcome; never throws.
 */
export async function typeAtPrompt(
  projectId: string,
  tab: TerminalTabKey,
  text: string,
  reveal: () => void,
): Promise<HandoffResult> {
  // A window on another host (P4.5) is never a hand-off target in this build.
  if (tab.backend === 'host') return { ok: false, reason: 'unavailable', message: 'That terminal is on another host.' };
  try {
    const resolved =
      tab.backend === 'control'
        ? await resolveControl(projectId, tab)
        : tab.backend === 'mux'
          ? await resolveMux(projectId, tab)
          : await resolveSession(projectId, tab);
    if (!resolved.ok) return resolved.result;
    let found = resolved.find();
    if (!found) {
      reveal();
      for (let waited = 0; !found && waited < RENDERER_WAIT_MS; waited += RENDERER_POLL_MS) {
        await sleep(RENDERER_POLL_MS);
        found = resolved.find();
      }
      if (!found) return NOT_READY;
      const changed = await resolved.recheck?.();
      if (changed) return changed;
    }
    // wterm boots its core asynchronously; its paste mode flag is only meaningful after that.
    await found.renderer.ready();
    found.renderer.paste(text);
    return { ok: true };
  } catch (err) {
    return fail('failed', err instanceof Error ? err.message : String(err));
  }
}
