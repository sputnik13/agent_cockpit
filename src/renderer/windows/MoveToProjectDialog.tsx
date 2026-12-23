/**
 * "Move to project…" (a strip tab's menu; step 4, P4.6; docs/design/ui-host-project-model.md "Window strip", journey
 * "Reorganise"): pick the project the window goes to, or name a new one. The window keeps running on its host; only
 * the tab changes project, and it lands at the end of the target's tabs.
 *
 * Every project is listed. One whose home is on another host is listed disabled with the reason and the "open a new
 * one there" action (a window never changes host). Main decides (`windows:move`); its refusal is shown in the dialog
 * with its reason and, where there is one, the follow-up (Reconnect to update, Open Hosts). Nothing is preselected.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ProjectCreateResult, WindowMoveResult } from '@shared/windows';
import { Button, Dialog, cn } from '../ui';
import { useProjectsStore } from '../providerClient';
import type { StripTab } from '../workspace/useUnifiedStrip';
import { useNameOnlyProjectsStore } from './projectsAsNames';
import { runRefusalAction } from './moveOutcome';
import {
  ENDED_TARGET_REASON,
  moveAvailability,
  moveTargets,
  moveWindowToProject,
  refusalAction,
  refusalSentence,
  type MoveTargetOption,
  type RefusalAction,
} from './windowMove';

const NEW_PROJECT = '\u0000new';
const field =
  'h-[28px] w-full rounded border border-control-edge bg-bg px-[8px] text-[13px] text-fg outline-none focus-ring aria-[invalid=true]:border-removed';
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export interface MoveToProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  /** The tab whose window moves (held while the dialog is open). */
  tab: StripTab | null;
  /** The move was done (main moved it and the stores were read again). */
  onMoved: (result: Extract<WindowMoveResult, { ok: true }>) => void;
}

export function MoveToProjectDialog({ open, onOpenChange, projectId, tab, onMoved }: MoveToProjectDialogProps): JSX.Element {
  const projects = useProjectsStore((s) => s.projects);
  const nameOnly = useNameOnlyProjectsStore((s) => s.projects);
  const [choice, setChoice] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<{ message: string; action: RefusalAction | null; targetProjectId: string } | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  /** The project this dialog created (New project…): chosen from then on, so a retry never creates another. */
  const [created, setCreated] = useState<{ id: string; label: string } | null>(null);
  /** Targets main refused because every terminal tab there has ended (`target-exited`), while the dialog is open. */
  const [endedTargets, setEndedTargets] = useState<ReadonlySet<string>>(() => new Set());
  const nameRef = useRef<HTMLInputElement | null>(null);
  const targetsRef = useRef<HTMLFieldSetElement | null>(null);
  const legend = useId();
  useEffect(() => {
    if (!open) return;
    setChoice(null);
    setNewName('');
    setBusy(false);
    setRefusal(null);
    setNameError(null);
    setEndedTargets(new Set());
    setCreated(null);
  }, [open]);

  const avail = useMemo(() => (open && tab ? moveAvailability(projectId, tab) : null), [open, tab, projectId]);
  const hostId = avail?.offered ? avail.hostId : null;
  const targets: MoveTargetOption[] = useMemo(
    () =>
      (hostId ? moveTargets(projectId, hostId, projects, nameOnly) : []).map((t) =>
        t.refusal === null && endedTargets.has(t.projectId) ? { ...t, refusal: ENDED_TARGET_REASON } : t,
      ),
    [hostId, projectId, projects, nameOnly, endedTargets],
  );
  const homeScope = avail?.offered ? avail.scopeId === null || avail.scopeId === projectId : true;
  const newThere = tab ? refusalAction('other-host', tab, homeScope) : null;
  const label = tab?.label ?? 'window';

  const submit = async (): Promise<void> => {
    if (busy || !tab || !choice) return;
    setRefusal(null);
    setNameError(null);
    let targetProjectId = choice;
    setBusy(true);
    try {
      if (choice === NEW_PROJECT) {
        const name = newName.trim();
        if (!name) {
          setNameError('Enter a name for the new project.');
          nameRef.current?.focus();
          return;
        }
        let made: ProjectCreateResult;
        try {
          made = await useNameOnlyProjectsStore.getState().create(name);
        } catch (e) {
          // The typed name stays in the field for another try.
          setNameError(`The project could not be created: ${msg(e)}`);
          nameRef.current?.focus();
          return;
        }
        if (!made.ok) {
          setNameError(made.message);
          nameRef.current?.focus();
          return;
        }
        targetProjectId = made.project.id;
        // From now on the new project is the choice: a retry after a refusal moves into it, never creates another.
        setCreated({ id: made.project.id, label: made.project.label });
        setChoice(made.project.id);
      }
      const result = await moveWindowToProject(projectId, tab, targetProjectId);
      if (result.ok) {
        onMoved(result);
        onOpenChange(false);
        return;
      }
      if (result.reason === 'target-exited') setEndedTargets((cur) => new Set(cur).add(targetProjectId));
      setRefusal({ message: refusalSentence(result.reason, result.message), action: refusalAction(result.reason, tab, homeScope), targetProjectId });
    } catch (e) {
      setRefusal({ message: `The window could not be moved: ${msg(e)}`, action: null, targetProjectId });
    } finally {
      setBusy(false);
    }
  };

  const chosen = targets.find((t) => t.projectId === choice);
  const canSubmit = !busy && !!choice && (choice === NEW_PROJECT || (chosen !== undefined && chosen.refusal === null));

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy || next) onOpenChange(next);
      }}
      title={`Move “${label}” to another project`}
      description="The window keeps running on its host; only its tab changes project. It is added at the end of that project's tabs."
      footer={
        <>
          <Button onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void submit()} disabled={!canSubmit}>
            {busy ? 'Moving…' : 'Move'}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        className="flex flex-col gap-[12px]"
      >
        <fieldset ref={targetsRef} className="flex flex-col gap-[4px]" aria-labelledby={legend} data-move-targets>
          <span id={legend} className="text-[12px] font-medium text-fg">
            Move to
          </span>
          {targets.length === 0 ? (
            <p className="text-[12px] text-dim" data-move-no-targets>
              There is no other project yet. Name a new one below.
            </p>
          ) : null}
          {targets.map((t) => (
            <TargetRow
              key={t.projectId}
              target={t}
              checked={choice === t.projectId}
              onChoose={() => setChoice(t.projectId)}
              {...(t.refusal && newThere
                ? { onNewThere: () => {
                      onOpenChange(false);
                      runRefusalAction(newThere, { projectId, targetProjectId: t.projectId });
                    }, newThereLabel: newThere.label }
                : {})}
            />
          ))}
          <label className="flex items-center gap-[8px] rounded px-[4px] py-[2px] text-[13px]">
            <input
              type="radio"
              name="move-target"
              checked={choice === NEW_PROJECT}
              onChange={() => {
                setChoice(NEW_PROJECT);
                requestAnimationFrame(() => nameRef.current?.focus());
              }}
            />
            <span>New project…</span>
          </label>
          {choice === NEW_PROJECT ? (
            <div className="ml-[24px] flex flex-col gap-[4px]">
              <input
                ref={nameRef}
                aria-label="Name of the new project"
                aria-invalid={nameError ? true : undefined}
                className={field}
                value={newName}
                placeholder="e.g. release work"
                autoComplete="off"
                onChange={(e) => setNewName(e.target.value)}
              />
              <span className={cn('text-[12px]', nameError ? 'text-removed' : 'text-dim')} {...(nameError ? { role: 'alert' } : {})}>
                {nameError ?? 'The project is created with this name; this window places it on its host.'}
              </span>
            </div>
          ) : null}
        </fieldset>
        {created ? (
          <p role="status" className="text-[12px] text-fg" data-move-created>
            Project “{created.label}” was created and is chosen.
          </p>
        ) : null}
        {refusal ? (
          <div role="alert" className="flex flex-col gap-[6px] rounded border border-removed/50 px-[8px] py-[6px] text-[12px]" data-move-refusal>
            <span className="text-removed">{refusal.message}</span>
            {refusal.action ? (
              <span>
                <Button
                  size="sm"
                  onClick={() => {
                    const action = refusal.action!;
                    if (action.kind === 'choose-another') {
                      // The dialog stays: the refused project is now off, and the choice is the user's again.
                      setChoice(null);
                      setRefusal(null);
                      targetsRef.current?.querySelector<HTMLInputElement>('input[type="radio"]:not(:disabled)')?.focus();
                      return;
                    }
                    onOpenChange(false);
                    runRefusalAction(action, {
                      projectId,
                      targetProjectId: refusal.targetProjectId,
                      scopeId: avail?.offered ? avail.scopeId : null,
                    });
                  }}
                >
                  {refusal.action.label}
                </Button>
              </span>
            ) : null}
          </div>
        ) : null}
        <button type="submit" className="sr-only" tabIndex={-1} aria-hidden>
          Move
        </button>
      </form>
    </Dialog>
  );
}

function TargetRow({
  target,
  checked,
  onChoose,
  onNewThere,
  newThereLabel,
}: {
  target: MoveTargetOption;
  checked: boolean;
  onChoose: () => void;
  onNewThere?: () => void;
  newThereLabel?: string;
}): JSX.Element {
  const noteId = useId();
  const note = target.refusal ?? (target.nameOnly ? 'No windows yet: this window places it on its host.' : null);
  return (
    <div className="flex flex-col gap-[2px] rounded px-[4px] py-[2px]" data-move-target={target.projectId}>
      <label className={cn('flex items-center gap-[8px] text-[13px]', target.refusal && 'text-muted')}>
        <input
          type="radio"
          name="move-target"
          checked={checked}
          disabled={target.refusal !== null}
          onChange={onChoose}
          {...(note ? { 'aria-describedby': noteId } : {})}
        />
        <span className="min-w-0 flex-1 truncate">{target.label}</span>
      </label>
      {note ? (
        <span id={noteId} className="ml-[24px] text-[12px] text-dim">
          {note}
        </span>
      ) : null}
      {onNewThere && newThereLabel ? (
        <span className="ml-[24px]">
          <Button size="sm" variant="ghost" aria-label={`${newThereLabel}: ${target.label}`} onClick={onNewThere}>
            {newThereLabel}
          </Button>
        </span>
      ) : null}
    </div>
  );
}
