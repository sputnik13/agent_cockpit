/**
 * Preferences (docs/design/ui-ux-revamp.md, "Preferences redesign"): a two-pane dialog with the categories on the
 * left and their settings on the right, a search over every setting's name, description and former names, and a
 * footer that says whether changes were saved and where the file is. Opened with primary+, or the gear; it opens
 * at Appearance unless an action asked for a category, and closing returns focus to what had it.
 *
 * Rows are data (settingsCatalog.ts); each page module renders its rows' controls. Values are global: nothing
 * here is per project or per host.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Button, cn, Dialog, IconButton, StateBlock } from '../ui';
import { AgentsIcon, AlertIcon, CheckIcon, CloseIcon, ErrorIcon, KeyboardIcon, PaletteIcon, PanelsIcon, SearchIcon, ServerIcon, TerminalIcon } from '../ui/icons';
import type { ReactNode } from 'react';
import { useConsentStore } from '../agent/consentStore';
import { useSettingsStore, type SaveState } from './settingsStore';
import { RowContext, type RowContextValue } from './SettingRow';
import {
  CATEGORIES,
  hitCounts,
  searchSettings,
  sectionsOf,
  SETTING_BY_ID,
  type SettingsCategory,
} from './settingsCatalog';
import type { RowComponents } from './pages/rows';
import { APPEARANCE_ROWS } from './pages/AppearancePage';
import { TERMINAL_ROWS } from './pages/TerminalPage';
import { AGENTS_ROWS } from './pages/AgentsPage';
import { PANELS_ROWS } from './pages/PanelsPage';
import { HOSTS_ROWS } from './pages/HostsPage';
import { KEYBOARD_ROWS } from './pages/KeyboardPage';
import { MAINTENANCE_ROWS, useReveal, useSettingsFilePath } from './pages/MaintenancePage';

/** The control of every catalog row, by id; a row without one renders nothing (a test checks there is none). */
export const SETTING_ROWS: RowComponents = {
  ...APPEARANCE_ROWS,
  ...TERMINAL_ROWS,
  ...AGENTS_ROWS,
  ...PANELS_ROWS,
  ...HOSTS_ROWS,
  ...KEYBOARD_ROWS,
  ...MAINTENANCE_ROWS,
};

const CATEGORY_ICON: Record<SettingsCategory, ReactNode> = {
  appearance: <PaletteIcon />,
  terminal: <TerminalIcon />,
  agents: <AgentsIcon />,
  panels: <PanelsIcon />,
  hosts: <ServerIcon />,
  keyboard: <KeyboardIcon />,
  maintenance: <AlertIcon />,
};

function Row({ id }: { id: string }): JSX.Element | null {
  const C = SETTING_ROWS[id];
  return C ? <C /> : null;
}

/**
 * A path of more than four parts shortened to its first part, `…` and its last two: `~/…/agent-cockpit/config.json`
 * under the home directory, `/…/agent-cockpit/config.json` outside it (the first part of an absolute path is empty).
 * The full path is the element's title.
 */
export function shortPath(path: string): string {
  const parts = path.split('/');
  return parts.length > 4 ? [parts[0], '…', ...parts.slice(-2)].join('/') : path;
}

export function SettingsDialog(): JSX.Element {
  const open = useSettingsStore((s) => s.open);
  const setOpen = useSettingsStore((s) => s.setOpen);
  const openCategory = useSettingsStore((s) => s.openCategory);
  const loadFonts = useSettingsStore((s) => s.loadFonts);
  const [category, setCategory] = useState<SettingsCategory>(openCategory);
  const [query, setQuery] = useState('');
  const [invalid, setInvalid] = useState<string[]>([]);
  const searchRef = useRef<HTMLInputElement>(null);

  // Each opening starts at the asked category with no search (dialog-local state: nothing of it survives).
  useEffect(() => {
    if (!open) return;
    setCategory(openCategory);
    setQuery('');
    setInvalid([]);
    // Enumerate system fonts and read the approvals the first time the dialog opens.
    void loadFonts();
    void useConsentStore.getState().load();
  }, [open, openCategory, loadFonts]);

  const reportInvalid = useCallback((id: string, bad: boolean) => {
    setInvalid((prev) => (bad ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((x) => x !== id)));
  }, []);
  const rowContext: RowContextValue = useMemo(() => ({ query, reportInvalid }), [query, reportInvalid]);

  const hits = useMemo(() => searchSettings(query), [query]);
  const counts = useMemo(() => hitCounts(hits), [hits]);
  const searching = query.trim().length > 0;

  const chooseCategory = (id: SettingsCategory): void => {
    setQuery('');
    setCategory(id);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      title="Preferences"
      size="wide"
      bodyClassName="flex min-h-0 overflow-hidden"
      onEscapeKeyDown={(e) => {
        const active = document.activeElement;
        // A number field being edited takes Escape to put its saved value back.
        if (active instanceof HTMLElement && active.closest('[data-editing]')) {
          e.preventDefault();
          return;
        }
        // In the search field, Escape first clears the search.
        if (active === searchRef.current && query) {
          e.preventDefault();
          setQuery('');
        }
      }}
      headerExtra={<SearchField inputRef={searchRef} query={query} onChange={setQuery} />}
      footer={<Footer invalidCount={invalid.length} />}
    >
      <CategoryList
        category={category}
        counts={searching ? counts : null}
        onChoose={chooseCategory}
      />
      <RowContext.Provider value={rowContext}>
        <div
          data-settings-body
          className="min-h-0 min-w-0 flex-1 overflow-y-auto px-[24px] pb-[16px] pt-[12px]"
          {...(searching
            ? { role: 'region', 'aria-label': 'Search results' }
            : { role: 'tabpanel', id: `settings-panel`, 'aria-labelledby': `settings-tab-${category}` })}
        >
          {searching ? (
            <SearchResults query={query} ids={hits.map((h) => h.def.id)} onClear={() => {
              setQuery('');
              searchRef.current?.focus();
            }} />
          ) : (
            <CategoryPage category={category} />
          )}
        </div>
      </RowContext.Provider>
    </Dialog>
  );
}

function SearchField({
  inputRef,
  query,
  onChange,
}: {
  inputRef: React.RefObject<HTMLInputElement>;
  query: string;
  onChange: (q: string) => void;
}): JSX.Element {
  return (
    <div className="relative ml-[16px] w-[min(280px,40%)]">
      <span className="pointer-events-none absolute left-[8px] top-1/2 -translate-y-1/2 text-dim">
        <SearchIcon size={12} />
      </span>
      <input
        ref={inputRef}
        type="search"
        aria-label="Search settings"
        placeholder="Search settings"
        value={query}
        onChange={(e) => onChange(e.target.value)}
        className="h-[28px] w-full rounded border border-control-edge bg-panel pl-[28px] pr-[28px] text-[12px] text-fg outline-none hover:border-accent focus-ring [&::-webkit-search-cancel-button]:hidden"
      />
      {query ? (
        <IconButton
          label="Clear search"
          size="sm"
          className="absolute right-[2px] top-1/2 -translate-y-1/2"
          onClick={() => {
            onChange('');
            inputRef.current?.focus();
          }}
        >
          <CloseIcon size={12} />
        </IconButton>
      ) : null}
    </div>
  );
}

/** The categories: one Tab stop, arrows move between them (and show each). */
function CategoryList({
  category,
  counts,
  onChoose,
}: {
  category: SettingsCategory;
  counts: Partial<Record<SettingsCategory, number>> | null;
  onChoose: (id: SettingsCategory) => void;
}): JSX.Element {
  const refs = useRef<Partial<Record<SettingsCategory, HTMLButtonElement | null>>>({});
  const move = (e: ReactKeyboardEvent, index: number): void => {
    const last = CATEGORIES.length - 1;
    const to =
      e.key === 'ArrowDown' ? (index === last ? 0 : index + 1)
      : e.key === 'ArrowUp' ? (index === 0 ? last : index - 1)
      : e.key === 'Home' ? 0
      : e.key === 'End' ? last
      : null;
    if (to === null) return;
    e.preventDefault();
    const id = CATEGORIES[to]!.id;
    onChoose(id);
    refs.current[id]?.focus();
  };
  return (
    <div className="flex w-[200px] shrink-0 flex-col border-r border-edge bg-panel-2/40 p-[8px]">
      <div role="tablist" aria-orientation="vertical" aria-label="Categories" className="flex flex-col gap-[2px]">
        {CATEGORIES.map((c, i) => {
          const selected = counts === null && c.id === category;
          const count = counts?.[c.id] ?? 0;
          return (
            <button
              key={c.id}
              ref={(el) => {
                refs.current[c.id] = el;
              }}
              type="button"
              role="tab"
              id={`settings-tab-${c.id}`}
              aria-selected={selected}
              aria-controls={selected ? 'settings-panel' : undefined}
              tabIndex={c.id === category ? 0 : -1}
              onClick={() => onChoose(c.id)}
              onKeyDown={(e) => move(e, i)}
              className={cn(
                'flex h-[28px] items-center gap-[8px] rounded border-l-2 px-[8px] text-left text-[13px] outline-none focus-ring-inset',
                selected
                  ? 'border-accent bg-elev font-semibold text-fg-strong'
                  : 'border-transparent text-fg hover:bg-elev/60',
              )}
            >
              <span className={selected ? 'text-accent' : 'text-dim'}>{CATEGORY_ICON[c.id]}</span>
              <span className="min-w-0 flex-1 truncate">{c.label}</span>
              {counts && count > 0 ? (
                <>
                  <span
                    aria-hidden
                    className="rounded-full border border-edge-strong px-[6px] text-[10px] leading-[16px] text-fg"
                  >
                    {count}
                  </span>
                  <span className="sr-only">{`, ${String(count)} ${count === 1 ? 'result' : 'results'}`}</span>
                </>
              ) : null}
            </button>
          );
        })}
      </div>
      <p className="mt-auto px-[8px] pt-[16px] text-[11px] text-dim">
        Settings apply to every project and host.
      </p>
    </div>
  );
}

function SectionHeading({ section, danger }: { section: string; danger: boolean }): JSX.Element {
  return (
    <h3
      className={cn(
        'mb-[4px] mt-[16px] flex items-center gap-[8px] text-[11px] font-semibold uppercase tracking-wide first:mt-[4px]',
        danger ? 'text-removed' : 'text-dim',
      )}
    >
      {danger ? <AlertIcon size={12} /> : null}
      {section}
    </h3>
  );
}

function CategoryPage({ category }: { category: SettingsCategory }): JSX.Element {
  return (
    <>
      {sectionsOf(category).map(({ section, rows }) => {
        const danger = section === 'Danger zone';
        return (
          <section key={section} aria-label={section} data-section={section}>
            <SectionHeading section={section} danger={danger} />
            <div className={cn(danger && 'rounded border border-removed/55 px-[12px]')}>
              {rows.map((r) => (
                <Row key={r.id} id={r.id} />
              ))}
            </div>
          </section>
        );
      })}
    </>
  );
}

function SearchResults({ query, ids, onClear }: { query: string; ids: string[]; onClear: () => void }): JSX.Element {
  if (ids.length === 0) {
    return (
      <StateBlock
        kind="no-match"
        title={`No setting matches “${query.trim()}”`}
        detail="Try fewer letters, or browse the categories."
        actions={[{ label: 'Clear search', onAction: onClear }]}
      />
    );
  }
  return (
    <>
      <h3 className="mb-[4px] mt-[4px] text-[11px] font-semibold uppercase tracking-wide text-dim" role="status">
        {ids.length === 1 ? '1 result' : `${String(ids.length)} results`} for “{query.trim()}”
      </h3>
      {ids.map((id) => (
        <Row key={id} id={id} />
      ))}
    </>
  );
}

/** What the footer says about saving. */
export function saveStatusText(save: SaveState, invalidCount: number, nextConnect: number): string {
  if (save.kind === 'failed') return `Could not save: ${save.reason}`;
  if (invalidCount > 0) return invalidCount === 1 ? '1 value not saved' : `${String(invalidCount)} values not saved`;
  if (save.kind === 'saving') return 'Saving…';
  if (nextConnect > 0) {
    return `Saved · ${nextConnect === 1 ? '1 change applies' : `${String(nextConnect)} changes apply`} on the next connect`;
  }
  return 'All changes saved';
}

function Footer({ invalidCount }: { invalidCount: number }): JSX.Element {
  const save = useSettingsStore((s) => s.save);
  const savedPaths = useSettingsStore((s) => s.savedPaths);
  const path = useSettingsFilePath();
  const { reveal, error } = useReveal();
  const nextConnect = savedPaths.filter((p) => SETTING_BY_ID.get(p)?.tags?.includes('next-connect')).length;
  const text = saveStatusText(save, invalidCount, nextConnect);
  const bad = save.kind === 'failed' || invalidCount > 0;
  return (
    <div className="flex min-w-0 flex-1 items-center gap-[12px] text-[12px]">
      <div
        data-save-status={save.kind === 'failed' ? 'failed' : invalidCount > 0 ? 'invalid' : save.kind}
        className={cn('flex min-w-0 flex-1 items-center gap-[8px]', bad ? 'text-removed' : 'text-dim')}
        {...(save.kind === 'failed' ? { role: 'alert' } : { role: 'status' })}
      >
        {bad ? <ErrorIcon size={12} /> : <CheckIcon size={12} />}
        <span className="min-w-0 truncate" title={text}>
          {text}
        </span>
        {save.kind === 'failed' ? (
          <Button size="sm" onClick={save.retry}>
            Retry
          </Button>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-[8px]">
        {error ? <span role="alert" className="text-removed">{error}</span> : null}
        {path ? (
          <span className="font-mono text-[11px] text-dim" title={path}>
            {shortPath(path)}
          </span>
        ) : null}
        <Button size="sm" variant="ghost" onClick={reveal} aria-label="Reveal the preferences file">
          Reveal
        </Button>
      </div>
    </div>
  );
}
