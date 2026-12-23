/**
 * Windows from deleted projects (step 4, P4.6; plan 2.2): a project deleted with "Keep them" leaves its windows on
 * their hosts, still running, with no project. Main lists them (`windows:list-orphans`) until the user acts on each.
 *
 * - {@link OrphanNotice}: a one-time line under the top bar while an orphan has not been acknowledged. Dismiss (or
 *   opening the list) acknowledges the listed ones; the notice does not come back for them.
 * - {@link OrphansDialog}: the list, with Move to… for an agent window (main moves it with `windows:move`, naming its
 *   deleted project) and Forget for any (its record leaves; nothing on its host is touched, the session keeps running
 *   there). A terminal window can only be forgotten here (main's limit: moving it needs a mux view of a project that
 *   no longer exists).
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { HARNESS_LABELS } from '@shared/agent/types';
import { LOCAL_HOST_ID, LOCAL_HOST_NAME } from '@shared/hosts';
import type { OrphanWindowInfo } from '@shared/windows';
import { agentCockpit, useProjectsStore } from '../providerClient';
import { Button, Dialog, StateBlock, cn, showToast } from '../ui';
import { HarnessIcon } from '../agent/HarnessIcon';
import { TerminalIcon } from '../ui/icons';
import { useHostsStore } from '../hosts/hostsStore';
import { useNameOnlyProjectsStore, useOrphansStore } from './projectsAsNames';
import { applyMoveResult, moveTargets, projectLabel } from './windowMove';

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

function useHostName(hostId: string): string {
  return useHostsStore((s) => s.hosts.find((h) => h.hostId === hostId)?.name ?? (hostId === LOCAL_HOST_ID ? LOCAL_HOST_NAME : 'another host'));
}

/** An orphan's name: its title, else its harness or "Terminal", with its directory's basename. */
export function orphanLabel(o: Pick<OrphanWindowInfo, 'title' | 'kind' | 'harness' | 'directory'>): string {
  if (o.title?.trim()) return o.title.trim();
  const base = o.directory.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || o.directory;
  const kind = o.kind === 'agent' ? (o.harness ? HARNESS_LABELS[o.harness] : 'Agent') : 'Terminal';
  return `${kind} in ${base}`;
}

/** Said when main stored no acknowledgement (`invalid`, or the call failed): the notice shows again. */
export const ACKNOWLEDGE_FAILED = 'The notice about windows from deleted projects could not be dismissed; it will show again.';

/** Acknowledge `ids`; a refusal or a failed call is told in a toast (never silently). */
async function acknowledgeOrphans(ids: string[]): Promise<void> {
  let detail: string | undefined;
  try {
    const result = await useOrphansStore.getState().acknowledge(ids);
    if (result.ok) return;
  } catch (e) {
    detail = msg(e);
  }
  showToast({ tone: 'error', message: ACKNOWLEDGE_FAILED, ...(detail ? { detail } : {}) });
}

/** Said in an orphan's row when main kept its record because its agent tab memory could not be changed. */
export const FORGET_MEMORY_FAILED =
  "This window was not forgotten: the app's memory of its agent tab could not be changed (a newer version of the app may own that file, or saving it failed). It stays listed and its session still counts as in use. Try again later.";

/** The one-time notice under the top bar. Renders nothing while there is nothing new. */
export function OrphanNotice(): JSX.Element | null {
  const notice = useOrphansStore((s) => s.notice);
  const windows = useOrphansStore((s) => s.windows);
  if (!notice || windows.length === 0) return null;
  const ids = windows.map((w) => w.id);
  return (
    <div
      role="region"
      aria-label="Windows from deleted projects"
      data-orphan-notice
      className="flex shrink-0 items-center gap-[8px] border-b border-edge bg-panel px-[12px] py-[4px] text-[12px]"
    >
      <span role="status" className="min-w-0 flex-1">
        {plural(windows.length, 'window')} from a deleted project {windows.length === 1 ? 'is' : 'are'} still on
        {windows.length === 1 ? ' its host' : ' their hosts'}, with no project.
      </span>
      <Button
        size="sm"
        onClick={() => {
          void acknowledgeOrphans(ids);
          useOrphansStore.getState().setDialogOpen(true);
        }}
      >
        Review…
      </Button>
      <Button size="sm" variant="ghost" onClick={() => void acknowledgeOrphans(ids)}>
        Dismiss
      </Button>
    </div>
  );
}

export function OrphansDialog(): JSX.Element {
  const open = useOrphansStore((s) => s.dialogOpen);
  const windows = useOrphansStore((s) => s.windows);
  const loaded = useOrphansStore((s) => s.loaded);
  const error = useOrphansStore((s) => s.error);
  const notice = useOrphansStore((s) => s.notice);
  const setOpen = useOrphansStore((s) => s.setDialogOpen);
  // Opening the list is seeing it: the notice goes for what is listed, asked once per open for the same windows (a
  // refused acknowledgement leaves the notice due, and asking again on every read would never end).
  const acked = useRef<string | null>(null);
  useEffect(() => {
    if (open) void useOrphansStore.getState().refresh();
    else acked.current = null;
  }, [open]);
  useEffect(() => {
    if (!open || !notice || windows.length === 0) return;
    const ids = windows.map((w) => w.id);
    const key = [...ids].sort().join('\n');
    if (acked.current === key) return;
    acked.current = key;
    void acknowledgeOrphans(ids);
  }, [open, notice, windows]);
  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      title="Windows from deleted projects"
      description="These windows were kept when their project was deleted. Their sessions may still be running on their hosts."
      footer={<Button onClick={() => setOpen(false)}>Done</Button>}
    >
      {!loaded ? (
        <StateBlock kind="loading" title="Reading the windows…" />
      ) : error && windows.length === 0 ? (
        <StateBlock
          kind="error"
          title="The windows could not be read"
          detail={error}
          actions={[{ label: 'Retry', primary: true, onAction: () => void useOrphansStore.getState().refresh() }]}
        />
      ) : windows.length === 0 ? (
        <StateBlock kind="empty" title="No windows from deleted projects" detail="A project deleted with “Keep them” leaves its windows here." />
      ) : (
        <ul className="flex flex-col gap-[6px]" aria-label="Windows" data-orphan-list>
          {windows.map((o) => (
            <OrphanRow key={o.id} orphan={o} />
          ))}
        </ul>
      )}
    </Dialog>
  );
}

function OrphanRow({ orphan }: { orphan: OrphanWindowInfo }): JSX.Element {
  const host = useHostName(orphan.hostId);
  const projects = useProjectsStore((s) => s.projects);
  const nameOnly = useNameOnlyProjectsStore((s) => s.projects);
  const [mode, setMode] = useState<'idle' | 'move' | 'forget'>('idle');
  const [target, setTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const legend = useId();
  const label = orphanLabel(orphan);
  const targets = useMemo(
    () => moveTargets(orphan.formerProjectId, orphan.hostId, projects, nameOnly),
    [orphan.formerProjectId, orphan.hostId, projects, nameOnly],
  );
  const chosen = targets.find((t) => t.projectId === target);

  const move = async (): Promise<void> => {
    if (!chosen || chosen.refusal || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const result = await agentCockpit.windows.move({
        projectId: orphan.formerProjectId,
        window: { kind: 'agent', agentId: orphan.id },
        targetProjectId: chosen.projectId,
      });
      if (!result.ok) {
        setProblem(result.message);
        return;
      }
      await applyMoveResult(result, { tabId: `agent:${orphan.id}` });
      await useOrphansStore.getState().refresh();
      showToast({ tone: 'success', message: `Moved “${label}” to ${projectLabel(chosen.projectId)}.`, detail: 'It is the last tab there.' });
    } catch (e) {
      setProblem(`The window could not be moved: ${msg(e)}`);
    } finally {
      setBusy(false);
    }
  };
  const forget = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const result = await useOrphansStore.getState().forget(orphan.id);
      if (!result.ok) setProblem(result.reason === 'memory-failed' ? FORGET_MEMORY_FAILED : 'That window is no longer listed.');
    } catch (e) {
      setProblem(`The window could not be forgotten: ${msg(e)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="flex flex-col gap-[6px] rounded border border-edge bg-bg px-[8px] py-[6px] text-[13px]" data-orphan={orphan.id}>
      <div className="flex items-center gap-[8px]">
        <span className="shrink-0" aria-hidden="true">
          {orphan.kind === 'agent' ? <HarnessIcon harness={orphan.harness} size={12} /> : <TerminalIcon size={12} />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium text-fg">{label}</span>
          <span className="block truncate text-[12px] text-dim">
            {orphan.kind === 'agent' ? 'Agent window' : 'Terminal window'} · {host} · {orphan.directory}
          </span>
        </span>
        {mode === 'idle' ? (
          <>
            {orphan.kind === 'agent' ? (
              <Button size="sm" onClick={() => setMode('move')} aria-label={`Move ${label} to a project`}>
                Move to…
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" onClick={() => setMode('forget')} aria-label={`Forget ${label}`}>
              Forget
            </Button>
          </>
        ) : null}
      </div>
      {orphan.kind === 'terminal' && mode === 'idle' ? (
        <span className="text-[12px] text-dim">A terminal window can only be forgotten here; its shell keeps running on {host}.</span>
      ) : null}
      {mode === 'move' ? (
        <div className="flex flex-col gap-[6px]">
          <fieldset className="flex flex-col gap-[2px]" aria-labelledby={legend}>
            <span id={legend} className="text-[12px] font-medium text-fg">
              Move to
            </span>
            {targets.length === 0 ? <p className="text-[12px] text-dim">There is no project yet. Create one in Manage projects.</p> : null}
            {targets.map((t) => (
              <label key={t.projectId} className={cn('flex items-center gap-[8px] px-[4px] text-[13px]', t.refusal && 'text-muted')}>
                <input
                  type="radio"
                  name={`orphan-target-${orphan.id}`}
                  checked={target === t.projectId}
                  disabled={t.refusal !== null}
                  onChange={() => setTarget(t.projectId)}
                />
                <span className="min-w-0 flex-1 truncate">{t.label}</span>
                {t.refusal ? <span className="text-[12px] text-dim">on another host</span> : null}
              </label>
            ))}
          </fieldset>
          <div className="flex justify-end gap-[8px]">
            <Button size="sm" disabled={busy} onClick={() => setMode('idle')}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" disabled={busy || !chosen || chosen.refusal !== null} onClick={() => void move()}>
              {busy ? 'Moving…' : 'Move'}
            </Button>
          </div>
        </div>
      ) : null}
      {mode === 'forget' ? (
        <div className="flex flex-col gap-[6px]" data-orphan-forget-confirm>
          <span className="text-[12px]">
            Forget this window? Nothing on {host} is touched: its session keeps running there, but no project lists it
            any more.
          </span>
          <div className="flex justify-end gap-[8px]">
            <Button size="sm" disabled={busy} onClick={() => setMode('idle')} autoFocus>
              Keep
            </Button>
            <Button size="sm" variant="danger" disabled={busy} onClick={() => void forget()}>
              {busy ? 'Forgetting…' : 'Forget window'}
            </Button>
          </div>
        </div>
      ) : null}
      {problem ? (
        <span role="alert" className="text-[12px] text-removed">
          {problem}
        </span>
      ) : null}
    </li>
  );
}
