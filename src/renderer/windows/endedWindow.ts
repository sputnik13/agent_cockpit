/**
 * Whether the daemon window of a shown terminal tab on another host is still there
 * (docs/ARCHITECTURE.md "Terminal records"). The attachment's body shows its scope's CURRENT window, so a tab whose
 * own window is gone must not show the body at all.
 *
 * `shown`: the body shows the tab's window, or nothing is known (not connected, topology not loaded).
 * `checking`: the loaded topology has no such window; one fresh listing and one fresh record read decide (the
 * renderer's copies may lag a create, or main moving the record to another pane of the same window).
 * `ended`: that read shows no such window either.
 */
import { useEffect, useState } from 'react';
import type { TerminalWindowInfo } from '@shared/windows';
import { agentCockpit } from '../providerClient';
import { muxSliceOf, useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { windowIdOfRecord } from './offHomeTabs';
import { refreshTerminalWindows, useTerminalWindowsStore } from './terminalWindowsStore';

export type WindowPresence = 'shown' | 'checking' | 'ended';

/** How long after a failed listing the check is tried again. */
const RECHECK_MS = 1000;

export function useWindowPresence(
  projectId: string,
  record: TerminalWindowInfo | null,
  connected: boolean,
): WindowPresence {
  const missing = useMuxTopologyStore((s) => {
    if (!record?.backendRef || !connected) return false;
    const slice = muxSliceOf(s, record.scopeId);
    return slice.loaded && windowIdOfRecord(slice.snapshot, record) === null;
  });
  const recordId = record?.id ?? null;
  const scopeId = record?.scopeId ?? null;
  const check = missing && record ? `${record.id} ${record.backendRef}` : null;
  const [ended, setEnded] = useState<string | null>(null);
  useEffect(() => {
    // Forgotten as soon as the window is not missing: the next time it is, it is checked again.
    setEnded(null);
    if (check === null || recordId === null || scopeId === null) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const confirm = async (): Promise<void> => {
      try {
        const fresh = await agentCockpit.muxSessions.topology(scopeId);
        if (cancelled) return;
        useMuxTopologyStore.getState().commit(scopeId, fresh);
        const records =
          (await refreshTerminalWindows(projectId)) ?? useTerminalWindowsStore.getState().byProject[projectId] ?? [];
        const now = records.find((w) => w.id === recordId);
        if (!cancelled && now && windowIdOfRecord(fresh, now) === null) setEnded(check);
      } catch {
        if (!cancelled) timer = setTimeout(() => void confirm(), RECHECK_MS);
      }
    };
    void confirm();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [check, recordId, scopeId, projectId]);
  if (check === null) return 'shown';
  return ended === check ? 'ended' : 'checking';
}
