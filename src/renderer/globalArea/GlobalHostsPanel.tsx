/**
 * The Hosts list as a panel of the All projects area (docs/design/ui-global-area.md "What lives in the All projects
 * area", package 3): the list half of the Hosts dialog. Adding, renaming, editing an address and removing stay in the
 * dialog, which "Manage hosts…" opens.
 *
 * - **One source.** Every row comes from the same renderer store the dialog and the host chips read (`hostsStore`,
 *   kept current by `evt:hosts-changed` and `evt:projects-changed`); a row's state is the host's OWN state
 *   (`HostInfo.state`), never the active project's. The panel holds no host state of its own and no scope id.
 * - **Same for every project** (rule 1 of an all-projects panel): nothing here reads the active project, so a project
 *   switch changes nothing in the list.
 * - **The dialog's action.** Connect, Reconnect and Disconnect (with its confirm) are the dialog's own
 *   (`useHostConnectAction`), addressed by host id.
 * - **Keyboard.** The rows take one Tab stop (roving: the current row) while each row's controls stay in the Tab order;
 *   Up and Down move between rows, Home and End to the ends. Moving the keyboard into the panel lands on the current
 *   row. Nothing here takes focus on its own; a row that leaves the list while it has the keyboard gives it to the
 *   list, not the page, and a row the keyboard already left for the page (a click on nothing) does not.
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { HostInfo } from '@shared/hosts';
import { hostProblemsFilter, useProjectsStore } from '../providerClient';
import { Button, cn, openLogs, Panel, SHOW_IN_LOGS, StateBlock } from '../ui';
import { HostChip, hostStateText } from '../hosts/HostChip';
import { HostDisconnectNote, HostProjectsLine, hostProjectNames, useHostConnectAction } from '../hosts/HostConnectAction';
import { useHostsStore } from '../hosts/hostsStore';
import { hostsShortcutLabel } from '../hosts/useHostsShortcut';
import { usePanelFocusOverride } from '../workspace/panelFocusContext';
import { isMacPlatform } from '../workspace/tabShortcuts';

/** How often durations ("Connected · 5m") move, as in the dialog. */
const DURATION_TICK_MS = 30_000;

const ROW = '[data-host-row]';

function openHostsDialog(): void {
  useHostsStore.getState().setDialogOpen(true);
}

/** Up, Down, Home and End on a row move to another row. Keys inside a row's controls are theirs. */
function onListKey(e: ReactKeyboardEvent<HTMLUListElement>): void {
  const target = e.target as HTMLElement;
  if (!target.matches(ROW)) return;
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(ROW)];
  const at = rows.indexOf(target);
  let next: number | null = null;
  if (e.key === 'ArrowDown') next = Math.min(rows.length - 1, at + 1);
  else if (e.key === 'ArrowUp') next = Math.max(0, at - 1);
  else if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = rows.length - 1;
  if (next === null) return;
  e.preventDefault();
  rows[next]?.focus();
}

export function GlobalHostsPanel(): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  const hosts = useHostsStore((s) => s.hosts);
  const load = useHostsStore((s) => s.load);
  const error = useHostsStore((s) => s.error);
  const refresh = useHostsStore((s) => s.refresh);
  // Re-render on a project rename (the names on each row are read at render).
  useProjectsStore((s) => s.projects);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), DURATION_TICK_MS);
    return () => clearInterval(t);
  }, []);
  /** The outcome of the last action, announced politely. */
  const [announcement, setAnnouncement] = useState('');
  /** The row that is the rows' one Tab stop (roving; each row's controls stay in the Tab order); the first row when it is gone. */
  const [currentId, setCurrentId] = useState<string | null>(null);
  const current = hosts.some((h) => h.hostId === currentId) ? currentId : (hosts[0]?.hostId ?? null);

  usePanelFocusOverride(() => {
    const root = rootRef.current;
    if (!root || root.contains(document.activeElement)) return;
    (root.querySelector<HTMLElement>(`${ROW}[tabindex="0"]`) ?? root).focus({ preventScroll: true });
  });

  // A row (or a control in it) that leaves the list while it has the keyboard gives it to the list, never the page.
  const focusedRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const root = rootRef.current;
    const was = focusedRef.current;
    if (!root || !was || was.isConnected) return;
    focusedRef.current = null;
    if (!document.activeElement || document.activeElement === document.body) root.focus({ preventScroll: true });
  }, [hosts, load]);

  const mac = isMacPlatform();
  let body: JSX.Element;
  if (load === 'error' && hosts.length === 0) {
    body = (
      <StateBlock
        kind="error"
        title="Could not read the hosts"
        detail={error ?? undefined}
        actions={[{ label: 'Retry', onAction: () => void refresh(), primary: true }]}
      />
    );
  } else if (load !== 'ready' && hosts.length === 0) {
    body = <StateBlock kind="loading" title="Reading hosts…" />;
  } else if (hosts.length === 0) {
    body = (
      <StateBlock
        kind="empty"
        title="No hosts yet"
        detail="A host is listed here once a project uses it or you add it in Hosts."
        actions={[{ label: 'Open Hosts…', onAction: openHostsDialog, primary: true }]}
      />
    );
  } else {
    body = (
      <ul aria-label="Hosts" className="m-0 flex list-none flex-col gap-[6px] p-[8px]" onKeyDown={onListKey}>
        {hosts.map((host) => (
          <HostListRow
            key={host.hostId}
            host={host}
            now={now}
            current={host.hostId === current}
            onCurrent={() => setCurrentId(host.hostId)}
            announce={setAnnouncement}
          />
        ))}
      </ul>
    );
  }

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className="h-full min-h-0 outline-none"
      onFocus={(e) => {
        focusedRef.current = e.target as HTMLElement;
      }}
      onBlur={(e) => {
        const to = e.relatedTarget as Node | null;
        if (to) {
          if (!e.currentTarget.contains(to)) focusedRef.current = null;
          return;
        }
        // To the page: a click on nothing focusable, or the element being removed. After this task, a removal has
        // been handled (the layout effect above); an element still there means the user left the list, so a later
        // removal must not take the keyboard back into the area (as InboxList).
        const was = focusedRef.current;
        queueMicrotask(() => {
          if (was?.isConnected && focusedRef.current === was) focusedRef.current = null;
        });
      }}
    >
      <Panel data-hosts-panel="all-projects">
        <div className="flex shrink-0 flex-wrap items-center gap-[6px] border-b border-edge px-[10px] py-[6px] text-[12px]">
          <span className="text-dim" data-hosts-count>
            {hosts.length === 1 ? '1 host' : `${hosts.length} hosts`}
          </span>
          <span className="flex-1" />
          <Button
            size="sm"
            variant="ghost"
            title={`Add, rename, edit or remove hosts (${hostsShortcutLabel(mac)})`}
            onClick={openHostsDialog}
          >
            Manage hosts…
          </Button>
        </div>
        {load === 'error' && hosts.length > 0 ? (
          <div role="alert" className="flex shrink-0 items-center gap-[6px] px-[10px] py-[4px] text-[12px] text-removed">
            <span className="min-w-0 flex-1 break-words">Could not refresh the hosts: {error}</span>
            <Button size="sm" variant="ghost" onClick={() => void refresh()}>
              Retry
            </Button>
          </div>
        ) : null}
        <div className="min-h-0 flex-1 overflow-y-auto">{body}</div>
        <span aria-live="polite" aria-atomic="true" className="sr-only" data-hosts-announcement>
          {announcement}
        </span>
      </Panel>
    </div>
  );
}

function HostListRow({
  host,
  now,
  current,
  onCurrent,
  announce,
}: {
  host: HostInfo;
  now: number;
  /** This row is the rows' one Tab stop (its controls stay in the Tab order). */
  current: boolean;
  onCurrent: () => void;
  announce: (text: string) => void;
}): JSX.Element {
  const rowRef = useRef<HTMLLIElement>(null);
  const { action, confirming, problem } = useHostConnectAction(host, { announce, rowRef });
  const remote = host.kind === 'remote';
  const names = hostProjectNames(host.projectIds);
  const windowNames = hostProjectNames(host.windowProjectIds ?? []);
  const stateText = remote ? hostStateText(host, now) : 'Always available';
  return (
    <li
      ref={rowRef}
      tabIndex={current ? 0 : -1}
      aria-label={`${host.name}, ${stateText}`}
      data-host-row={host.hostId}
      data-host-state={host.state}
      onFocus={onCurrent}
      className="flex flex-col gap-[4px] rounded border border-edge bg-bg px-[8px] py-[6px] text-[12px] outline-none focus-ring"
    >
      {/* At the area's 280px minimum the action (two buttons while Disconnect asks) wraps under the name instead of
          squeezing it to nothing: the name keeps at least 6rem and truncates, with the full name as its title. */}
      <div className="flex min-w-0 flex-wrap items-center gap-[6px]" data-host-row-header>
        <span className="flex min-w-[6rem] flex-1 items-center gap-[6px]">
          <HostChip host={host} />
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-fg-strong" title={host.name} data-host-name>
            {host.name}
          </span>
        </span>
        {action ? (
          <span className="ml-auto flex flex-wrap items-center justify-end gap-[6px]" data-host-row-actions>
            {action}
          </span>
        ) : null}
      </div>
      <div className="flex min-w-0 items-center gap-[6px]">
        <span
          className={cn('min-w-0 flex-1 break-words', host.state === 'failed' ? 'text-removed' : 'text-dim')}
          data-host-state-text
        >
          {stateText}
        </span>
        <Button
          size="sm"
          variant="ghost"
          aria-label={`${SHOW_IN_LOGS}: ${host.name}`}
          onClick={() => openLogs(hostProblemsFilter(host.hostId, host.name))}
        >
          {SHOW_IN_LOGS}
        </Button>
      </div>
      {host.address ? (
        <div className="min-w-0 truncate font-mono text-[11px] text-dim" title={host.address} data-host-address>
          {host.address}
          {host.target && host.target !== host.address ? ` → ${host.target}` : ''}
        </div>
      ) : null}
      <HostProjectsLine names={names} />
      {windowNames.length > 0 ? (
        <div className="min-w-0 text-dim" data-host-window-projects>
          <span>Windows of other projects: </span>
          <span className="text-fg">{windowNames.join(', ')}</span>
        </div>
      ) : null}
      {confirming ? <HostDisconnectNote count={names.length} /> : null}
      {problem ? (
        <p role="alert" className="m-0 break-words text-removed">
          {problem}
        </p>
      ) : null}
    </li>
  );
}
