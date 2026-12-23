/**
 * Names an agent tab after the session's name as the harness reports it (Pi: a name an extension, Pi's terminal view
 * or this pane's `/rename` set; `AgentView.sessionName`). The tab label is the app's own (`terminalTabLabelsStore`,
 * the same store the pane's `/rename` and a tab rename write), so the harness's name is applied to it as a rename:
 *
 * - A name the user gave the tab is never replaced: the harness's name is applied only while the tab has no label or
 *   still has the label this hook applied last for the session (`applied`). A rename by the user, before or after a
 *   name was applied, stops every later harness name for that tab, including later `session_info_changed` names.
 * - A change this app run sees (a name different from the last one seen) renames such a tab, so a harness-applied
 *   label follows the session's later names.
 * - A cleared name (null after a name) clears the tab's label only while it is still the label this hook applied, so
 *   the tab falls back to the harness's label; a name the user gave stays.
 *
 * Observed only once the view holds the session (its `session` event): before that a view is empty (the default
 * `sessionName: null`), and reading it as "no name" would make the real name look like a change.
 */
import { useEffect } from 'react';
import { tabLabelsOf, useTerminalTabLabelsStore } from '../workspace/terminalTabLabelsStore';

/** Per session for this app run (`<projectId> <agentId>`): the last name seen, and the label this hook applied last. */
const seen = new Map<string, { name: string | null; applied: string | null }>();

/** For tests: forget what was seen. */
export function resetHarnessSessionNames(): void {
  seen.clear();
}

export function useHarnessSessionName(projectId: string, agentId: string, name: string | null | undefined, ready: boolean): void {
  useEffect(() => {
    if (!ready || name === undefined) return;
    const key = `${projectId} ${agentId}`;
    const tabId = `agent:${agentId}`;
    const labels = useTerminalTabLabelsStore.getState();
    const label = tabLabelsOf(labels, projectId)[tabId];
    const entry = seen.get(key);
    if (entry && entry.name === name) return;
    const applied = entry?.applied ?? null;
    /** The tab carries no label of the user's: none at all, or the one applied here. */
    const ours = !label || (applied !== null && label === applied);
    const next = { name, applied: ours ? applied : null };
    if (name) {
      if (ours) {
        if (label !== name) labels.rename(projectId, tabId, name);
        next.applied = name;
      }
    } else if (entry && applied !== null && label === applied) {
      labels.rename(projectId, tabId, '');
      next.applied = null;
    }
    seen.set(key, next);
  }, [projectId, agentId, name, ready]);
}
