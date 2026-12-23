/**
 * Go to (⇧⌘P; step 4, P4.6; docs/design/ui-host-project-model.md "Project tabs and switching"): the rows the quick
 * switcher lists, windows first, then projects, and the jump.
 *
 * Read from the stores the app already has, never from main: a project whose strip is mounted gives its tabs as shown
 * (`UnifiedSelectHandle.tabs`); any other project gives its saved strip order with the names the app keeps (the
 * user's tab names, the agent listing's titles), so a project not visited in this run still lists its windows. A row
 * whose host is not connected says so and still jumps. Names only: no scope id or path is matched or shown.
 *
 * The jump selects through the paths a click and the inbox use: a window through `requestUnifiedSelect` (the strip's
 * own select-and-focus, delivered once the project's workspace lists the tab), a project through `navigate`. Neither
 * activates any other dock panel. The status bar says where it went.
 */
import type { HarnessId } from '@shared/agent/types';
import { HARNESS_LABELS } from '@shared/agent/types';
import type { ProjectInfo } from '@shared/ipc/channels';
import { useProjectsStore, useSessionStore } from '../providerClient';
import { useHarnessStore } from '../agent/harnessStore';
import { useAttentionStore } from '../agent/attentionStore';
import { useHostsStore } from '../hosts/hostsStore';
import { LOCAL_HOST_ID, LOCAL_HOST_NAME } from '@shared/hosts';
import { useJumpCueStore } from '../attention/jumpCueStore';
import { showToast } from '../ui/Toast';
import { tabLabelsOf, useTerminalTabLabelsStore } from '../workspace/terminalTabLabelsStore';
import { PENDING_AGENT_PREFIX, loadTabsSlice, useWorkspaceTabsStore } from '../workspace/workspaceTabsStore';
import { clearUnifiedSelect, requestUnifiedSelect, unifiedSelectHandle, type UnifiedTabSummary } from '../workspace/unifiedTabNav';

export interface GoToWindowRow {
  kind: 'window';
  /** Unique among rows (project and tab). */
  key: string;
  projectId: string;
  projectLabel: string;
  tabId: string;
  label: string;
  type: 'terminal' | 'agent';
  harness: HarnessId | null;
  /** The host the window is on, when the project spans hosts (its name). */
  hostName: string | null;
  /** The window's host is not connected (it still jumps). */
  offline: boolean;
  needsYou: boolean;
}

export interface GoToProjectRow {
  kind: 'project';
  key: string;
  projectId: string;
  label: string;
  active: boolean;
  offline: boolean;
}

export type GoToRow = GoToWindowRow | GoToProjectRow;

const HELD_MS = 10_000;

function hostName(hostId: string): string {
  return useHostsStore.getState().hosts.find((h) => h.hostId === hostId)?.name ?? (hostId === LOCAL_HOST_ID ? LOCAL_HOST_NAME : 'another host');
}

const isDown = (projectId: string): boolean => {
  const state = useSessionStore.getState().statuses[projectId]?.state;
  return state === 'disconnected' || state === 'failed';
};

/** A project's tabs as its mounted strip shows them, else from its saved order and the names the app keeps. */
function tabsOf(project: ProjectInfo): UnifiedTabSummary[] {
  const live = unifiedSelectHandle(project.id)?.tabs?.();
  if (live) return live.filter((t) => !t.pending);
  const order = useWorkspaceTabsStore.getState().byProject[project.id]?.order ?? loadTabsSlice(project.id).order;
  const names = tabLabelsOf(useTerminalTabLabelsStore.getState(), project.id);
  const agents = useHarnessStore.getState().byProject[project.id]?.tabs ?? [];
  let terminals = 0;
  const out: UnifiedTabSummary[] = [];
  for (const id of order) {
    if (id.startsWith(`agent:${PENDING_AGENT_PREFIX}`)) continue;
    if (id.startsWith('agent:')) {
      const a = agents.find((t) => t.agentId === id.slice('agent:'.length));
      const harness = a?.harness ?? null;
      out.push({ id, type: 'agent', harness, label: names[id] ?? a?.title ?? (harness ? HARNESS_LABELS[harness] : 'Agent') });
    } else if (id.startsWith('term:')) {
      terminals += 1;
      out.push({ id, type: 'terminal', label: names[id] ?? `Terminal ${terminals}` });
    }
  }
  return out;
}

/** Every row, windows first (in project order, then strip order), then projects. */
export function goToRows(): GoToRow[] {
  const { projects, activeId } = useProjectsStore.getState();
  const attention = useAttentionStore.getState().byProject;
  const windows: GoToWindowRow[] = [];
  for (const p of projects) {
    const down = isDown(p.id);
    for (const t of tabsOf(p)) {
      const agentId = t.type === 'agent' ? t.id.slice('agent:'.length) : null;
      windows.push({
        kind: 'window',
        key: `w\n${p.id}\n${t.id}`,
        projectId: p.id,
        projectLabel: p.label,
        tabId: t.id,
        label: t.label,
        type: t.type,
        harness: t.harness ?? null,
        hostName: t.host ? hostName(t.host.hostId) : null,
        offline: t.offline === true || (t.host === undefined && down),
        needsYou: agentId !== null && attention[p.id]?.byAgent[agentId]?.state === 'needs-you',
      });
    }
  }
  const rows: GoToProjectRow[] = projects.map((p) => ({
    kind: 'project',
    key: `p\n${p.id}`,
    projectId: p.id,
    label: p.label,
    active: p.id === activeId,
    offline: isDown(p.id),
  }));
  return [...windows, ...rows];
}

/** The words a row is found by: its name, and for a window its project's name and its kind. */
function haystack(row: GoToRow): string {
  if (row.kind === 'project') return `${row.label} project`.toLowerCase();
  const kind = row.type === 'agent' ? (row.harness ? HARNESS_LABELS[row.harness] : 'agent') : 'terminal';
  return `${row.label} ${row.projectLabel} ${kind} ${row.hostName ?? ''}`.toLowerCase();
}

/** The rows every word of `query` is in (any order, any case); every row for a blank query. */
export function filterGoTo(rows: readonly GoToRow[], query: string): GoToRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...rows];
  return rows.filter((r) => {
    const h = haystack(r);
    return words.every((w) => h.includes(w));
  });
}

/** Go to a row: switch project when it is another one, and select the window there. */
export function goTo(row: GoToRow): void {
  const projects = useProjectsStore.getState();
  const other = projects.activeId !== row.projectId;
  if (row.kind === 'window') {
    const gone = (): void => {
      showToast({ tone: 'error', message: `“${row.label}” could not be shown.`, detail: 'That tab is gone: it was closed or moved.' });
    };
    // The shown strip no longer lists it: said now. Otherwise it is held until that project's strip lists it.
    const shown = other ? null : unifiedSelectHandle(row.projectId);
    if (shown && !shown.order().includes(row.tabId)) {
      gone();
      return;
    }
    requestUnifiedSelect(row.projectId, row.tabId, HELD_MS, undefined, gone);
  }
  if (other) {
    void projects.navigate(row.projectId).catch(() => {
      if (row.kind === 'window') clearUnifiedSelect(row.projectId);
    });
  }
  useJumpCueStore
    .getState()
    .announce(row.kind === 'window' ? `Went to ${row.label} in ${row.projectLabel}` : `Went to ${row.label}`);
}
