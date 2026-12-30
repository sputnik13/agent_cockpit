/**
 * The unified tab strip's model hook (docs/design/unified-tabs.md
 * "Tab model and strip composition"). Store-only and derived: it gathers the
 * home terminal adapter (the cockpit mux) plus the harness store's agent tabs,
 * composes them with the saved per-project order, persists the composed order back,
 * and tracks the active tab id in `workspaceTabsStore`. It issues no IPC beyond
 * what the adapters and `agent.close` already do.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentAttentionState } from '@shared/agent/attention';
import { HARNESS_LABELS, type HarnessId } from '@shared/agent/types';
import type { HarnessTerminalSpec } from '@shared/agent/terminalCommand';
import type { ConnectionState } from '@shared/providers/types';
import type { TerminalWindowInfo } from '@shared/windows';
import { agentCockpit, usePresenceStore } from '../providerClient';
import { selectTerminalWindows, selectTerminalWindowsLoaded, useTerminalWindowsStore, refreshTerminalWindows } from '../windows/terminalWindowsStore';
import { selectTerminalFolders, startedInByWindow, useTerminalFoldersStore } from '../windows/terminalFoldersStore';
import { tabHints } from './tabHints';
import { presenceScopeId, tabOffline } from '../presence/presence';
import { isWaitingTabKey, selectWaitingTabs, useWaitingTabsStore } from '../windows/waitingTabsStore';
import { isOffHomeTabId, offHomeLabel, offHomeTabKey, recordOfTab, windowIdOfRecord } from '../windows/offHomeTabs';
import { muxSliceOf, useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { MuxPanelCatchingUpError, muxTabActionsFor } from '../terminal/muxTabActions';
import { useNavigationStore } from './navigationStore';
import { emptyHarnessSlice, useHarnessStore } from '../agent/harnessStore';
import { selectAgentWindowFacts, selectAgentWindows, useAgentWindowsStore } from '../agent/agentWindowsStore';
import { agentSlotKey, useAgentStore } from '../agent/agentStore';
import { selectProjectAttention, useAttentionStore } from '../agent/attentionStore';
import { renameAgentTab } from '../agent/renameAgentTab';
import { terminalTabsSource, type TerminalHealth, type TerminalTabsList, type TerminalTabsSource } from './terminalTabsSource';
import { useHomeWorktree } from '../worktree/worktreeStore';
import { branchForPath } from '../worktree/branchFor';
import { tabLabelsOf, useTerminalTabLabelsStore } from './terminalTabLabelsStore';
import { useHarnessTabsStore } from './harnessTabsStore';
import { selectAgentPane, useAgentPlacement, type AgentPlacementView } from './useAgentPlacement';
import {
  DEFAULT_TERMINAL_LABEL,
  composeStrip,
  emptyTabsSlice,
  loadTabsSlice,
  tabKeyId,
  useWorkspaceTabsStore,
  type TabKey,
  type TerminalBackendId,
} from './workspaceTabsStore';
import { ipcErrorText } from '../providerClient/ipcError';

export type StripTabType = 'terminal' | 'agent';

export interface StripTab {
  key: TabKey;
  /** {@link tabKeyId} of `key`. */
  id: string;
  label: string;
  type: StripTabType;
  /** Terminal tabs: the backend that owns it. */
  backend?: TerminalBackendId;
  /** Agent tabs: the harness. */
  harness?: HarnessId | null;
  /** Agent tabs: no session host yet (the "Start this session?" state). */
  pending?: boolean;
  /** Agent tabs: what the host is doing, from main's per-host feed (absent until it reports). */
  attention?: AgentAttentionState;
  /** Agent tabs: the first waiting request's title while the tab needs the user. */
  attentionTitle?: string | null;
  /** Agent tabs: main is starting the session again on the project's connect (from the per-host feed). */
  restoring?: true;
  /**
   * Where the tab runs (shown in its tooltip): an agent's session directory; a terminal's own folder (the one it
   * was started in, else the project's own folder when that is not known).
   */
  directory?: string | null;
  /** A terminal on the project folder's host: the folder it was started in, when main kept it. */
  startedIn?: string;
  /** The folder's short name, set only where it tells this tab from another that reads alike on the same host. */
  folderHint?: string;
  /** The branch of that directory (a worktree's); null/absent where unknown. */
  branch?: string | null;
  /** Agent tabs on the cockpit mux: the agent's pane sits in a terminal window's split, so its body is that window's. */
  inSplit?: true;
  /**
   * A project whose windows are on two or more hosts: the host the tab's window runs on and that
   * window's connection state (an agent or home terminal: the project's own; an off-home window: its attachment's).
   * Absent for a project on one host, which looks as it did.
   */
  host?: { hostId: string; state: ConnectionState | null };
  /** The tab's host is not connected: struck through; its body is the offline card. */
  offline?: true;
  /**
   * A terminal that waits for its host (`windows/waitingTabsStore.ts`): accepted, not created yet. `ended`: main
   * refused it once the host was connected, and `message` says why.
   */
  waiting?: { phase: 'waiting' | 'opening' | 'ended'; message?: string };
  /** An off-home terminal window: the terminal scope its terminal and mux calls are addressed by. */
  scopeId?: string;
}

export type NewTabKind = 'terminal' | HarnessId;

export interface UnifiedStrip {
  tabs: StripTab[];
  activeId: string | null;
  select: (id: string) => void;
  /**
   * Create a tab in the launching tab's directory (see `launchDirectory`). Agent kinds are
   * delegated to `options.onCreateAgent`, which receives that directory. An explicit `directory` (a
   * hand-off opening a terminal for one agent) replaces the launching tab's. `harness` makes a terminal tab run
   * that harness session in place of the shell (its directory is the spec's); a refusal rejects. Resolves to the
   * created terminal tab's strip id when known: for a harness create it is the id the backend reserved, returned
   * even when the project changed meanwhile or the tab is not listed yet, so the caller can still end it; null
   * when no terminal tab was created.
   */
  create: (kind: NewTabKind, opts?: { directory?: string; harness?: HarnessTerminalSpec }) => Promise<string | null>;
  /** How the harness terminal tab `id` is doing (a hand-off confirms the TUI really started); null where unknown. */
  health: (id: string) => TerminalHealth | null;
  /**
   * The directory a new tab on the project folder's host should open in: the active tab's (an agent tab's session
   * directory; a terminal tab's own folder when main kept it), else `options.defaultDirectory`
   * (the project or active worktree directory), else null.
   */
  launchDirectory: () => Promise<string | null>;
  /** True once the terminal backend's tab list is loaded and the project is connected. */
  termReady: boolean;
  /** Why the terminal backend's tab list could not be read (the strip then lists no terminal tabs); null when it can. */
  listError: string | null;
  /** Resolves false for an unknown id. */
  close: (id: string) => Promise<boolean>;
  rename: (id: string, name: string) => Promise<void>;
  /** Move tab `id` to strip position `toIndex`. */
  move: (id: string, toIndex: number) => void;
  /** Where the cockpit mux places the project's agents (all empty off the mux or for an older daemon). */
  placement: AgentPlacementView;
}

export interface UnifiedStripOptions {
  /** `directory` is the launching tab's directory (or the default one), null when unknown. */
  onCreateAgent?: (harness: HarnessId, directory: string | null) => void;
  /** The project or active worktree directory: where a new tab opens when the active tab has none. */
  defaultDirectory?: string | null;
  /** The project's own directory: what a home terminal tab reports as where it runs. */
  projectDirectory?: string | null;
}

const PENDING_ACTIVE_MS = 1000;
const NO_TERMINAL_TABS: TerminalTabsList = { tabs: [], keys: [], authoritative: false };

/**
 * `source.list()` for the strip: an adapter that throws gives an empty, NON-authoritative list (so nothing
 * is pruned and the saved order stays as it was) plus its message, never an exception out of the hook.
 */
function readTerminalList(source: TerminalTabsSource): { list: TerminalTabsList; error: string | null } {
  try {
    return { list: source.list(), error: null };
  } catch (e) {
    return { list: NO_TERMINAL_TABS, error: ipcErrorText(e) };
  }
}
const EMPTY_AGENT = emptyHarnessSlice();

type Worktrees = Parameters<typeof branchForPath>[0];
/** An agent tab's directory (its live slot's, else the tab's own) and that directory's branch. */
function agentContext(
  projectId: string,
  agentId: string,
  tabCwd: string | undefined,
  worktrees: Worktrees,
): { directory?: string; branch?: string | null } {
  const directory = useAgentStore.getState().bySlot[agentSlotKey(projectId, agentId)]?.cwd ?? tabCwd;
  return directory ? { directory, branch: branchForPath(worktrees, directory) } : {};
}
/**
 * A home terminal tab's context: the folder it was started in and that folder's branch. The mux reports no live
 * pane directory, so a terminal whose folder was not kept shows the project directory and the project's active
 * worktree branch.
 */
function terminalContext(
  startedIn: string | undefined,
  projectDirectory: string | null,
  worktrees: (Worktrees & { activeWorktree?: string | null }) | undefined,
): { directory?: string | null; branch?: string | null; startedIn?: string } {
  if (startedIn) return { directory: startedIn, branch: branchForPath(worktrees, startedIn), startedIn };
  return {
    directory: projectDirectory,
    branch: branchForPath(worktrees, worktrees?.activeWorktree ?? projectDirectory),
  };
}
const savedIsAgent = (id: string | null): boolean => id !== null && id.startsWith('agent:');
const NO_RECORDS: readonly TerminalWindowInfo[] = Object.freeze([]);

/** Why main kept a record it was asked to forget (`windows:forget-terminal`'s typed refusal), as a sentence. */
function forgetRefusalText(reason: unknown): string {
  if (reason === 'host-can-destroy')
    return 'Its host is connected and still lists that window. Close it again once the tab shows it, or close it on the host.';
  if (reason === 'not-found') return 'That window is no longer recorded for this project.';
  return 'The window could not be closed.';
}

/** How long a close waits for the attachment's body to render a window its daemon lists. */
const PANEL_CATCH_UP_TRIES = 20;
const PANEL_CATCH_UP_MS = 50;

/** Close through the body's mux actions, waiting (bounded) while the body catches up with the daemon's topology. */
async function closeThroughBody(scopeId: string, windowId: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const actions = muxTabActionsFor(scopeId);
    if (!actions) throw new Error('That window is not shown yet. Try again in a moment.');
    try {
      await actions.close(windowId);
      return;
    } catch (e) {
      if (!(e instanceof MuxPanelCatchingUpError) || attempt + 1 >= PANEL_CATCH_UP_TRIES) throw e;
    }
    await new Promise((resolve) => setTimeout(resolve, PANEL_CATCH_UP_MS));
  }
}

/**
 * Close an off-home window. Connected and in the attachment's topology: the daemon destroys it through the
 * attachment's mounted body and main then removes its record. Connecting or reconnecting: refused (it is connected
 * or down shortly, and a forget now would lose a window that still runs). Connected but not in the topology even
 * after a fresh read (the window is gone from the host), or down (the workspace asked the user first): main is asked
 * to forget the record and decides (`windows:forget-terminal`); its typed refusal keeps the tab and is thrown with
 * the reason, so the caller reports it and moves nothing. Either way the records are read again.
 */
async function closeOffHome(projectId: string, tabId: string): Promise<void> {
  const record = recordOfTab(useTerminalWindowsStore.getState().byProject[projectId] ?? NO_RECORDS, tabId);
  if (!record) return;
  const state = usePresenceStore.getState().statuses[record.scopeId]?.state;
  if (state === 'connecting' || state === 'reconnecting') {
    throw new Error(
      `Its host is ${state === 'connecting' ? 'connecting' : 'reconnecting'}. Try again once it is connected.`,
    );
  }
  const connectedScope = state === 'connected';
  let windowId = windowIdOfRecord(muxSliceOf(useMuxTopologyStore.getState(), record.scopeId).snapshot, record);
  if (connectedScope && !windowId) {
    // The panel's copy may lag: the daemon's own topology decides whether the window still exists.
    const fresh = await agentCockpit.muxSessions.topology(record.scopeId).catch(() => null);
    if (!fresh) throw new Error('The window list on its host could not be read. Try again in a moment.');
    windowId = windowIdOfRecord(fresh, record);
    if (windowId) useMuxTopologyStore.getState().commit(record.scopeId, fresh);
  }
  if (connectedScope && windowId) {
    // A live window is ended by the daemon, never only forgotten (its record would leave while it runs).
    await closeThroughBody(record.scopeId, windowId);
  } else {
    // `unknown`: an older main answers nothing; a newer one answers `{ok}` or a typed refusal.
    const result: unknown = await agentCockpit.windows.forgetTerminal(projectId, record.id);
    if (result && typeof result === 'object' && (result as { ok?: unknown }).ok === false) {
      await refreshTerminalWindows(projectId);
      throw new Error(forgetRefusalText((result as { reason?: unknown }).reason));
    }
  }
  await refreshTerminalWindows(projectId);
}

export function useUnifiedStrip(
  projectId: string,
  options: UnifiedStripOptions = {},
): UnifiedStrip {
  // Every presence's status, read by scope id (the project id on the project folder's host): never the active project's.
  const statuses = usePresenceStore((s) => s.statuses);
  const connected = statuses[projectId]?.state === 'connected';
  const homeState = statuses[projectId]?.state ?? null;
  // The project's terminal windows on hosts other than its home: main's records.
  const offHome = useTerminalWindowsStore(selectTerminalWindows(projectId));
  const offHomeLoaded = useTerminalWindowsStore(selectTerminalWindowsLoaded(projectId));
  // Terminals accepted for a host that is not connected yet (memory only).
  const waiting = useWaitingTabsStore(selectWaitingTabs(projectId));
  const homeHostId = useNavigationStore((s) => s.scopes[projectId]?.home?.hostId ?? null);
  // The folder each terminal on the project folder's host was started in (main's memory, by pane key).
  const folders = useTerminalFoldersStore(selectTerminalFolders(projectId));
  const agentSlice = useHarnessStore((s) => s.byProject[projectId]) ?? EMPTY_AGENT;
  // Main's records of the project's agent tabs: a recorded tab is never proven gone by a listing.
  const recorded = useAgentWindowsStore(selectAgentWindows(projectId));
  // What each record says (the host its session runs on, its folder, harness and name).
  const agentFacts = useAgentWindowsStore(selectAgentWindowFacts(projectId));
  const attention = useAttentionStore(selectProjectAttention(projectId));
  // The user's names for agent tabs (app-side; a rename also renames the harness session, `renameAgentTab`): `agent:<id>` keys.
  const names = useTerminalTabLabelsStore((s) => tabLabelsOf(s, projectId));
  // The home's worktrees: terminal tabs are at the home, and an agent's branch is read from them.
  const worktrees = useHomeWorktree(projectId);
  const placement = useAgentPlacement(projectId);
  const held = useWorkspaceTabsStore((s) => s.byProject[projectId]);
  // Until the store holds the slice, read the stored one (never the empty slice: an
  // empty saved order would compose to the live tabs only and overwrite storage).
  const stored = useMemo(() => (held ? null : loadTabsSlice(projectId)), [held, projectId]);
  const saved = held ?? stored ?? emptyTabsSlice();
  useEffect(() => useWorkspaceTabsStore.getState().ensureLoaded(projectId), [projectId]);

  const projectRef = useRef(projectId);
  projectRef.current = projectId;

  const source: TerminalTabsSource = useMemo(() => terminalTabsSource(projectId), [projectId]);
  // The adapter reads other stores; re-derive whenever any of them changes.
  const [tick, setTick] = useState(0);
  useEffect(() => source.subscribe(() => setTick((n) => n + 1)), [source]);

  const derived = useMemo(() => {
    const { list: term, error: listError } = readTerminalList(source);
    // The host an agent tab runs on when it is not the project folder's: the tab's own, else main's record.
    const sliceHost = new Map(agentSlice.tabs.map((t) => [t.agentId, t.hostId]));
    const awayHostOf = (agentId: string): string | null => {
      const own = sliceHost.get(agentId);
      if (own) return own;
      const at = agentFacts[agentId]?.hostId;
      return homeHostId !== null && at !== undefined && at !== homeHostId ? at : null;
    };
    const awayStatus = (hostId: string) => (homeHostId === null ? null : (statuses[presenceScopeId(projectId, hostId, homeHostId)] ?? null));
    // A recorded agent tab on another host whose presence is not connected is not listed (nothing can be asked of
    // that host): it stays in place from main's record, struck through, with that host's offline card as its body.
    const awayDown = [...recorded].filter((id) => {
      if (sliceHost.has(id)) return false;
      const away = awayHostOf(id);
      return away !== null && awayStatus(away)?.state !== 'connected';
    });
    const agentKeys: TabKey[] = [...agentSlice.tabs.map((t) => t.agentId), ...awayDown].map((id) => ({ kind: 'agent', id }));
    // The agent list is authoritative only once the registry's hosts were read, and (cockpit mux) not while an ended
    // pane's tab may still arrive: the registry does not list a session that is gone, only main's pane report gives
    // it back its tab. Pruning first would drop that tab's strip slot and its name on every reconnect or restart.
    const listed = new Set(agentSlice.tabs.map((t) => `agent:${t.agentId}`));
    const awaitingPanes =
      placement.reportPending ||
      saved.order.some((id) => id.startsWith('agent:') && !listed.has(id) && placement.awaitedAgents.has(id.slice('agent:'.length)));
    const agentAuthoritative = connected && agentSlice.loaded && !awaitingPanes;
    const { strip, order, rebased } = composeStrip(saved.order, [
      {
        keys: term.keys,
        authoritative: term.authoritative,
        // An off-home window's id is its own source's (below), never the home backend's.
        owns: (id) => id.startsWith('term:') && !isOffHomeTabId(id),
        ...(term.rebase ? { rebase: term.rebase } : {}),
      },
      { keys: agentKeys, authoritative: agentAuthoritative, owns: (id) => id.startsWith('agent:') },
      // Off-home terminal windows: main's records are their truth (never a listing), so the source is
      // authoritative once read.
      {
        // A tab that waits for its host is in the same namespace (it has no record yet, and is memory only).
        keys: [...offHome.map(offHomeTabKey), ...waiting.map((w) => w.key)],
        authoritative: offHomeLoaded,
        owns: isOffHomeTabId,
      },
      // Main's records: never authoritative for a tab they hold, so a recorded agent tab the listing lacks keeps its
      // slot (hidden until listed); only its close, which removes the record, lets the listing drop it.
      { keys: [], authoritative: false, owns: (id) => id.startsWith('agent:') && recorded.has(id.slice('agent:'.length)) },
    ]);
    const termById = new Map(term.tabs.map((t) => [t.id, t]));
    const agentById = new Map(agentSlice.tabs.map((t) => [`agent:${t.agentId}`, t]));
    // A host chip on every tab only once the project's windows are on two or more hosts.
    const offHomeHosts = new Set([...offHome, ...waiting].map((w) => w.hostId).filter((h) => h !== homeHostId));
    for (const key of agentKeys) {
      const away = awayHostOf(key.id);
      if (away) offHomeHosts.add(away);
    }
    const multiHost = offHomeHosts.size > 0 && homeHostId !== null;
    // One rule for every tab: struck through while its presence is down (`tabOffline`), whichever host it is on.
    const homeOffline = tabOffline({ projectFolder: true, status: statuses[projectId] ?? null });
    const atHome = {
      ...(multiHost ? { host: { hostId: homeHostId!, state: homeState } } : {}),
      ...(homeOffline ? { offline: true as const } : {}),
    };
    const waitingById = new Map(waiting.map((w) => [w.id, w]));
    // A home terminal window's folder is the one its first terminal pane with a kept folder was started in.
    const startedInOf = startedInByWindow(muxSliceOf(useMuxTopologyStore.getState(), projectId).snapshot, folders);
    const plain: StripTab[] = strip.map((key): StripTab => {
      const id = tabKeyId(key);
      const wait = waitingById.get(id);
      if (wait) {
        // Its presence is named by the project and the tab's own host, like every other tab's.
        const projectFolder = wait.hostId === homeHostId;
        const status = homeHostId === null ? null : (statuses[presenceScopeId(projectId, wait.hostId, homeHostId)] ?? null);
        return {
          key,
          id,
          label: names[id] ?? DEFAULT_TERMINAL_LABEL,
          type: 'terminal',
          backend: 'host',
          directory: wait.directory,
          branch: null,
          ...(multiHost ? { host: { hostId: wait.hostId, state: status?.state ?? null } } : {}),
          ...(tabOffline({ projectFolder, status }) ? { offline: true as const } : {}),
          waiting: { phase: wait.phase, ...(wait.message !== undefined ? { message: wait.message } : {}) },
        };
      }
      if (key.kind === 'terminal' && key.backend === 'host') {
        const record = recordOfTab(offHome, id);
        const status = record ? (statuses[record.scopeId] ?? null) : null;
        const state = status?.state ?? null;
        return {
          key,
          id,
          label: names[id] ?? (record ? offHomeLabel(record) : DEFAULT_TERMINAL_LABEL),
          type: 'terminal',
          backend: key.backend,
          directory: record?.directory ?? null,
          branch: null,
          ...(record ? { scopeId: record.scopeId, host: { hostId: record.hostId, state } } : {}),
          // A window whose presence is down (or was never connected in this run) stays in place, struck through.
          ...(tabOffline({ projectFolder: false, status }) ? { offline: true as const } : {}),
        };
      }
      if (key.kind === 'agent') {
        const a = agentById.get(id);
        const at = attention[key.id];
        const away = awayHostOf(key.id);
        if (away) {
          // On another host: its own presence says whether it is struck through; its folder is on that host (no
          // branch is read for it from the project folder's worktrees).
          const status = awayStatus(away);
          const fact = agentFacts[key.id];
          const harness = a?.harness ?? fact?.harness ?? null;
          return {
            key,
            id,
            label: names[id] ?? a?.title ?? fact?.title ?? (harness ? HARNESS_LABELS[harness] : 'Agent'),
            type: 'agent',
            harness,
            directory: useAgentStore.getState().bySlot[agentSlotKey(projectId, key.id)]?.cwd ?? a?.cwd ?? fact?.directory ?? null,
            branch: null,
            ...(a?.pending ? { pending: true } : {}),
            ...(at ? { attention: at.state, attentionTitle: at.title, ...(at.restoring ? { restoring: true as const } : {}) } : {}),
            host: { hostId: away, state: status?.state ?? null },
            ...(tabOffline({ projectFolder: false, status }) ? { offline: true as const } : {}),
          };
        }
        return {
          key,
          id,
          label: names[id] ?? a?.title ?? 'Agent',
          type: 'agent',
          harness: a?.harness ?? null,
          ...agentContext(projectId, key.id, a?.cwd, worktrees),
          ...(a?.pending ? { pending: true } : {}),
          ...(at
            ? { attention: at.state, attentionTitle: at.title, ...(at.restoring ? { restoring: true as const } : {}) }
            : placement.ended.has(key.id)
              ? { attention: 'ended' as const }
              : {}),
          ...(placement.inSplit.has(key.id) ? { inSplit: true as const } : {}),
          ...atHome,
        };
      }
      return {
        key,
        id,
        label: termById.get(id)?.label ?? key.id,
        type: 'terminal',
        backend: key.backend,
        ...terminalContext(startedInOf.get(key.id), options.projectDirectory ?? null, worktrees),
        ...atHome,
      };
    });
    // The folder hint, only where two tabs on one host read alike (workspace/tabHints.ts).
    const hints = tabHints(
      plain.map((t) => ({
        id: t.id,
        type: t.type,
        label: t.label,
        hostId: t.host?.hostId ?? homeHostId ?? '',
        directory: t.directory ?? null,
      })),
    );
    const tabs = plain.map((t) => (hints.has(t.id) ? { ...t, folderHint: hints.get(t.id)! } : t));
    const termActive = term.tabs.find((t) => t.active)?.id ?? null;
    return {
      tabs,
      order,
      rebased,
      listError,
      termActive,
      anyAuthoritative: term.authoritative || agentAuthoritative,
      agentAuthoritative,
      termAuthoritative: term.authoritative,
      termIds: term.tabs.map((t) => t.id),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `tick` re-reads the adapter's stores
  }, [source, tick, agentSlice, recorded, agentFacts, saved.order, connected, attention, names, worktrees, options.projectDirectory, placement, offHome, offHomeLoaded, statuses, homeHostId, homeState, folders, waiting]);

  const { tabs, order, rebased, listError, termActive, anyAuthoritative, agentAuthoritative, termAuthoritative, termIds } =
    derived;

  // A terminal tab whose saved id was rebased (the mux daemon restarted: same window, new epoch) keeps the user's
  // name and, when it was the active tab, that too. Runs before the name prune below, which then keeps the new id.
  const rebasedKey = rebased.map(([from, to]) => `${from}>${to}`).join('\n');
  useEffect(() => {
    if (rebased.length === 0) return;
    const labels = useTerminalTabLabelsStore.getState();
    const names = tabLabelsOf(labels, projectId);
    for (const [from, to] of rebased) {
      const name = names[from];
      if (name && !names[to]) labels.rename(projectId, to, name);
      useWorkspaceTabsStore.getState().replaceKey(projectId, from, to);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `rebasedKey` is the content of `rebased`
  }, [projectId, rebasedKey]);

  // Names of tabs that are gone are dropped, but only against an authoritative list: terminal names against the
  // terminal list, agent names (`agent:` keys) against the agent list, each on its own.
  const termIdsKey = termIds.join('\n');
  useEffect(() => {
    const pruneTerminals = termAuthoritative;
    if (!pruneTerminals && !agentAuthoritative) return;
    const existing = Object.keys(tabLabelsOf(useTerminalTabLabelsStore.getState(), projectId));
    // Off-home windows' names live and leave with main's records, never with the home backend's list.
    const offHomeNames = existing.filter(isOffHomeTabId);
    const keepTerminal = pruneTerminals ? [...termIds, ...offHomeNames] : existing.filter((k) => !k.startsWith('agent:'));
    const keepAgent = agentAuthoritative
      ? [...agentSlice.tabs.map((t) => `agent:${t.agentId}`), ...[...recorded].map((id) => `agent:${id}`)]
      : existing.filter((k) => k.startsWith('agent:'));
    useTerminalTabLabelsStore.getState().retain(projectId, [...keepTerminal, ...keepAgent]);
    // A harness terminal tab that is gone takes its link with it (a switch in flight re-adds its own).
    // A window on another host keeps its link: its id is its record's, never reused.
    if (pruneTerminals) {
      const links = Object.keys(useHarnessTabsStore.getState().byProject[projectId] ?? {});
      useHarnessTabsStore.getState().retain(projectId, [...termIds, ...links.filter(isOffHomeTabId)]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `termIdsKey` is the content of `termIds`
  }, [projectId, termAuthoritative, termIdsKey, agentAuthoritative, agentSlice, recorded]);

  // A just-created terminal may not be in the list yet (the mux reports it a beat later):
  // activate it when it appears. Only `create` below sets this, so only the strip's own
  // create is ever activated. `before` is the terminal ids at create time; an unknown id
  // (mux returns none) falls back to "the first terminal tab not in `before`". It expires
  // on a timer, not on the next render.
  const pendingRef = useRef<{ before: Set<string>; created: string | null; timer: number } | null>(
    null,
  );
  const clearPending = useCallback(() => {
    if (pendingRef.current) window.clearTimeout(pendingRef.current.timer);
    pendingRef.current = null;
  }, []);
  useEffect(() => clearPending, [clearPending, projectId]);
  useEffect(() => {
    const p = pendingRef.current;
    if (!p) return;
    // Only the home backend's tabs: a window on another host is never the one this create made.
    const hit = tabs.find(
      (t) =>
        t.key.kind === 'terminal' &&
        t.key.backend !== 'host' &&
        (p.created !== null ? t.key.id === p.created : !p.before.has(t.id)),
    );
    if (hit) {
      clearPending();
      useWorkspaceTabsStore.getState().setActive(projectId, hit.id);
    }
  }, [tabs, projectId, clearPending]);
  useEffect(() => {
    // Not while no source has reported yet: the composed order could only lose tabs.
    if (!anyAuthoritative) return;
    useWorkspaceTabsStore.getState().setOrder(projectId, order);
  }, [projectId, order, anyAuthoritative]);

  // Optimistic active tab: a terminal select/close sets it so the highlight and ⌘⇧[ / ⌘⇧]
  // cycling follow the user's choice while the backend (which reports the active tab a
  // beat later) catches up. Cleared when the backend reports it, when the tab is gone, on
  // a failed select, after ~1s, and on a project change.
  // Held in a ref (set synchronously) so a render triggered by the store write in the same
  // handler already sees it; the counter only forces the re-render.
  // Keyed by the project that set it, so it can never be read as another project's value
  // (the cleanup below runs only after the first render of a new project).
  const pendingActiveRef = useRef<{ projectId: string; id: string } | null>(null);
  const [, setPendingVersion] = useState(0);
  const pendingTimer = useRef<number | null>(null);
  const setPending = useCallback((id: string | null) => {
    if (pendingTimer.current !== null) window.clearTimeout(pendingTimer.current);
    pendingTimer.current = null;
    if (id === null && pendingActiveRef.current === null) return;
    const changed = pendingActiveRef.current?.id !== id;
    pendingActiveRef.current = id === null ? null : { projectId: projectRef.current, id };
    if (changed) setPendingVersion((n) => n + 1);
    if (id !== null) {
      pendingTimer.current = window.setTimeout(() => {
        pendingTimer.current = null;
        pendingActiveRef.current = null;
        setPendingVersion((n) => n + 1);
      }, PENDING_ACTIVE_MS);
    }
  }, []);
  const pendingActive =
    pendingActiveRef.current?.projectId === projectId ? pendingActiveRef.current.id : null;
  useEffect(() => () => setPending(null), [projectId, setPending]);

  const has = (id: string | null): id is string => id !== null && tabs.some((t) => t.id === id);
  const agentActive = agentSlice.active ? `agent:${agentSlice.active}` : null;
  // An agent shown inside a terminal window's split (cockpit mux) is selected through the topology like a pane:
  // the topology's active window and pane decide its highlight, never a saved value the user has since moved off.
  const focusedInSplit = placement.focusedInSplit ? `agent:${placement.focusedInSplit}` : null;
  const savedOwnAgent =
    savedIsAgent(saved.active) && has(saved.active) && !placement.inSplit.has(saved.active.slice('agent:'.length))
      ? saved.active
      : // An off-home window is a body of its own too: the home backend's current tab never overrides it.
        isOffHomeTabId(saved.active) && has(saved.active)
        ? saved.active
        : null;
  // The saved active decides terminal-vs-agent (and which agent) for an agent with its own body. While a terminal
  // window is current, the backend's own current tab wins: tab cycling, ⌘T, a shell's select-window and a reattach
  // move it without going through the strip; within it, an in-split agent whose pane is active is that tab.
  const activeId = has(pendingActive)
    ? pendingActive
    : savedOwnAgent
      ? savedOwnAgent
      : has(focusedInSplit)
        ? focusedInSplit
        : has(termActive)
          ? termActive
          : has(saved.active)
            ? saved.active
            : has(agentActive)
              ? agentActive
              : (tabs[0]?.id ?? null);

  useEffect(() => {
    if (pendingActive !== null && (termActive === pendingActive || focusedInSplit === pendingActive || !has(pendingActive))) {
      setPending(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `has` reads `tabs`
  }, [pendingActive, termActive, focusedInSplit, tabs, setPending]);

  // Persist the tab the backend moved to (a terminal window, or an in-split agent's pane); never replace a saved
  // agent that is only missing because the agent list has not loaded yet.
  useEffect(() => {
    // Not while an optimistic tab is pending: the backend's interim value is not the truth.
    if (pendingActive !== null) return;
    const moved = focusedInSplit !== null && activeId === focusedInSplit ? focusedInSplit : termActive;
    if (!moved || activeId !== moved || saved.active === moved) return;
    if (savedIsAgent(saved.active) && !has(saved.active) && !agentAuthoritative) return;
    useWorkspaceTabsStore.getState().setActive(projectId, moved);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `has` reads `tabs`
  }, [projectId, activeId, termActive, focusedInSplit, saved.active, agentAuthoritative, pendingActive, tabs]);

  const select = useCallback(
    (id: string) => {
      const tab = tabs.find((t) => t.id === id);
      if (!tab) return;
      // An agent in a terminal window's split is selected through the topology (its window, then its pane), so it is
      // held optimistically like a terminal tab until the topology reports its pane active.
      const at = tab.key.kind === 'agent' ? placement.placed.get(tab.key.id) : undefined;
      // An off-home window is shown by its own body, which selects its daemon window (TerminalWorkspace).
      const offHomeTab = tab.key.kind === 'terminal' && tab.key.backend === 'host';
      setPending((tab.key.kind === 'agent' && !at?.inSplit) || offHomeTab ? null : id);
      useWorkspaceTabsStore.getState().setActive(projectId, id);
      if (offHomeTab) return;
      if (tab.key.kind === 'agent') {
        useHarnessStore.getState().setActive(projectId, tab.key.id);
        // An agent in a terminal window's split: show that window and make the agent's pane the active one.
        if (at?.inSplit) void source.select(at.windowId).then(() => selectAgentPane(projectId, at), () => setPending(null));
      } else {
        void source.select(tab.key.id).catch(() => setPending(null));
      }
    },
    [tabs, projectId, source, setPending, placement],
  );

  const defaultDirectory = options.defaultDirectory ?? null;
  const launchDirectory = useCallback(async (): Promise<string | null> => {
    const tab = tabs.find((t) => t.id === activeId);
    let found: string | null = null;
    if (tab?.key.kind === 'terminal' && tab.key.backend === 'host') {
      // Every caller creates at the HOME (a terminal, an agent, a hand-off's new tab): a window on another host's
      // directory is a path on that host, so the home's default stands. "Here" on that host reads the
      // record's directory itself (TerminalWorkspace).
      found = null;
    } else if (tab?.key.kind === 'agent') {
      const agentId = tab.key.id;
      found =
        useAgentStore.getState().bySlot[agentSlotKey(projectId, agentId)]?.cwd ??
        agentSlice.tabs.find((t) => t.agentId === agentId)?.cwd ??
        null;
    } else if (tab?.key.kind === 'terminal') {
      // The folder the terminal was started in; one whose folder was not kept leaves the default standing.
      found = tab.startedIn ?? null;
    }
    return found ?? defaultDirectory;
  }, [tabs, activeId, projectId, agentSlice, defaultDirectory]);

  const create = useCallback(
    async (kind: NewTabKind, opts?: { directory?: string; harness?: HarnessTerminalSpec }): Promise<string | null> => {
      const createdFor = projectId;
      const directory = opts?.harness?.cwd ?? opts?.directory ?? (await launchDirectory());
      // The project switched while the directory was read: it must not create here.
      if (projectRef.current !== createdFor) return null;
      if (kind !== 'terminal') {
        options.onCreateAgent?.(kind, directory);
        return null;
      }
      const before = new Set(readTerminalList(source).list.tabs.map((t) => t.id));
      const created = await (directory ? (opts?.harness ? source.create(directory, opts.harness) : source.create(directory)) : source.create());
      const reservedId = created && source.tabIdFor ? source.tabIdFor(created) : null;
      // The project switched while the create was in flight: it must not activate here, but the tab exists, and
      // its id is returned so a caller that must end or link it can.
      if (projectRef.current !== createdFor) return reservedId;
      const hit = created ? readTerminalList(source).list.tabs.find((t) => t.key.id === created) : undefined;
      if (hit) useWorkspaceTabsStore.getState().setActive(projectId, hit.id);
      else {
        clearPending();
        pendingRef.current = {
          before,
          created,
          timer: window.setTimeout(() => {
            pendingRef.current = null;
          }, 5000),
        };
        setTick((n) => n + 1); // re-check now: the tab may already be listed
      }
      return hit?.id ?? reservedId;
    },
    [source, projectId, options, clearPending, launchDirectory],
  );

  const health = useCallback(
    (id: string): TerminalHealth | null => {
      const tab = id.startsWith('term:') ? tabs.find((t) => t.id === id) : undefined;
      // A tab that is not (or no longer) listed is judged by the source from the key its id ends with.
      const prefix = source.tabIdFor?.('') ?? null;
      const keyId = tab?.key.kind === 'terminal' ? tab.key.id : prefix !== null && id.startsWith(prefix) ? id.slice(prefix.length) : null;
      return keyId !== null && source.health ? source.health(keyId) : null;
    },
    [tabs, source],
  );

  const close = useCallback(
    async (id: string): Promise<boolean> => {
      const idx = tabs.findIndex((t) => t.id === id);
      const tab = tabs[idx];
      if (!tab) {
        // A terminal the backend made that the listing has not shown (yet): its id still names the backend key, so
        // the backend ends it (same rule as `health`). Anything else is not ours to end.
        const prefix = source.tabIdFor?.('') ?? null;
        if (prefix === null || !prefix || !id.startsWith(prefix)) return false;
        await source.close(id.slice(prefix.length));
        return true;
      }
      if (isWaitingTabKey(tab.key)) {
        // Main is creating its terminal right now: closing the tab would leave that terminal with no tab to close.
        if (tab.waiting?.phase === 'opening') throw new Error('Its terminal is opening. Close it once it is shown.');
        // Nothing exists on any host for a tab that still waits (or ended): it only leaves the strip.
        useWaitingTabsStore.getState().remove(projectId, tab.id);
      } else if (tab.key.kind === 'terminal' && tab.key.backend === 'host') {
        await closeOffHome(projectId, tab.id);
      } else if (tab.key.kind === 'terminal') {
        // Never refused (U12): a strip may be empty.
        await source.close(tab.key.id);
      } else if (tab.pending) {
        // No host exists yet (consent not given or still being asked): nothing to end.
        useHarnessStore.getState().removeTab(projectId, tab.key.id);
      } else {
        await agentCockpit.agent.close({ projectId, agentId: tab.key.id });
        useHarnessStore.getState().removeTab(projectId, tab.key.id);
      }
      // The await can outlive a project switch (the hook survives it): the neighbour is
      // this project's, so never stamp it onto the project now on screen.
      if (projectRef.current !== projectId) return true;
      if (activeId === id) {
        const next = tabs[idx + 1] ?? tabs[idx - 1];
        // The backend picks its own interim tab on a close, never the neighbour. Select the neighbour
        // explicitly so the highlight is what the backend then reports, not a guess.
        useWorkspaceTabsStore.getState().setActive(projectId, next?.id ?? null);
        if (next?.key.kind === 'terminal' && next.key.backend === 'host') {
          setPending(null);
        } else if (next?.key.kind === 'terminal') {
          setPending(next.id);
          void source.select(next.key.id).catch(() => setPending(null));
        } else {
          setPending(null);
          if (next) useHarnessStore.getState().setActive(projectId, next.key.id);
        }
      }
      return true;
    },
    [tabs, source, projectId, activeId, setPending],
  );

  const rename = useCallback(
    async (id: string, name: string) => {
      const tab = tabs.find((t) => t.id === id);
      if (!tab || !name.trim()) return;
      // A tab that waits has no window to name yet; the terminal it becomes is named like any other.
      if (isWaitingTabKey(tab.key)) return;
      if (tab.key.kind === 'terminal' && tab.key.backend === 'host') {
        // An off-home window's name is app-side, by its tab id (the record id), like a mux tab's.
        useTerminalTabLabelsStore.getState().rename(projectId, id, name);
        return;
      }
      if (tab.key.kind === 'agent') {
        // U6: an agent tab's label is the session's name, or the user's rename kept by the app. A rename
        // here is the pane's `/rename`: one call names the tab and the harness's own session, and rejects
        // when the session kept its own name (the tab is renamed then) or the name is refused.
        if (!tab.pending) await renameAgentTab(projectId, tab.key.id, name);
        return;
      }
      await source.rename(tab.key.id, name);
    },
    [tabs, source, projectId],
  );

  const move = useCallback(
    (id: string, toIndex: number) => {
      const target = tabs[Math.max(0, Math.min(toIndex, tabs.length - 1))];
      if (!target || target.id === id) return;
      const st = useWorkspaceTabsStore.getState();
      const cur = st.byProject[projectId]?.order ?? order;
      st.move(projectId, id, cur.indexOf(target.id));
    },
    [tabs, projectId, order],
  );

  return { tabs, activeId, select, create, health, launchDirectory, termReady: termAuthoritative, listError, close, rename, move, placement };
}
