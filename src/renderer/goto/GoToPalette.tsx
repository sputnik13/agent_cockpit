/**
 * Go to (⇧⌘P; step 4, P4.6; docs/design/ui-host-project-model.md "Project tabs and switching"): a modal quick switcher
 * that finds a window (a tab of any project) or a project by typing. Keyboard only: the field keeps focus, ↑/↓ move
 * the highlighted row (`aria-activedescendant`), Enter goes there, Escape closes. A click on a row goes there too.
 *
 * Focus (CLAUDE.md "All projects area", "Panel focus"): going to a window is an explicit select, so the dialog's own
 * focus return is skipped and the strip's select-and-focus puts the keyboard in that window's body. Going to a project
 * runs after the dialog has returned the focus to where it was, so the project switch's own restore follows the
 * automatic-focus rule (`mayTakeFocusAutomatically`): from the All projects area's docked list the keyboard stays
 * there, as it does after a click on a project tab.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { HARNESS_LABELS } from '@shared/agent/types';
import { useProjectsStore } from '../providerClient';
import { Badge, Dialog, StateBlock, cn } from '../ui';
import { FolderIcon, SearchIcon, TerminalIcon } from '../ui/icons';
import { HarnessIcon } from '../agent/HarnessIcon';
import { filterGoTo, goTo, goToRows, type GoToRow } from './goToModel';
import { useGoToStore } from './useGoTo';

function RowBody({ row }: { row: GoToRow }) {
  if (row.kind === 'project') {
    return (
      <>
        <FolderIcon size={14} className="shrink-0 text-dim" />
        <span className="min-w-0 flex-1 truncate">{row.label}</span>
        <span className="shrink-0 text-[11px] text-dim">
          {row.active ? 'Current project' : row.offline ? 'Not connected' : 'Project'}
        </span>
      </>
    );
  }
  const kind = row.type === 'agent' ? (row.harness ? HARNESS_LABELS[row.harness] : 'Agent') : 'Terminal';
  return (
    <>
      {row.type === 'agent' ? (
        <HarnessIcon harness={row.harness} size={14} className="shrink-0" />
      ) : (
        <TerminalIcon size={14} className="shrink-0 text-dim" />
      )}
      <span className={cn('min-w-0 flex-1 truncate', row.offline && 'line-through')}>{row.label}</span>
      {row.needsYou && <Badge tone="warn">Needs you</Badge>}
      <span className="shrink-0 truncate text-[11px] text-dim">
        {[kind, row.projectLabel, row.hostName, row.offline ? 'not connected' : null].filter(Boolean).join(' · ')}
      </span>
    </>
  );
}

export function GoToPalette() {
  const open = useGoToStore((s) => s.open);
  const setOpen = useGoToStore((s) => s.setOpen);
  const projects = useProjectsStore((s) => s.projects);
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  const chosen = useRef<GoToRow | null>(null);
  const listId = useId();
  const optionId = (i: number): string => `${listId}-o${i}`;

  // Read when it opens and when the project list changes while it shows (a project removed elsewhere):
  // `projects` is the trigger, `goToRows` reads the stores itself.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const rows = useMemo(() => (open ? goToRows() : []), [open, projects]);
  const shown = useMemo(() => filterGoTo(rows, query), [rows, query]);
  const windows = shown.filter((r) => r.kind === 'window');
  const projectRows = shown.filter((r) => r.kind === 'project');
  const ordered = [...windows, ...projectRows];
  const current = ordered.length === 0 ? -1 : Math.min(at, ordered.length - 1);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setAt(0);
  }, [open]);

  // Keep the highlighted row in view as ↑/↓ move it.
  useEffect(() => {
    if (current < 0) return;
    document.getElementById(optionId(current))?.scrollIntoView?.({ block: 'nearest' });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- optionId derives from the stable listId
  }, [current]);

  const choose = (row: GoToRow): void => {
    chosen.current = row;
    setOpen(false);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (ordered.length === 0) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setAt((current + step + ordered.length) % ordered.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const row = ordered[current];
      if (row) choose(row);
    }
  };

  const option = (row: GoToRow, i: number) => (
    <li
      key={row.key}
      id={optionId(i)}
      role="option"
      aria-selected={i === current}
      data-goto-row={row.kind}
      className={cn(
        'flex min-w-0 cursor-pointer items-center gap-[8px] rounded-sm px-[8px] py-[4px] text-[13px] text-fg',
        i === current ? 'bg-accent/20' : 'hover:bg-elev',
      )}
      // Keep the keyboard in the field: a click chooses without moving focus.
      onMouseDown={(e) => e.preventDefault()}
      onMouseMove={() => i !== current && setAt(i)}
      onClick={() => choose(row)}
    >
      <RowBody row={row} />
    </li>
  );

  const nothing = projects.length === 0;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) chosen.current = null;
        setOpen(next);
      }}
      title="Go to"
      bodyClassName="flex min-h-0 flex-col gap-[8px] px-[16px] py-[12px]"
      onCloseAutoFocus={(e) => {
        const row = chosen.current;
        chosen.current = null;
        if (!row) return;
        if (row.kind === 'window') {
          // An explicit select: the strip focuses the window's body; nothing goes back to where focus was.
          e.preventDefault();
          goTo(row);
        } else {
          // After the dialog's focus return, so the switch's automatic restore sees where the keyboard is.
          setTimeout(() => goTo(row), 0);
        }
      }}
    >
      <div className="flex items-center gap-[8px] rounded border border-control-edge bg-bg px-[8px] focus-within:ring-1 focus-within:ring-accent">
        <SearchIcon size={14} className="shrink-0 text-dim" />
        <input
          role="combobox"
          aria-label="Project or window name"
          aria-expanded={ordered.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          {...(current >= 0 ? { 'aria-activedescendant': optionId(current) } : {})}
          className="h-[28px] min-w-0 flex-1 bg-transparent text-[13px] text-fg outline-none"
          placeholder="Type a project or window name"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setAt(0);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      <div className="max-h-[50vh] min-h-[80px] overflow-y-auto">
        {nothing ? (
          <StateBlock kind="empty" title="No projects yet" detail="Add a project to go to it from here." />
        ) : ordered.length === 0 ? (
          <StateBlock kind="no-match" title={`No project or window matches “${query.trim()}”`} />
        ) : (
          <div id={listId} role="listbox" aria-label="Projects and windows" className="flex flex-col gap-[2px]">
            {windows.length > 0 && (
              <ul role="group" aria-label="Windows" className="flex flex-col gap-[2px]">
                <li role="presentation" aria-hidden className="px-[8px] pb-[2px] pt-[4px] text-[11px] font-semibold uppercase text-dim">
                  Windows
                </li>
                {windows.map((r, i) => option(r, i))}
              </ul>
            )}
            {projectRows.length > 0 && (
              <ul role="group" aria-label="Projects" className="flex flex-col gap-[2px]">
                <li role="presentation" aria-hidden className="px-[8px] pb-[2px] pt-[6px] text-[11px] font-semibold uppercase text-dim">
                  Projects
                </li>
                {projectRows.map((r, i) => option(r, windows.length + i))}
              </ul>
            )}
          </div>
        )}
      </div>
      <p className="text-[11px] text-dim" aria-hidden>
        ↑ ↓ to choose · Enter to go · Esc to close
      </p>
    </Dialog>
  );
}
