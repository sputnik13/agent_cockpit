/**
 * Projects as names (step 4; docs/design/ui-host-project-model.md "Project tabs and switching"): Rename, Delete
 * project with an explicit choice for its windows, and Merge into another project. New project (a name and a
 * folder) is `ProjectFolderDialog.tsx`.
 *
 * Main decides and does everything (`projects:rename`, `projects:delete {disposition}`, `projects:merge`); these
 * dialogs say what will happen before it does, ask main, and show its answer. A delete never has a default: the
 * primary button is off until the user picks what happens to the windows, and nothing is preselected (closing ends
 * sessions). A delete that main could not complete (`windows-remain`) keeps the project and lists each window that
 * stayed with its reason, after how many had already moved or closed (they stay where they went); the dialog stays
 * open.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ProjectDeleteDisposition, ProjectDeleteResult, ProjectRenameResult } from '@shared/windows';
import { agentCockpit, useProjectsStore } from '../providerClient';
import { Button, Dialog, Field, cn, showToast } from '../ui';
import { muxSliceOf, useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { windowHasTerminal } from '../terminal/muxTopologyModel';
import { useNameOnlyProjectsStore, useOrphansStore } from '../windows/projectsAsNames';
import { moveTargets, type MoveTargetOption } from '../windows/windowMove';
import { tabLabelsOf, useTerminalTabLabelsStore } from '../workspace/terminalTabLabelsStore';
import { unifiedSelectHandle } from '../workspace/unifiedTabNav';
import { useHarnessStore } from '../agent/harnessStore';
import { ipcErrorText } from '../providerClient/ipcError';
import { addressFieldClass } from '../hosts/AddressFields';

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** A project the dialogs act on: a listed one, or one with a name only (no windows). */
export interface LifecycleProject {
  id: string;
  label: string;
  nameOnly: boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// A project's name: Rename

/**
 * The one-line name dialog behind Rename: a labelled name field (one line, at most 200 characters)
 * whose error line shows an empty name or main's refusal. `onSubmit` gets the trimmed, non-empty name and resolves to
 * the refusal's sentence, or to null once it is done (the dialog then closes).
 */
function ProjectNameDialog({
  open,
  onOpenChange,
  initialName,
  title,
  description,
  submitLabel,
  busyLabel,
  selectOnOpen = false,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** What the field holds each time the dialog opens. */
  initialName: string;
  title: string;
  description: string;
  submitLabel: string;
  busyLabel: string;
  /** Select the prefilled name when the dialog opens. */
  selectOnOpen?: boolean;
  onSubmit: (label: string) => Promise<string | null>;
}): JSX.Element {
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (!open) return;
    setName(initialName);
    setError(null);
    setBusy(false);
  }, [open, initialName]);
  const submit = async (): Promise<void> => {
    if (busy) return;
    const label = name.trim();
    if (!label) {
      setError('Enter a name for the project.');
      inputRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const refusal = await onSubmit(label);
      if (refusal === null) onOpenChange(false);
      else setError(refusal);
    } catch (e) {
      setError(ipcErrorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy || next) onOpenChange(next);
      }}
      title={title}
      description={description}
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        inputRef.current?.focus();
        if (selectOnOpen) inputRef.current?.select();
      }}
      footer={
        <>
          <Button onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void submit()} disabled={busy}>
            {busy ? busyLabel : submitLabel}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="Name" error={error} help="One line, at most 200 characters.">
          {(control) => (
            <input
              {...control}
              ref={inputRef}
              className={addressFieldClass}
              value={name}
              autoComplete="off"
              maxLength={200}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
        <button type="submit" className="sr-only" tabIndex={-1} aria-hidden>
          {submitLabel}
        </button>
      </form>
    </Dialog>
  );
}

/** `projects:rename`; a bridge without it (an older preload, a test double) cannot rename. */
async function renameProject(projectId: string, label: string): Promise<ProjectRenameResult> {
  const rename = (agentCockpit.windows as { renameProject?: (id: string, l: string) => Promise<ProjectRenameResult> }).renameProject;
  if (typeof rename !== 'function') return { ok: false, reason: 'invalid', message: 'This version of the app cannot rename a project.' };
  return rename(projectId, label);
}

/**
 * Rename a project (a listed one or one with a name only): one line, prefilled and selected. Only the name changes;
 * the project's connection and windows are left as they are. Opened from a project tab (double-click) and from
 * Manage projects.
 */
export function RenameProjectDialog({
  project,
  onOpenChange,
}: {
  /** The project to rename; null while closed. */
  project: Pick<LifecycleProject, 'id' | 'label'> | null;
  onOpenChange: (open: boolean) => void;
}): JSX.Element {
  return (
    <ProjectNameDialog
      open={project !== null}
      onOpenChange={onOpenChange}
      initialName={project?.label ?? ''}
      title={`Rename “${project?.label ?? ''}”`}
      description="Only the name changes: the project's windows and connections stay as they are."
      submitLabel="Rename"
      busyLabel="Renaming…"
      selectOnOpen
      onSubmit={async (label) => {
        if (!project || label === project.label) return null;
        const result = await renameProject(project.id, label);
        if (!result.ok) return result.message;
        // Main also sends `evt:projects-changed`; reading now shows the name at once.
        void useProjectsStore.getState().refresh();
        void useNameOnlyProjectsStore.getState().refresh();
        return null;
      }}
    />
  );
}

// ---------------------------------------------------------------------------------------------------------------
// What a delete or merge acts on

/** The windows of a project, as far as the renderer can count them before main does the delete. */
export interface WindowsSummary {
  agents: number;
  /** Cockpit mux terminal windows on the project folder's host (null: its topology is not loaded, so main counts them). */
  homeTerminals: number | null;
  /** Recorded terminal windows on other hosts. */
  otherHostTerminals: number;
}

/** Read a project's windows: main's records, and the project folder's host's mux topology when it is loaded. */
export async function summarizeWindows(projectId: string): Promise<WindowsSummary> {
  const [agents, terminals] = await Promise.all([
    agentCockpit.windows.list(projectId),
    typeof agentCockpit.windows.listTerminals === 'function' ? agentCockpit.windows.listTerminals(projectId) : Promise.resolve([]),
  ]);
  const slice = muxSliceOf(useMuxTopologyStore.getState(), projectId);
  const homeTerminals = slice.loaded
    ? slice.snapshot.sessions.reduce((n, s) => n + s.windows.filter(windowHasTerminal).length, 0)
    : null;
  return { agents: agents.length, homeTerminals, otherHostTerminals: terminals.length };
}

function SummaryText({ summary }: { summary: WindowsSummary }): JSX.Element {
  const parts = [
    plural(summary.agents, 'agent window'),
    summary.homeTerminals === null
      ? 'its terminal windows on its project folder’s host (counted when it runs)'
      : plural(summary.homeTerminals + summary.otherHostTerminals, 'terminal window'),
  ];
  return (
    <div className="flex flex-col gap-[4px]" data-delete-summary>
      <p>This project has {parts.join(' and ')}.</p>
    </div>
  );
}

type RemainingWindow = NonNullable<Extract<ProjectDeleteResult, { ok: false }>['remaining']>[number];

/** The name this renderer knows for a remaining window: its agent tab's title, or the shown strip tab's label. */
function remainingName(projectId: string, windowId: string): { kind: 'agent' | 'terminal'; name: string | null } {
  const names = tabLabelsOf(useTerminalTabLabelsStore.getState(), projectId);
  const agent = useHarnessStore.getState().byProject[projectId]?.tabs.find((t) => t.agentId === windowId);
  if (agent || names[`agent:${windowId}`]) return { kind: 'agent', name: names[`agent:${windowId}`] ?? agent?.title ?? null };
  // A home mux window is named by its daemon window id, a window on another host by its record id: both end its tab id.
  const tab = unifiedSelectHandle(projectId)
    ?.tabs?.()
    .find((t) => t.type === 'terminal' && t.id.endsWith(`:${windowId}`));
  return { kind: 'terminal', name: tab ? (names[tab.id] ?? tab.label) : null };
}

/**
 * The rows of a `windows-remain` refusal, each told apart: "Terminal window 2 of 3 (web)", the kind's position among
 * the remaining windows of that kind when there are several, and the name when this renderer knows it.
 */
export function remainingLabels(projectId: string, remaining: readonly RemainingWindow[]): string[] {
  const named = remaining.map((r) => remainingName(projectId, r.windowId));
  const total = { agent: 0, terminal: 0 };
  for (const n of named) total[n.kind] += 1;
  const seen = { agent: 0, terminal: 0 };
  return named.map((n) => {
    seen[n.kind] += 1;
    const kind = n.kind === 'agent' ? 'Agent window' : 'Terminal window';
    const position = total[n.kind] > 1 ? ` ${seen[n.kind]} of ${total[n.kind]}` : '';
    return `${kind}${position}${n.name ? ` (${n.name})` : ''}`;
  });
}

/**
 * A stopped delete's progress (`windows-remain` with `moved`/`closed`): how many windows had moved or closed before it
 * stopped (they stay where they went) and how many remain. Null when nothing had moved or closed, or main said neither.
 */
export function partialDeleteProgress(result: Extract<ProjectDeleteResult, { ok: false }>): string | null {
  if (result.reason !== 'windows-remain') return null;
  const moved = result.moved ?? 0;
  const closed = result.closed ?? 0;
  if (moved === 0 && closed === 0) return null;
  const parts: string[] = [];
  if (moved > 0) parts.push(`${plural(moved, 'window')} ${moved === 1 ? 'was' : 'were'} moved`);
  if (closed > 0) parts.push(moved > 0 ? `${closed} closed` : `${plural(closed, 'window')} ${closed === 1 ? 'was' : 'were'} closed`);
  const remain = result.remaining?.length ?? 0;
  const left = remain > 0 ? `; ${remain} ${remain === 1 ? 'remains' : 'remain'} in this project` : '';
  return `${parts.join(' and ')} before it stopped (they stay where they went)${left}.`;
}

/** After a delete that stopped part way: what did move or close changed other lists (a name-only target located). */
function refreshAfterPartial(result: Extract<ProjectDeleteResult, { ok: false }>): void {
  if (result.reason === 'windows-remain' && ((result.moved ?? 0) > 0 || (result.closed ?? 0) > 0)) refreshAfterLifecycle();
}

function ResultProblem({ projectId, result }: { projectId: string; result: Extract<ProjectDeleteResult, { ok: false }> }): JSX.Element {
  const progress = partialDeleteProgress(result);
  const labels = remainingLabels(projectId, result.remaining ?? []);
  return (
    <div role="alert" className="flex flex-col gap-[4px] rounded border border-removed/50 px-[8px] py-[6px] text-[12px]" data-delete-refusal>
      <span className="text-removed">{result.message}</span>
      {progress ? (
        <span className="text-fg" data-delete-progress>
          {progress}
        </span>
      ) : null}
      {result.remaining && result.remaining.length > 0 ? (
        <ul className="flex flex-col gap-[2px]" aria-label="Windows that stayed in the project" data-delete-remaining>
          {result.remaining.map((r, i) => (
            <li key={r.windowId}>
              <span className="font-medium text-fg">{labels[i]}</span>
              <span className="text-dim">: {r.message}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** The other projects a project's windows can be moved into (any project: each window stays on its own host). */
function useTargets(project: LifecycleProject | null): MoveTargetOption[] {
  const projects = useProjectsStore((s) => s.projects);
  const nameOnly = useNameOnlyProjectsStore((s) => s.projects);
  return useMemo(() => (project ? moveTargets(project.id, projects, nameOnly) : []), [project, projects, nameOnly]);
}

function TargetList({
  name,
  targets,
  value,
  onChange,
  label,
}: {
  name: string;
  targets: MoveTargetOption[];
  value: string | null;
  onChange: (id: string) => void;
  label: string;
}): JSX.Element {
  const legend = useId();
  return (
    <fieldset className="flex flex-col gap-[2px]" aria-labelledby={legend} data-target-list={name}>
      <span id={legend} className="text-[12px] font-medium text-fg">
        {label}
      </span>
      {targets.length === 0 ? <p className="text-[12px] text-dim">There is no other project.</p> : null}
      {targets.map((t) => (
        <TargetRadio key={t.projectId} name={name} target={t} checked={value === t.projectId} onChange={() => onChange(t.projectId)} />
      ))}
    </fieldset>
  );
}

function TargetRadio({
  name,
  target,
  checked,
  onChange,
}: {
  name: string;
  target: MoveTargetOption;
  checked: boolean;
  onChange: () => void;
}): JSX.Element {
  const noteId = useId();
  // A refusal is its own sentence (`MoveTargetOption.refusal`); no project is refused for where its folder is.
  const note = target.refusal ?? (target.nameOnly ? 'No windows yet: the first window placed in it decides its project folder.' : null);
  return (
    <div className="flex flex-col px-[4px] py-[1px]">
      <label className={cn('flex items-center gap-[8px] text-[13px]', target.refusal && 'text-muted')}>
        <input
          type="radio"
          name={name}
          checked={checked}
          disabled={target.refusal !== null}
          onChange={onChange}
          {...(note ? { 'aria-describedby': noteId } : {})}
        />
        <span className="min-w-0 flex-1 truncate">{target.label}</span>
      </label>
      {note ? (
        <span id={noteId} className="ml-[24px] text-[12px] text-dim">
          {note}
        </span>
      ) : null}
    </div>
  );
}

function deletedToast(label: string, result: Extract<ProjectDeleteResult, { ok: true }>, into?: string): void {
  const detail =
    result.moved > 0
      ? `${plural(result.moved, 'window')} moved${into ? ` to ${into}` : ''}.`
      : result.closed > 0
        ? `${plural(result.closed, 'window')} closed.`
        : result.kept > 0
          ? `${plural(result.kept, 'window')} kept: see Windows from deleted projects in Manage projects.`
          : 'It had no windows.';
  showToast({ tone: 'success', message: `Deleted “${label}”.`, detail });
}

/** After main deleted or merged: read the lists again (main also sends `evt:projects-changed`). */
function refreshAfterLifecycle(): void {
  void useProjectsStore.getState().refresh();
  void useNameOnlyProjectsStore.getState().refresh();
  void useOrphansStore.getState().refresh();
}

// ---------------------------------------------------------------------------------------------------------------
// Delete

type Choice = 'move' | 'close' | 'keep';

const CONSEQUENCE: Record<Choice, string> = {
  move: "Every window moves to the end of the chosen project's tabs and keeps running. A window that cannot move stays here, and then the project is not deleted (the others have moved).",
  close:
    'Every window closes: agent sessions end (a running turn stops, a pending approval or question is declined) and terminal windows end with the programs in them. This cannot be undone. A window that cannot be closed stays, and then the project is not deleted.',
  keep: 'The project is removed and its windows stay on their hosts, still running. They are listed under Windows from deleted projects in Manage projects, where you can move or forget each.',
};

export function DeleteProjectDialog({
  project,
  onOpenChange,
}: {
  /** The project to delete; null while closed. */
  project: LifecycleProject | null;
  onOpenChange: (open: boolean) => void;
}): JSX.Element {
  const open = project !== null;
  const targets = useTargets(project);
  const [summary, setSummary] = useState<WindowsSummary | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [reading, setReading] = useState(0);
  const [choice, setChoice] = useState<Choice | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Extract<ProjectDeleteResult, { ok: false }> | null>(null);
  const keepRef = useRef<HTMLButtonElement | null>(null);
  const group = useId();
  useEffect(() => {
    if (!project) return;
    setChoice(null);
    setTarget(null);
    setBusy(false);
    setProblem(null);
    setSummary(null);
    setSummaryError(null);
    if (project.nameOnly) return;
    let live = true;
    summarizeWindows(project.id)
      .then((s) => live && setSummary(s))
      .catch((e: unknown) => live && setSummaryError(ipcErrorText(e)));
    return () => {
      live = false;
    };
  }, [project, reading]);

  const disposition: ProjectDeleteDisposition | null = project?.nameOnly
    ? // A name-only project has no window: what happens to "its windows" is nothing (main ignores it).
      { kind: 'keep' }
    : choice === 'move'
      ? target
        ? { kind: 'move', targetProjectId: target }
        : null
      : choice === 'close'
        ? { kind: 'close' }
        : choice === 'keep'
          ? { kind: 'keep' }
          : null;

  const submit = async (): Promise<void> => {
    if (!project || !disposition || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const result = await agentCockpit.windows.deleteProject(project.id, disposition);
      if (!result.ok) {
        setProblem(result);
        refreshAfterPartial(result);
        return;
      }
      onOpenChange(false);
      deletedToast(project.label, result, disposition.kind === 'move' ? targets.find((t) => t.projectId === disposition.targetProjectId)?.label : undefined);
      refreshAfterLifecycle();
    } catch (e) {
      setProblem({ ok: false, reason: 'failed', message: `The project was not deleted: ${ipcErrorText(e)}` });
    } finally {
      setBusy(false);
    }
  };

  // Closing ends sessions: it is confirmed only once the user has been told how many windows it closes.
  const closeWaits = choice === 'close' && !project?.nameOnly && summary === null;
  const closeWaitsId = useId();
  const confirmLabel = busy
    ? 'Deleting…'
    : project?.nameOnly
      ? 'Delete project'
      : choice === 'move'
        ? 'Move windows and delete'
        : choice === 'close'
          ? 'Close windows and delete'
          : choice === 'keep'
            ? 'Keep windows and delete'
            : 'Delete project';

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy || next) onOpenChange(next);
      }}
      role="alertdialog"
      title={`Delete “${project?.label ?? ''}”?`}
      onOpenAutoFocus={(e) => {
        // The safe choice has the focus.
        e.preventDefault();
        keepRef.current?.focus();
      }}
      footer={
        <>
          <Button ref={keepRef} onClick={() => onOpenChange(false)} disabled={busy}>
            Keep project
          </Button>
          <Button
            variant={choice === 'close' ? 'danger' : 'primary'}
            onClick={() => void submit()}
            disabled={busy || !disposition || closeWaits}
            {...(closeWaits ? { 'aria-describedby': closeWaitsId } : {})}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-[12px]">
        <p className="text-dim">Deleting a project never deletes files on any host.</p>
        {project?.nameOnly ? (
          <p data-delete-summary>It has no windows yet, so nothing else changes.</p>
        ) : summaryError ? (
          <div role="alert" className="flex items-center gap-[8px] text-[12px] text-removed">
            <span>The project’s windows could not be counted: {summaryError}</span>
            <Button size="sm" onClick={() => setReading((n) => n + 1)}>
              Retry
            </Button>
          </div>
        ) : summary ? (
          <SummaryText summary={summary} />
        ) : (
          <p className="text-dim" data-delete-summary-loading>
            Counting the project’s windows…
          </p>
        )}
        {project && !project.nameOnly ? (
          <fieldset className="flex flex-col gap-[6px]" aria-labelledby={group} data-delete-choices>
            <span id={group} className="text-[12px] font-medium text-fg">
              What happens to its windows
            </span>
            {(['move', 'close', 'keep'] as const).map((c) => (
              <div key={c} className="flex flex-col gap-[2px]">
                <label className={cn('flex items-center gap-[8px] text-[13px]', c === 'close' && 'text-removed')}>
                  <input type="radio" name="delete-disposition" checked={choice === c} onChange={() => setChoice(c)} />
                  <span>
                    {c === 'move'
                      ? 'Move them to another project'
                      : c === 'close'
                        ? 'Close them (ends their sessions)'
                        : 'Keep them, without a project'}
                  </span>
                </label>
                {c === 'move' && choice === 'move' ? (
                  <div className="ml-[24px]">
                    <TargetList name="delete-target" targets={targets} value={target} onChange={setTarget} label="Move to" />
                  </div>
                ) : null}
              </div>
            ))}
          </fieldset>
        ) : null}
        {choice ? (
          <p className={cn('text-[12px]', choice === 'close' ? 'text-removed' : 'text-fg')} data-delete-consequence>
            {CONSEQUENCE[choice]}
          </p>
        ) : project && !project.nameOnly ? (
          <p className="text-[12px] text-dim">Choose what happens to its windows; nothing is chosen for you.</p>
        ) : null}
        {closeWaits ? (
          <p id={closeWaitsId} className="text-[12px] text-dim" data-delete-close-waits>
            {summaryError
              ? 'Closing waits until the windows have been counted: retry the count first.'
              : 'Closing waits until the windows have been counted.'}
          </p>
        ) : null}
        {problem && project ? <ResultProblem projectId={project.id} result={problem} /> : null}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Merge

export function MergeProjectDialog({
  project,
  onOpenChange,
}: {
  /** The project merged away; null while closed. */
  project: LifecycleProject | null;
  onOpenChange: (open: boolean) => void;
}): JSX.Element {
  const targets = useTargets(project);
  const [target, setTarget] = useState<string | null>(null);
  const [summary, setSummary] = useState<WindowsSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Extract<ProjectDeleteResult, { ok: false }> | null>(null);
  useEffect(() => {
    if (!project) return;
    setTarget(null);
    setBusy(false);
    setProblem(null);
    setSummary(null);
    let live = true;
    summarizeWindows(project.id)
      .then((s) => live && setSummary(s))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [project]);
  const into = targets.find((t) => t.projectId === target);
  const submit = async (): Promise<void> => {
    if (!project || !target || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const result = await agentCockpit.windows.mergeProjects(project.id, target);
      if (!result.ok) {
        setProblem(result);
        refreshAfterPartial(result);
        return;
      }
      onOpenChange(false);
      deletedToast(project.label, result, into?.label);
      refreshAfterLifecycle();
    } catch (e) {
      setProblem({ ok: false, reason: 'failed', message: `The projects were not merged: ${ipcErrorText(e)}` });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={project !== null}
      onOpenChange={(next) => {
        if (!busy || next) onOpenChange(next);
      }}
      title={`Merge “${project?.label ?? ''}” into another project`}
      description="Every window moves to the end of the other project's tabs and keeps running; then this project is deleted. Files on the hosts are not touched."
      footer={
        <>
          <Button onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void submit()} disabled={busy || !into || into.refusal !== null}>
            {busy ? 'Merging…' : into ? `Merge into ${into.label}` : 'Merge'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-[12px]">
        {summary ? <SummaryText summary={summary} /> : null}
        <TargetList name="merge-target" targets={targets} value={target} onChange={setTarget} label="Merge into" />
        {into ? (
          <p className="text-[12px]" data-merge-consequence>
            {summary && summary.homeTerminals !== null
              ? `${plural(summary.agents + summary.homeTerminals + summary.otherHostTerminals, 'window')} move to ${into.label}`
              : `Its windows move to ${into.label}`}
            , then “{project?.label}” is deleted. A window that cannot move stays in “{project?.label}”, and then it is
            not deleted (the others have moved).
          </p>
        ) : null}
        {problem && project ? <ResultProblem projectId={project.id} result={problem} /> : null}
      </div>
    </Dialog>
  );
}
