import { useEffect, useMemo, useState } from 'react';
import { useNotesStore } from './notesStore';
import { countNotes, groupNotes, isResolved, lineRef, noteTime, type NoteFilter } from './noteGroups';
import { useProjectsStore } from '../providerClient';
import {
  Badge,
  Button,
  FilterChip,
  IconButton,
  Panel,
  PanelBody,
  PanelHeaderActions,
  SEARCH_INPUT_CLASS,
  SearchField,
  StateBlock,
  Toolbar,
  ToolbarSpacer,
  cn,
  showToast,
} from '../ui';
import { NoProjectState } from '../workspace/panelStates';
import { useWorkspaceControlsStore } from '../workspace/workspaceControlsStore';
import { PanelIds } from '../workspace/panelIds';
import { focusPanel } from '../workspace/panelFocus';
import { CheckIcon, CloseIcon, CopyIcon, RefreshIcon } from '../ui/icons';
import type { NoteRecord } from '@shared/ipc/channels';
import { ipcErrorText } from '../providerClient/ipcError';

const DEFAULT_FILTER: NoteFilter = { open: true, resolved: false, text: '' };

/** A filter chip (ui-design-language.md, "Filter chip"): a rounded toggle with a label and a count. */
function NoteRow({ note }: { note: NoteRecord }): JSX.Element {
  const setResolved = useNotesStore((s) => s.setResolved);
  const remove = useNotesStore((s) => s.remove);
  const resolved = isResolved(note);
  const ref = lineRef(note);
  // A failed write says so (the list is unchanged); a finished one may remove the focused button from the list
  // (resolving while only Open shows, deleting), so the keyboard goes back into the panel.
  const act = async (what: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
      focusPanel(PanelIds.notes);
    } catch (err) {
      showToast({ tone: 'error', message: `Could not ${what}`, detail: ipcErrorText(err) });
    }
  };
  return (
    <li className="flex items-start gap-[8px] border-l-2 border-transparent px-[8px] py-[6px] hover:bg-elev">
      <span className="w-[44px] shrink-0 pt-[1px] font-mono text-[11px] text-dim" title={ref ? `Line ${note.line}` : undefined}>
        {ref}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-[6px]">
          <span
            className={cn(
              'whitespace-pre-wrap break-words text-[13px]',
              resolved ? 'text-dim line-through' : 'text-fg',
            )}
          >
            {note.body}
          </span>
          {resolved ? <Badge>Resolved</Badge> : null}
        </div>
        <div className="text-[11px] text-dim" title={note.updatedAt}>
          {noteTime(note.updatedAt)}
        </div>
      </div>
      {resolved ? (
        <IconButton label="Reopen note" size="sm" onClick={() => void act('reopen the note', () => setResolved(note.id, false))}>
          <RefreshIcon />
        </IconButton>
      ) : (
        <IconButton label="Resolve note" size="sm" onClick={() => void act('resolve the note', () => setResolved(note.id, true))}>
          <CheckIcon />
        </IconButton>
      )}
      <IconButton label="Delete note" size="sm" onClick={() => void act('delete the note', () => remove(note.id))}>
        <CloseIcon />
      </IconButton>
    </li>
  );
}

/**
 * Local review notes for the active project (docs/design/ui-ux-revamp.md, "Run and Notes"): grouped under their
 * file with line references, an Open/Resolved filter with counts, a text filter, and Markdown export.
 */
export function NotesPanel(): JSX.Element {
  const activeId = useProjectsStore((s) => s.activeId);
  const notes = useNotesStore((s) => s.notes);
  const loading = useNotesStore((s) => s.loading);
  const error = useNotesStore((s) => s.error);
  const load = useNotesStore((s) => s.load);
  const add = useNotesStore((s) => s.add);
  const exportMarkdown = useNotesStore((s) => s.exportMarkdown);
  const [draft, setDraft] = useState('');
  const [filter, setFilter] = useState<NoteFilter>(DEFAULT_FILTER);

  useEffect(() => {
    void load();
  }, [activeId, load]);

  const counts = useMemo(() => countNotes(notes), [notes]);
  const groups = useMemo(() => groupNotes(notes, filter), [notes, filter]);

  if (!activeId) {
    return (
      <Panel>
        <NoProjectState detail="Notes attach to a project: open one to read or add its notes." />
      </Panel>
    );
  }

  async function onExport(): Promise<void> {
    try {
      await navigator.clipboard.writeText(await exportMarkdown());
      showToast({ tone: 'success', message: 'Copied all notes as Markdown' });
    } catch (err) {
      showToast({ tone: 'error', message: 'Could not copy the notes', detail: ipcErrorText(err) });
    }
  }

  const body = (): JSX.Element => {
    if (notes.length === 0) {
      if (error) {
        return (
          <StateBlock
            kind="error"
            title="Could not read this project's notes"
            detail={error}
            actions={[{ label: 'Retry', primary: true, onAction: () => void load() }]}
          />
        );
      }
      if (loading) return <StateBlock kind="loading" title="Loading notes…" />;
      return (
        <StateBlock
          kind="empty"
          title="No notes yet"
          detail='Select lines in the Content panel and choose "Add note" to leave yourself or an agent a comment, or write a note for the whole project below.'
          actions={[{ label: 'Open Content', onAction: () => useWorkspaceControlsStore.getState().openPanel(PanelIds.content) }]}
        />
      );
    }
    if (groups.length === 0) {
      return (
        <StateBlock
          kind="no-match"
          title="No notes match"
          detail={
            !filter.open && !filter.resolved
              ? 'Both Open and Resolved are off.'
              : `${notes.length} ${notes.length === 1 ? 'note is' : 'notes are'} hidden by the filter.`
          }
          actions={[{ label: 'Clear filters', primary: true, onAction: () => setFilter(DEFAULT_FILTER) }]}
        />
      );
    }
    return (
      <div>
        {groups.map((g) => (
          <section key={g.key} aria-label={g.label}>
            <h3 className="sticky top-0 z-[1] flex h-[24px] items-center gap-[6px] border-b border-edge bg-bg px-[8px] text-[11px] font-semibold text-dim">
              <span className={cn('truncate', g.isPath ? 'font-mono font-normal text-fg' : 'uppercase tracking-wide')} title={g.label}>
                {g.label}
              </span>
              <Badge aria-label={`${g.notes.length} ${g.notes.length === 1 ? 'note' : 'notes'}`}>{g.notes.length}</Badge>
            </h3>
            <ul>
              {g.notes.map((n) => (
                <NoteRow key={n.id} note={n} />
              ))}
            </ul>
          </section>
        ))}
      </div>
    );
  };

  return (
    <Panel>
      {/* Panel actions sit in the group header (docs/design/ui-ux-revamp.md, "Panel groups"). */}
      <PanelHeaderActions label="Notes actions">
        <IconButton label="Copy all notes as Markdown" size="sm" onClick={() => void onExport()}>
          <CopyIcon />
        </IconButton>
      </PanelHeaderActions>
      <Toolbar aria-label="Filter notes">
        <div role="group" aria-label="Note state" className="flex items-center gap-[4px]">
          <FilterChip label="Open" count={counts.open} on={filter.open} onToggle={() => setFilter((f) => ({ ...f, open: !f.open }))} />
          <FilterChip
            label="Resolved"
            count={counts.resolved}
            on={filter.resolved}
            onToggle={() => setFilter((f) => ({ ...f, resolved: !f.resolved }))}
          />
        </div>
        <ToolbarSpacer />
        <SearchField className="w-[160px]">
          <input
            type="search"
            aria-label="Filter notes"
            placeholder="Filter notes"
            value={filter.text}
            onChange={(e) => setFilter((f) => ({ ...f, text: e.target.value }))}
            className={SEARCH_INPUT_CLASS}
          />
        </SearchField>
      </Toolbar>
      <PanelBody>{body()}</PanelBody>
      <div className="flex shrink-0 flex-col gap-[4px] border-t border-edge bg-panel px-[8px] py-[6px]">
        <label htmlFor="notes-project-note" className="text-[11px] text-dim">
          Note for the whole project
        </label>
        <div className="flex items-start gap-[8px]">
          <textarea
            id="notes-project-note"
            className="min-h-[28px] flex-1 resize-y rounded border border-control-edge bg-bg px-[8px] py-[4px] text-[13px] text-fg outline-none placeholder:text-dim focus-ring"
            rows={1}
            placeholder="e.g. Check the refund limits before merging"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <Button
            variant="primary"
            disabled={!draft.trim()}
            onClick={() => {
              void add(draft);
              setDraft('');
            }}
          >
            Add note
          </Button>
        </div>
        <p className="text-[11px] text-dim">Notes are stored with this project on this computer.</p>
      </div>
    </Panel>
  );
}
