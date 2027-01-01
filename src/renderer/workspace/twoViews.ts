/**
 * Two views of one session (docs/design/unified-tabs.md "Hand-offs"): an agent tab's native view and
 * the harness TUI in a terminal tab. The transcript stays with the harness, so switching ends one view and
 * opens the SAME session id in the other.
 *
 * Order of operations:
 *  1. every pre-check that can fail without side effects: the terminal backend can run a harness window, the
 *     directory is still approved for that harness, the session id is known and valid;
 *  2. end the view being left, then open the other. "Ended" means the backend's own close RESOLVED (a native
 *     host: `agent:close`; a terminal tab: the mux daemon window destroyed, i.e. the process was sent SIGHUP,
 *     not that it has already exited) and a rejected close means it
 *     did not end: the user stays where they were and the other view is not started. The strip's listing is
 *     never the judge of that (it lags, and is gone entirely when the project is not on screen);
 *  3. a new terminal tab is watched for a short bounded time (it must reach `running` and stay): what is detected
 *     is a refused create, a missing binary, and a harness that exits within the window. A failed one is ended
 *     first, and only then is the first view put back (native: a host resumed with the same session id; TUI: a new
 *     terminal tab that resumes it) with the reason. If it cannot be ended, or a window may exist whose key is
 *     unknown, nothing is restarted. If even the restore fails the message states it and the session is still
 *     reachable from the launcher's picker (Resume) or the harness's own history.
 * What is NOT guaranteed: a crash between ending one view and opening the other leaves neither until Resume; a
 * terminal that is still starting when the bounded watch ends is accepted unconfirmed; a harness that exits
 * LATER (a bad resume id can take several seconds to be refused) leaves the exited terminal, which still offers
 * "Native view" and Resume. A switch that outlives the project being on screen finishes in the background and its
 * failure message is shown when the user returns to the project.
 * One toggle per session at a time: a second request for the same (project, session) is refused while the first runs.
 * Position: the new view takes the strip slot of the one it replaced. The pair is not otherwise linked. The
 * composer draft is held in the link while the TUI shows and restored into the new native tab.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { HARNESS_LABELS, unknownHarness, type HarnessId } from '@shared/agent/types';
import { isBusy } from '@shared/agent/attention';
import { AGY_NO_TERMINAL, harnessHasTerminalView, harnessSwitchesViews, SESSION_ID_RE, type HarnessTerminalSpec } from '@shared/agent/terminalCommand';
import { WindowUnknownError } from './terminalTabsSource';
import type { HarnessTerminalSupport } from '@shared/providers/types';
import { agentCockpit, usePresenceStore } from '../providerClient';
import { createTerminalAt, tabWhenListed } from '../windows/createTerminal';
import { agentSlotKey, useAgentStore } from '../agent/agentStore';
import { useAttentionStore } from '../agent/attentionStore';
import { ownDraftOf, useDraftStore } from '../agent/draftStore';
import { useHarnessStore } from '../agent/harnessStore';
import { useHarnessTabsStore, wasEvicted, type HarnessTabLink } from './harnessTabsStore';
import { muxSliceOf, useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { tabLabelsOf, useTerminalTabLabelsStore } from './terminalTabLabelsStore';
import { useWorkspaceTabsStore } from './workspaceTabsStore';
import type { UnifiedStrip } from './useUnifiedStrip';
import { ipcErrorText } from '../providerClient/ipcError';

export type ToggleResult = { ok: true } | { ok: false; message: string };

const refused = (message: string): ToggleResult => ({ ok: false, message });

/**
 * A turn is running, a request is waiting, or the host may still be starting: the same rule that makes closing an
 * agent tab ask (main's per-host feed is the authority, the mounted pane's view adds to it). A pending tab has no host.
 */
export function agentTabBusy(projectId: string, agentId: string, pendingTab: boolean): boolean {
  const view = useAgentStore.getState().bySlot[agentSlotKey(projectId, agentId)]?.view;
  const fromView = !!view && (view.state === 'running' || view.state === 'waiting' || view.pending.length > 0);
  const fed = useAttentionStore.getState().byProject[projectId]?.byAgent[agentId];
  return !pendingTab && (isBusy(fed) || fromView);
}

/** What the strip needs of the workspace; null when the project is no longer the one on screen. */
export interface TwoViewsHost {
  projectId: string;
  strip: () => UnifiedStrip | null;
}

/**
 * Bounds of the waits (tests shorten them). `settleMs`: how long a terminal must stay running to count as started;
 * a harness that rejects its arguments (a bad resume id) usually exits within about two seconds.
 */
export const twoViewsTiming = { waitMs: 4000, confirmMs: 5000, settleMs: 2500, pollMs: 50 };

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(read: () => T | null, ms = twoViewsTiming.waitMs): Promise<T | null> {
  for (let waited = 0; waited <= ms; waited += twoViewsTiming.pollMs) {
    const found = read();
    if (found !== null) return found;
    await delay(twoViewsTiming.pollMs);
  }
  return null;
}

/**
 * A harness terminal tab that did not start. `tabId` is the tab to end before anything else is restored (null:
 * none of ours remains to end). `mayExist`: a window may be running the session whose key is unknown, so nothing
 * may be restarted.
 */
export class HarnessOpenError extends Error {
  constructor(
    message: string,
    readonly tabId: string | null,
    readonly mayExist = false,
  ) {
    super(message);
    this.name = 'HarnessOpenError';
  }
}

/**
 * End terminal tab `id`: returns null when the backend's close resolved (that is the confirmation: the window is
 * destroyed), else why not. Takes the strip captured NOW, so a project switch during the
 * close does not turn a resolved close into a failure; the listing is not consulted.
 */
export async function endTerminalTab(host: TwoViewsHost, id: string): Promise<string | null> {
  const s = host.strip();
  if (!s) return 'the project is not on screen';
  try {
    // false: the strip knew nothing it could end under this id (it is no terminal tab of this backend), so
    // nothing was ended and the native view must not start on a session a window may still be running.
    if (!(await s.close(id))) return 'that terminal tab is not known to the strip';
    return null;
  } catch (e) {
    return ipcErrorText(e);
  }
}

/**
 * Watch a just-listed harness terminal for a bounded time: it must be reported running and stay so for
 * `settleMs`. Returns when it started (or could not be told apart within `confirmMs`: accepted unconfirmed, or
 * the project changed and the strip cannot be read); throws why it did not.
 */
async function confirmStarted(host: TwoViewsHost, id: string): Promise<void> {
  const began = Date.now();
  let runningSince: number | null = null;
  while (Date.now() - began < twoViewsTiming.confirmMs) {
    const s = host.strip();
    if (!s) return;
    if (!s.tabs.some((t) => t.id === id)) throw new HarnessOpenError('the harness exited right away (its terminal tab ended)', null);
    const health = s.health(id);
    if (health?.state === 'failed') {
      throw new HarnessOpenError(health.detail ? `the terminal failed to start: ${health.detail}` : 'the terminal failed to start', id);
    }
    if (health?.state === 'gone') {
      throw new HarnessOpenError(`the harness exited right away${health.detail ? ` (${health.detail})` : ''}`, id);
    }
    if (health?.state === 'running') {
      runningSince ??= Date.now();
      if (Date.now() - runningSince >= twoViewsTiming.settleMs) return;
    } else {
      runningSince = null;
    }
    await delay(twoViewsTiming.pollMs);
  }
}

/** The label of a TUI tab: recognisable in the strip, and the user can still rename it. */
export const tuiLabel = (harness: HarnessId, title: string): string =>
  title && title !== HARNESS_LABELS[harness] ? `${HARNESS_LABELS[harness]} · ${title}` : `${HARNESS_LABELS[harness]} (terminal)`;

/** The spec for a harness terminal window: resume a known session, or start a new one (Claude records its id). */
export function harnessSpec(harness: HarnessId, cwd: string, sessionId: string | null): HarnessTerminalSpec {
  // No second view of an agy session (decision Q5), new or resumed: main refuses one too.
  if (!harnessHasTerminalView(harness)) throw new Error(AGY_NO_TERMINAL);
  if (sessionId) return { harness, cwd, resume: sessionId };
  switch (harness) {
    case 'claude':
      return { harness, cwd, newSessionId: crypto.randomUUID() };
    case 'codex':
      return { harness, cwd };
    case 'pi':
      // Pi opens exactly this id (`--session-id`); main adds the tool level from the session's record.
      return { harness, cwd, newSessionId: crypto.randomUUID() };
    case 'agy':
      throw new Error(AGY_NO_TERMINAL);
    case 'grok':
      // Main picks a grok session's id and executable; the renderer names neither.
      return { harness, cwd };
    default:
      return unknownHarness(harness);
  }
}

/**
 * Open a harness session in a new terminal tab: create the tab, wait for it, name and link it, put it at `at`
 * (a strip index) when given, and select it. Rejects with why the create failed; nothing is left behind then.
 */
export async function openHarnessTerminalTab(
  host: TwoViewsHost,
  spec: HarnessTerminalSpec,
  title: string,
  opts: { at?: number; draft?: string } = {},
): Promise<string> {
  const first = host.strip();
  if (!first) throw new HarnessOpenError('the project changed', null);
  const before = new Set(first.tabs.filter((t) => t.type === 'terminal').map((t) => t.id));
  let reserved: string | null;
  try {
    reserved = await first.create('terminal', { directory: spec.cwd, harness: spec });
  } catch (e) {
    throw new HarnessOpenError(ipcErrorText(e), null, e instanceof WindowUnknownError);
  }
  const { projectId } = host;
  const sessionId = spec.resume ?? spec.newSessionId ?? null;
  const link = (id: string): void => {
    if (wasEvicted(projectId)) return;
    useTerminalTabLabelsStore.getState().rename(projectId, id, tuiLabel(spec.harness, title));
    useHarnessTabsStore.getState().set(projectId, id, {
      harness: spec.harness,
      sessionId,
      cwd: spec.cwd,
      title,
      draft: opts.draft ?? '',
    });
  };
  // The key the backend reserved names the new tab even before it is listed (and after the project changed).
  // Only a backend that reports none falls back to "the first new terminal tab", which a concurrent tab can win.
  let id: string | null = reserved;
  if (id === null) {
    id = await waitFor(() => {
      const s = host.strip();
      if (!s) return '';
      return s.tabs.find((t) => t.type === 'terminal' && !before.has(t.id) && s.termReady)?.id ?? null;
    });
    if (!id) throw new HarnessOpenError('the terminal tab did not appear', null);
  }
  const reservedId = id;
  const listed = await waitFor(() => {
    const s = host.strip();
    if (!s) return 'away' as const;
    return s.termReady && s.tabs.some((t) => t.id === reservedId) ? ('listed' as const) : null;
  });
  if (listed === 'away') {
    // The project changed while the tab was being created: the terminal exists and runs the session. Link it
    // (the strip of that project is not on screen to place, select or watch it) rather than leave it unowned.
    link(reservedId);
    return reservedId;
  }
  if (listed === null) throw new HarnessOpenError('the terminal tab did not appear', reservedId);
  await confirmStarted(host, reservedId);
  link(reservedId);
  if (spec.harness === 'grok' && sessionId === null) await learnSessionId(projectId, reservedId);
  if (opts.at !== undefined) placeInStrip(host, reservedId, opts.at);
  host.strip()?.select(reservedId);
  return reservedId;
}

/**
 * The session id of a new grok terminal is main's: read it back from the pane's stored spec, so the tab is known to
 * hold the session (the picker's "Show"). Best effort: without it the picker's open is refused by main.
 */
async function learnSessionId(projectId: string, tabId: string): Promise<void> {
  for (const { key } of muxWindowPanes(projectId, tabId.slice(tabId.lastIndexOf(':') + 1))) {
    const info = await agentCockpit.terminal.harnessInfo(key, projectId).catch(() => null);
    const link = useHarnessTabsStore.getState().byProject[projectId]?.[tabId];
    if (info?.harness !== 'grok' || !info.sessionId || !link) continue;
    useHarnessTabsStore.getState().set(projectId, tabId, { ...link, sessionId: info.sessionId });
    return;
  }
}

/**
 * "Open in terminal" on another host than the project folder's (the New agent dialog): main creates the window there
 * (`windows:create`, which runs the harness gate with that host's approval and executable), then the tab is named,
 * linked to its session and shown. Rejects with main's reason; nothing was created then. Once main made the window
 * nothing rejects (a second press would make a second window): a tab not listed yet is recognised when it is.
 */
export async function openHarnessTerminalOnHost(
  projectId: string,
  hostId: string,
  spec: HarnessTerminalSpec,
  title: string,
  stillShown: () => boolean,
  show: (tabId: string) => void,
): Promise<void> {
  const { cwd, toolAccess: _mainSetsIt, ...session } = spec;
  const outcome = await createTerminalAt(projectId, hostId, cwd, stillShown, session);
  if (!outcome.ok) throw new Error(outcome.message);
  const { created } = outcome;
  if (!stillShown()) return;
  const tabId = created.tabId ?? (await tabWhenListed(projectId, created, twoViewsTiming.confirmMs));
  if (!tabId || wasEvicted(projectId)) return;
  const sessionId = spec.resume ?? spec.newSessionId ?? null;
  useTerminalTabLabelsStore.getState().rename(projectId, tabId, tuiLabel(spec.harness, title));
  useHarnessTabsStore.getState().set(projectId, tabId, {
    harness: spec.harness,
    sessionId,
    cwd: created.directory,
    title,
    draft: '',
  });
  if (stillShown()) show(tabId);
  // A new grok session's id is main's: read it from the pane's stored spec, on the pane's own host.
  if (spec.harness === 'grok' && sessionId === null) {
    const info = await agentCockpit.terminal.harnessInfo(created.terminalId, created.scopeId).catch(() => null);
    const link = useHarnessTabsStore.getState().byProject[projectId]?.[tabId];
    if (info?.harness === 'grok' && info.sessionId && link) {
      useHarnessTabsStore.getState().set(projectId, tabId, { ...link, sessionId: info.sessionId });
    }
  }
}

/**
 * Put tab `id` at strip index `at`, counting only the tabs the strip shows NOW. The saved order may still name
 * the tab that was just ended (the strip drops it on its next pass), so the slot is computed from the strip's
 * own list, never from stale saved entries.
 */
function placeInStrip(host: TwoViewsHost, id: string, at: number): void {
  const live = host.strip()?.tabs.map((t) => t.id) ?? [];
  if (!live.includes(id)) return;
  const order = useWorkspaceTabsStore.getState();
  order.setOrder(host.projectId, live);
  order.move(host.projectId, id, at);
}

/**
 * Sessions being toggled right now, by project: one toggle per (project, session) at a time, kept here (not in a
 * component) so it survives a project switch and a workspace remount. The picker reads it to treat the session as
 * open meanwhile.
 */
const EMPTY_SET: ReadonlySet<string> = new Set();
let toggling: Record<string, ReadonlySet<string>> = {};
const toggleListeners = new Set<() => void>();
function setToggling(projectId: string, sessionId: string, on: boolean): void {
  const next = new Set(toggling[projectId] ?? EMPTY_SET);
  if (on) next.add(sessionId);
  else next.delete(sessionId);
  toggling = { ...toggling, [projectId]: next };
  toggleListeners.forEach((l) => l());
}
/** Claim the session for a toggle; null when one is already running for it. Release with the returned function. */
export function beginToggle(projectId: string, sessionId: string): (() => void) | null {
  if (toggling[projectId]?.has(sessionId)) return null;
  setToggling(projectId, sessionId, true);
  return () => setToggling(projectId, sessionId, false);
}
export function useTogglingSessions(projectId: string): ReadonlySet<string> {
  return useSyncExternalStore(
    (l) => {
      toggleListeners.add(l);
      return () => void toggleListeners.delete(l);
    },
    () => toggling[projectId] ?? EMPTY_SET,
  );
}
const alreadySwitching = refused('This session is already being switched.');

/** A failure of a switch whose project was not on screen when it ended: kept until the user is back in it. */
const notices = new Map<string, string>();
export function postToggleNotice(projectId: string, message: string): void {
  notices.set(projectId, message);
}
export function takeToggleNotice(projectId: string): string | null {
  const m = notices.get(projectId) ?? null;
  notices.delete(projectId);
  return m;
}

async function checkReady(projectId: string, harness: HarnessId, cwd: string, needsWindow: boolean): Promise<string | null> {
  if (needsWindow) {
    const support = await agentCockpit.terminal.harnessSupport(projectId);
    if (!support.open) return 'This project cannot run a harness in a terminal tab.';
  }
  const { consented } = await agentCockpit.agent.consentCheck(harness, cwd, projectId);
  if (!consented) {
    return `${HARNESS_LABELS[harness]} is no longer approved to run in ${cwd}. Start a ${HARNESS_LABELS[harness]} session there from the + menu to approve it again.`;
  }
  if (typeof agentCockpit.agent.previewLaunchProfile === 'function' && await agentCockpit.agent.previewLaunchProfile(projectId)) {
    return 'View switching is unavailable while this project uses a named launch profile. The current session stays open.';
  }
  return null;
}

/** Why a grok conversation is not switched between its two views. */
export const GROK_NO_VIEW_SWITCH =
  'A Grok conversation stays in the view it was opened in: close this tab, then open the session from New agent in the other view.';

/** Native -> TUI. The caller has already confirmed while a turn or approval is pending. */
export async function switchToTui(host: TwoViewsHost, agentId: string): Promise<ToggleResult> {
  const { projectId } = host;
  const strip = host.strip();
  const tab = useHarnessStore.getState().byProject[projectId]?.tabs.find((t) => t.agentId === agentId);
  if (!strip || !tab || tab.pending) return refused('This tab has no session to switch.');
  const slot = useAgentStore.getState().bySlot[agentSlotKey(projectId, agentId)];
  const sessionId = slot?.view.session?.sessionId ?? tab.sessionId;
  const harness = tab.harness ?? slot?.harness ?? null;
  const cwd = slot?.cwd ?? tab.cwd ?? null;
  if (!harness || !cwd) return refused('This session has no known directory.');
  if (!harnessHasTerminalView(harness)) return refused('An Antigravity session has no terminal view: it runs in its agent tab only.');
  if (!harnessSwitchesViews(harness)) return refused(GROK_NO_VIEW_SWITCH);
  if (!sessionId) return refused('The harness has not reported this session’s id yet. Try again in a moment.');
  if (!SESSION_ID_RE.test(sessionId)) return refused('This session’s id cannot be opened in a terminal.');
  const release = beginToggle(projectId, sessionId);
  if (!release) return alreadySwitching;
  try {
    // The user's name for the native tab travels as the session's title, so it labels the terminal tab and, held in
    // its link, the native tab again on the way back (the name store keys on the tab id, which changes each way).
    const userName = tabLabelsOf(useTerminalTabLabelsStore.getState(), projectId)[`agent:${agentId}`];
    return await toTui(host, strip, agentId, { harness, cwd, sessionId, title: userName?.trim() || tab.title });
  } finally {
    release();
  }
}

async function toTui(
  host: TwoViewsHost,
  strip: UnifiedStrip,
  agentId: string,
  { harness, cwd, sessionId, title }: { harness: HarnessId; cwd: string; sessionId: string; title: string },
): Promise<ToggleResult> {
  const { projectId } = host;
  try {
    const why = await checkReady(projectId, harness, cwd, true);
    if (why) return refused(why);
  } catch (e) {
    return refused(ipcErrorText(e));
  }
  const at = strip.tabs.findIndex((t) => t.id === `agent:${agentId}`);
  // The user's own draft: a sent message recalled into the box is not carried, the draft it set aside is.
  const draft = ownDraftOf(projectId, agentId);
  // Leave the native view: the session ends for good (the transcript stays with the harness).
  try {
    await agentCockpit.agent.close({ projectId, agentId, switchToTerminal: true });
  } catch (e) {
    return refused(`The native session did not end, so nothing changed: ${ipcErrorText(e)}`);
  }
  useHarnessStore.getState().removeTab(projectId, agentId);
  try {
    await openHarnessTerminalTab(host, { harness, cwd, resume: sessionId }, title, { at: at < 0 ? undefined : at, draft });
    return { ok: true };
  } catch (e) {
    // End the terminal that did not start BEFORE the native view returns: never two live views of one session.
    const failedTab = e instanceof HarnessOpenError ? e.tabId : null;
    if (e instanceof HarnessOpenError && e.mayExist) {
      return refused(
        `The terminal tab may have started (${ipcErrorText(e)}) but could not be located, so the native view was not restored. Look for a terminal tab running the session and close it, then resume it from the + menu’s “New session with options…”.`,
      );
    }
    if (failedTab) {
      const why = await endTerminalTab(host, failedTab);
      if (why) {
        return refused(
          `The terminal tab did not start (${ipcErrorText(e)}) and could not be ended (${why}), so the native view was not restored. Close that terminal tab, then resume the session from the + menu’s “New session with options…”.`,
        );
      }
    }
    // Put the native view back with the same session id, and say what happened.
    try {
      const restored = await agentCockpit.agent.start({ projectId, cwd, harness, resume: sessionId, title });
      useHarnessStore.getState().addTab(projectId, { agentId: restored, title, harness, sessionId, cwd }, true);
      if (draft) useDraftStore.getState().set(projectId, restored, draft);
      useWorkspaceTabsStore.getState().setActive(projectId, `agent:${restored}`);
      return refused(`The terminal tab could not start (${ipcErrorText(e)}); the native view was restored.`);
    } catch (e2) {
      return refused(
        `The terminal tab could not start (${ipcErrorText(e)}) and the native view could not be restarted (${ipcErrorText(e2)}). The session is intact: resume it from the + menu’s “New session with options…”.`,
      );
    }
  }
}

/** TUI -> native: end the harness terminal, then start a native host with the SAME session id in the same directory. */
export async function switchToNative(host: TwoViewsHost, tabId: string): Promise<ToggleResult> {
  const { projectId } = host;
  const strip = host.strip();
  const link: HarnessTabLink | undefined = useHarnessTabsStore.getState().byProject[projectId]?.[tabId];
  if (!strip || !link) return refused('This terminal tab is not a harness session.');
  if (!harnessSwitchesViews(link.harness)) return refused(GROK_NO_VIEW_SWITCH);
  if (!link.sessionId) {
    return refused('This window did not record its session id, so it cannot be opened in the native view.');
  }
  const release = beginToggle(projectId, link.sessionId);
  if (!release) return alreadySwitching;
  try {
    return await toNative(host, strip, tabId, link, link.sessionId);
  } finally {
    release();
  }
}

async function toNative(host: TwoViewsHost, strip: UnifiedStrip, tabId: string, link: HarnessTabLink, sessionId: string): Promise<ToggleResult> {
  const { projectId } = host;
  try {
    const why = await checkReady(projectId, link.harness, link.cwd, false);
    if (why) return refused(why);
  } catch (e) {
    return refused(ipcErrorText(e));
  }
  const at = strip.tabs.findIndex((t) => t.id === tabId);
  // The native host starts once the backend's close RESOLVED (daemon destroy awaited); a failure
  // keeps the TUI and the link. A project switch meanwhile does not undo a resolved close: the switch completes.
  const notEnded = await endTerminalTab(host, tabId);
  if (notEnded) return refused(`The terminal tab did not end, so nothing changed and the native view was not started: ${notEnded}`);
  useHarnessTabsStore.getState().remove(projectId, tabId);
  const { harness, cwd, title, draft } = link;
  let agentId: string;
  try {
    // Consent is enforced again by main on agent:start.
    agentId = await agentCockpit.agent.start({ projectId, cwd, harness, resume: sessionId, title });
    useHarnessStore.getState().addTab(projectId, { agentId, title, harness, sessionId, cwd }, true);
    if (draft) useDraftStore.getState().set(projectId, agentId, draft);
    useWorkspaceTabsStore.getState().setActive(projectId, `agent:${agentId}`);
  } catch (e) {
    try {
      await openHarnessTerminalTab(host, { harness, cwd, resume: sessionId }, title, { at: at < 0 ? undefined : at, draft });
      return refused(`The native view could not start (${ipcErrorText(e)}); the terminal tab was restored.`);
    } catch (e2) {
      return refused(
        `The native view could not start (${ipcErrorText(e)}) and the terminal tab could not be reopened (${ipcErrorText(e2)}). The session is intact: resume it from the + menu’s “New session with options…”.`,
      );
    }
  }
  // The strip's own snapshot lags the store by a render: place the tab once the strip lists it, never from a stale read
  // (a project that is not on screen has no strip to place it in).
  if (at >= 0) {
    const key = `agent:${agentId}`;
    const listed = await waitFor(() => {
      const s = host.strip();
      return !s ? ('away' as const) : s.tabs.some((t) => t.id === key) ? ('listed' as const) : null;
    }, 1500);
    if (listed === 'listed') placeInStrip(host, key, at);
  }
  return { ok: true };
}

const supportCache = new Map<string, HarnessTerminalSupport>();
/**
 * Lookups of mux windows (`project tab`) -> attempts made. A plain terminal answers null once and is never asked
 * again; a lookup that FAILED is retried on a later topology change, up to `MAX_LOOKUPS`.
 */
const asked = new Map<string, number>();
const inFlight = new Set<string>();
const SETTLED = Number.MAX_SAFE_INTEGER;
const MAX_LOOKUPS = 3;
const NONE: HarnessTerminalSupport = { open: false, resume: false };

/**
 * Whether the terminal backend of a terminal scope (a project id, or the scope of its presence on another host) can
 * run a harness window (and resume one): asked of main when `enabled`. A remote scope is enabled only while connected
 * (asking connects nothing that is down, and each connect is asked again); false while not enabled or unknown.
 */
export function useHarnessTerminalSupport(projectId: string, enabled: boolean): HarnessTerminalSupport {
  const key = projectId;
  const [answer, setAnswer] = useState<{ key: string; support: HarnessTerminalSupport } | null>(() => {
    const cached = supportCache.get(key);
    return cached ? { key, support: cached } : null;
  });
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    agentCockpit.terminal.harnessSupport(projectId).then(
      (support) => {
        // The cache only seeds the FIRST render of a later mount (every mount asks again and its own answer wins).
        // Only a fully known answer from a backend that can open a harness window is kept; an unknown one, or one that cannot open a harness window, is never kept.
        if (support.open && !support.resumeUnknown) supportCache.set(key, support);
        if (live) setAnswer({ key, support });
      },
      () => {
        if (live) setAnswer({ key, support: NONE });
      },
    );
    return () => {
      live = false;
    };
  }, [projectId, enabled, key]);
  if (!enabled) return NONE;
  return answer?.key === key ? answer.support : (supportCache.get(key) ?? NONE);
}

/** Tests: whether no switch is in flight (a test must not leave one running into the next). */
export const switchesIdleForTest = (): boolean => Object.values(toggling).every((set) => set.size === 0);

/** Tests: forget what was learned about harness support, which windows were already asked about, and any switch in flight. */
export function resetHarnessTerminalSupportCache(): void {
  supportCache.clear();
  asked.clear();
  toggling = {};
  notices.clear();
}

/** A mux window's panes as the daemon topology lists them (empty when the tab is not a mux window). */
function muxWindowPanes(projectId: string, windowId: string): Array<{ key: string; exited: boolean }> {
  const { snapshot } = muxSliceOf(useMuxTopologyStore.getState(), projectId);
  for (const session of snapshot.sessions) {
    const window = session.windows.find((w) => w.windowId === windowId);
    // An agent pane is not a terminal and runs no harness terminal: it never counts as the window's panes here.
    if (window) return window.panes.filter((p) => p.kind !== 'agent').map((p) => ({ key: p.key, exited: p.exited }));
  }
  return [];
}

/**
 * After a renderer reload the link store is empty, but the mux daemon still holds each harness window's stored
 * spec: ask main once per window and rebuild the link, so a harness window is recognised (switch to native,
 * Resume, the picker's "already open") across a reload, for EVERY mux window, not only the one on screen. Main
 * re-validates what the daemon returns; a plain terminal answers null and is not asked again; a failed lookup is
 * retried on the next topology change (a few times).
 */
export function useMuxHarnessRecognition(
  projectId: string,
  windows: ReadonlyArray<{ tabId: string; windowId: string }>,
  enabled: boolean,
): void {
  const slice = useMuxTopologyStore((s) => s.byProject[projectId]);
  const links = useHarnessTabsStore((s) => s.byProject[projectId]);
  useEffect(() => {
    if (!enabled || !slice?.loaded) return;
    for (const { tabId, windowId } of windows) {
      if (links?.[tabId]) continue;
      if ((asked.get(`${projectId} ${tabId}`) ?? 0) >= MAX_LOOKUPS) continue;
      recognise(projectId, tabId, projectId, muxWindowPanes(projectId, windowId).map((p) => p.key));
    }
  }, [projectId, windows, links, enabled, slice]);
}

/** Ask main which of a window's panes (of the terminal scope `scopeId`) runs a harness, and link its tab. */
function recognise(projectId: string, tabId: string, scopeId: string, keys: string[]): void {
  const once = `${projectId} ${tabId}`;
  if (keys.length === 0 || inFlight.has(once)) return;
  inFlight.add(once);
  void (async () => {
    let failed = false;
    let found = false;
    for (const key of keys) {
      try {
        const info = await agentCockpit.terminal.harnessInfo(key, scopeId);
        if (!info) continue;
        useHarnessTabsStore.getState().set(projectId, tabId, {
          harness: info.harness,
          sessionId: info.sessionId || null,
          cwd: info.cwd,
          title: HARNESS_LABELS[info.harness],
          draft: '',
        });
        found = true;
        break;
      } catch {
        // An older main, or a transient failure: not proof of a plain terminal; retried later.
        failed = true;
      }
    }
    inFlight.delete(once);
    asked.set(once, found || !failed ? SETTLED : (asked.get(once) ?? 0) + 1);
  })();
}

/**
 * The same recognition for the windows on other hosts (tab id, the presence's terminal scope, the record's pane key).
 * Only a connected presence whose topology was read is asked: nothing is connected to learn this.
 */
export function useOffHomeHarnessRecognition(
  projectId: string,
  windows: ReadonlyArray<{ tabId: string; scopeId: string; paneKey: string }>,
): void {
  const slices = useMuxTopologyStore((s) => s.byProject);
  const statuses = usePresenceStore((s) => s.statuses);
  const links = useHarnessTabsStore((s) => s.byProject[projectId]);
  useEffect(() => {
    for (const { tabId, scopeId, paneKey } of windows) {
      if (links?.[tabId] || (asked.get(`${projectId} ${tabId}`) ?? 0) >= MAX_LOOKUPS) continue;
      if (statuses[scopeId]?.state !== 'connected' || !slices[scopeId]?.loaded) continue;
      const window = muxSliceOf(useMuxTopologyStore.getState(), scopeId)
        .snapshot.sessions.flatMap((s) => s.windows)
        .find((w) => w.panes.some((p) => p.key === paneKey));
      if (!window) continue;
      recognise(projectId, tabId, scopeId, window.panes.filter((p) => p.kind !== 'agent').map((p) => p.key));
    }
  }, [projectId, windows, links, slices, statuses]);
}

/**
 * The key of the exited (recovered) pane of this mux window that has a recorded harness spec, when the window is
 * a harness window that can be resumed. A window with a plain shell pane that also exited is not resumable
 * through it: only a pane main recognises as a harness pane counts.
 */
export function useResumablePaneKey(projectId: string, windowId: string | null, linked: boolean, canResume: boolean): string | null {
  // `projectId` is the terminal scope the window runs in; window ids repeat across scopes.
  const at = `${projectId} ${windowId}`;
  const slice = useMuxTopologyStore((s) => s.byProject[projectId]);
  const [key, setKey] = useState<{ at: string; key: string | null } | null>(null);
  const exitedKeys = !linked || !canResume || !windowId || !slice ? [] : muxWindowPanes(projectId, windowId).filter((p) => p.exited).map((p) => p.key);
  const joined = exitedKeys.join('\n');
  useEffect(() => {
    if (!windowId || exitedKeys.length === 0) {
      setKey(null);
      return;
    }
    let live = true;
    void (async () => {
      for (const candidate of exitedKeys) {
        try {
          // Grok has no resume in place.
          const info = await agentCockpit.terminal.harnessInfo(candidate, projectId);
          if (info && info.harness !== 'grok') {
            if (live) setKey({ at, key: candidate });
            return;
          }
        } catch {
          /* not provably a harness pane: skip */
        }
      }
      if (live) setKey({ at, key: null });
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `joined` is the content of `exitedKeys`
  }, [projectId, windowId, joined]);
  return windowId && key?.at === at && exitedKeys.includes(key.key ?? '') ? key.key : null;
}

/** Start the recorded session again in a recovered window, then refresh the topology so the exited mark clears. */
export async function resumeHarnessWindow(scopeId: string, paneKey: string, projectId = scopeId): Promise<ToggleResult> {
  const release = beginToggle(projectId, paneKey);
  if (!release) return alreadySwitching;
  try {
    await agentCockpit.terminal.harnessResume(paneKey, scopeId);
    const snapshot = await agentCockpit.muxSessions.topology(scopeId);
    useMuxTopologyStore.getState().commit(scopeId, snapshot);
    return { ok: true };
  } catch (e) {
    return refused(ipcErrorText(e));
  } finally {
    release();
  }
}
