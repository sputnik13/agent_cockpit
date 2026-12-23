import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { LOG_LEVELS, LOG_SOURCES, type LogLevel, type LogsFilter, type LogSource } from '@shared/logs';
import { Button, cn, DropdownMenu, IconButton, showToast, StateBlock, type MenuEntry, type StateAction } from '../ui';
import {
  AlertIcon,
  ArrowDownIcon,
  ChevronDownIcon,
  CloseIcon,
  CopyIcon,
  DownloadIcon,
  ErrorIcon,
  InfoIcon,
  MinusIcon,
  MoreIcon,
  SearchIcon,
  SpinGlyph,
  WrapIcon,
} from '../ui/icons';
import { MAX_CAP, useLogsStore, type ViewEntry } from '../providerClient/logsStore';
import { useHostsStore } from '../hosts/hostsStore';
import { HostChip, hostStateWord } from '../hosts/HostChip';
import type { HostInfo } from '@shared/hosts';
import {
  collapse,
  entryHostKey,
  hostKeyName,
  hostLookup,
  hostProblemCounts,
  problemWords,
  type HostLookup,
  defaultFilter,
  describeFilter,
  entryJson,
  entryText,
  exportFileName,
  filterFrom,
  formatDateTime,
  formatTime,
  LEVEL_WORD,
  levelCounts,
  matches,
  replaceHome,
  summarizeFilter,
  TIME_RANGES,
  timeFloor,
  type LogRow,
  type TimeRange,
  type ViewFilter,
} from './logModel';

/** Rows drawn at once; older matching rows are one click away ("Show more rows"). */
export const RENDER_PAGE = 1000;
/** Under this width rows take two lines (docs/design/ui-ux-revamp.md, Responsive Behavior). */
const NARROW_PX = 640;

const LEVEL_TONE: Record<LogLevel, string> = {
  error: 'text-removed',
  warn: 'text-warn',
  info: 'text-info',
  debug: 'text-dim',
};

function LevelIcon({ level, size = 12 }: { level: LogLevel; size?: number }): JSX.Element {
  if (level === 'error') return <ErrorIcon size={size} />;
  if (level === 'warn') return <AlertIcon size={size} />;
  if (level === 'info') return <InfoIcon size={size} />;
  return <MinusIcon size={size} />;
}

/** Level as icon and word: never colour alone. */
function LevelMark({ level }: { level: LogLevel }): JSX.Element {
  return (
    <span className={cn('inline-flex items-center gap-[4px] text-[11px] font-semibold tracking-wide', LEVEL_TONE[level])}>
      <LevelIcon level={level} />
      {level.toUpperCase()}
    </span>
  );
}

const CHIP =
  'inline-flex h-[24px] shrink-0 items-center gap-[4px] rounded-full border px-[8px] text-[12px] outline-none focus-ring transition-colors';

function LevelChip({
  level,
  count,
  on,
  onToggle,
}: {
  level: LogLevel;
  count: number;
  on: boolean;
  onToggle: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onToggle}
      className={cn(CHIP, on ? 'border-control-edge bg-elev text-fg-strong' : 'border-edge text-dim hover:text-fg')}
    >
      <span className={on ? LEVEL_TONE[level] : undefined}>
        <LevelIcon level={level} />
      </span>
      {LEVEL_WORD[level]}
      <span className="tabular-nums">{count.toLocaleString('en-US')}</span>
    </button>
  );
}

/** A filter chip: a rounded menu trigger that names what it filters and, when narrowed, to what. */
function FilterChip({ name, value, items }: { name: string; value: string | null; items: MenuEntry[] }): JSX.Element {
  return (
    <DropdownMenu
      label={name}
      returnFocus
      items={items}
      trigger={
        <button
          type="button"
          aria-label={value ? `${name}: ${value}` : name}
          className={cn(CHIP, value ? 'border-control-edge bg-elev text-fg-strong' : 'border-edge text-dim hover:text-fg')}
        >
          {value ?? name}
          <ChevronDownIcon size={12} />
        </button>
      }
    />
  );
}

/** A host known only by the name an entry carried (no host record matched): the name in a plain outline. */
function namedHostChip(host: string): JSX.Element {
  return (
    <span className="inline-block max-w-full truncate rounded-sm border border-edge-strong px-[4px] text-[11px] leading-[16px] text-fg">
      {host}
    </span>
  );
}

/** The host of an entry: the host's chip (short code, hue, state) when its record is known, else its name. */
function entryHost(e: ViewEntry, lookup: HostLookup): ReactNode {
  const key = entryHostKey(e, lookup);
  if (!key) return null;
  const host = lookup.byId.get(key);
  if (host) return <HostChip host={host} tooltip={false} />;
  return namedHostChip(e.scope?.hostName ?? e.scope?.host ?? hostKeyName(key, lookup));
}

/**
 * The host strip (package 15): every host the app lists, with its state in words and its errors and warnings among
 * the entries held; a press filters to that host (pressed again, it shows every host).
 */
function HostStrip({
  hosts,
  problems,
  selected,
  onPick,
}: {
  hosts: readonly HostInfo[];
  problems: ReadonlyMap<string, { errors: number; warnings: number }>;
  selected: string | null;
  onPick: (hostId: string | null) => void;
}): JSX.Element {
  return (
    <div
      role="group"
      aria-label="Hosts"
      data-host-strip
      className="flex shrink-0 flex-wrap items-center gap-[6px] border-b border-edge bg-panel px-[8px] py-[4px]"
    >
      <span className="text-[11px] font-semibold uppercase tracking-wide text-dim">Hosts</span>
      {hosts.map((h) => {
        const on = selected === h.hostId;
        const c = problems.get(h.hostId);
        const words = problemWords(c);
        const down = h.state === 'disconnected' || h.state === 'failed';
        return (
          <button
            key={h.hostId}
            type="button"
            aria-pressed={on}
            data-host-id={h.hostId}
            onClick={() => onPick(on ? null : h.hostId)}
            className={cn(CHIP, on ? 'border-control-edge bg-elev text-fg-strong' : 'border-edge text-fg hover:bg-panel-2')}
          >
            <HostChip host={h} tooltip={false} />
            <span className="max-w-[160px] truncate">{h.name}</span>
            <span className={cn(down ? 'text-removed' : 'text-dim')}>
              {hostStateWord(h.state)}
              {words ? <span className={c && c.errors > 0 ? 'text-removed' : 'text-warn'}> · {words}</span> : null}
            </span>
          </button>
        );
      })}
      <span aria-hidden className="ml-auto text-[11px] text-dim">
        Click a host to filter
      </span>
    </div>
  );
}

const isEditable = (t: EventTarget | null): boolean =>
  t instanceof HTMLElement && (t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT');

const rowDomId = (key: number): string => `log-row-${key}`;

type PauseReason = 'scroll' | 'select' | 'toggle';

const n = (v: number): string => v.toLocaleString('en-US');

/**
 * The Logs view (docs/design/ui-ux-revamp.md, "Logs redesign"): columns, level
 * chips with counts, search, Source/Time (and Project/Host, when entries carry
 * them) filters, the host strip, Follow with a pill for new entries, Wrap, Copy
 * and Export (home directory as `~` by default), Reveal log file, Clear view with
 * Undo, a details pane with Go to window and Open Hosts, and keys (`/`, arrows,
 * Enter, Escape). Its state is local to the view.
 *
 * `home` says where the view lives: its own window (keys are listened for on the
 * whole document, see `onViewKey`), or a dock panel in the main window, where they
 * are listened for on the view only, so the rest of the window keeps its keys.
 */
export function LogViewerBody({ home: viewHome = 'window' }: { home?: 'window' | 'panel' } = {}): JSX.Element {
  const entries = useLogsStore((s) => s.entries);
  const hiddenThrough = useLogsStore((s) => s.hiddenThrough);
  const earlier = useLogsStore((s) => s.earlier);
  const loadEarlier = useLogsStore((s) => s.loadEarlier);
  const hostList = useHostsStore((s) => s.hosts);
  const lookup = useMemo(() => hostLookup(hostList), [hostList]);

  const [filter, setFilterState] = useState<ViewFilter>(defaultFilter);
  /** The "Show in Logs" filter the view opened with, while the user has not changed it. */
  const [external, setExternal] = useState<LogsFilter | null>(null);
  const [follow, setFollow] = useState(true);
  const [pause, setPause] = useState<{ reason: PauseReason; atSeq: number } | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [hideHome, setHideHome] = useState(true);
  const [home, setHome] = useState<string | null>(null);
  /** Project labels by id: an entry that carries only an id (a connection change) still shows a name. */
  const [labels, setLabels] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [renderLimit, setRenderLimit] = useState(RENDER_PAGE);
  const [now, setNow] = useState(() => new Date());
  const [narrow, setNarrow] = useState(false);
  /** Set by "Search the whole log file", for the no-match line. */
  const [searchedFile, setSearchedFile] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  /**
   * Bumped to put keyboard focus back in the view after a render: the list when it is shown,
   * else the view itself (an empty or no-match state has no list). Starts at 0, so the view
   * takes focus when it opens and its keys work at once.
   */
  const [focusTick, setFocusTick] = useState(0);
  const focusView = useCallback(() => setFocusTick((t) => t + 1), []);
  useEffect(() => {
    (listRef.current ?? rootRef.current)?.focus({ preventScroll: true });
  }, [focusTick]);

  const setFilter = useCallback((patch: Partial<ViewFilter>) => {
    setFilterState((f) => ({ ...f, ...patch }));
    setExternal(null);
    setSearchedFile(false);
  }, []);

  const resume = useCallback(() => {
    setFollow(true);
    setPause(null);
    setSelected(null);
    setDetailsOpen(false);
  }, []);

  const applyExternal = useCallback((f: LogsFilter) => {
    setFilterState(filterFrom(f));
    setExternal(f);
    setSearchedFile(false);
    setFollow(true);
    setPause(null);
    setSelected(null);
    setDetailsOpen(false);
  }, []);

  // "Show in Logs": the filter the window was opened with, and any asked for while it is open. Only the Logs window
  // takes them: a docked view must never take the filter meant for a Logs window that is starting.
  useEffect(() => {
    if (viewHome !== 'window') return;
    let live = true;
    void window.api?.logs
      ?.takeFilter?.()
      .then((f) => {
        if (live && f) applyExternal(f);
      })
      .catch(() => undefined);
    const off = window.api?.events?.onLogsFilter?.((f) => {
      applyExternal(f);
      // The same filter is pending for a window that starts; this one has it.
      void window.api.logs.takeFilter?.().catch(() => undefined);
    });
    return () => {
      live = false;
      off?.();
    };
  }, [applyExternal, viewHome]);

  useEffect(() => {
    void window.api
      ?.homeDir?.()
      .then((h) => setHome(h))
      .catch(() => undefined);
    void window.api?.projects
      ?.list?.()
      .then((list) => setLabels(new Map(list.map((p) => [p.id, p.label]))))
      .catch(() => undefined);
  }, []);

  // A time filter is relative to now.
  useEffect(() => {
    if (filter.time === 'all') return;
    setNow(new Date());
    const id = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(id);
  }, [filter.time]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setNarrow(el.clientWidth > 0 && el.clientWidth < NARROW_PX));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const visible = useMemo(
    () => (hiddenThrough == null ? entries : entries.filter((e) => e.seq > hiddenThrough)),
    [entries, hiddenThrough],
  );
  const floor = timeFloor(filter.time, now);
  const shown = useMemo(() => visible.filter((e) => matches(e, filter, floor, false, lookup)), [visible, filter, floor, lookup]);
  const counts = useMemo(() => levelCounts(visible, filter, floor, lookup), [visible, filter, floor, lookup]);
  const rows = useMemo(() => collapse(shown), [shown]);
  const drawn = rows.length > renderLimit ? rows.slice(rows.length - renderLimit) : rows;

  const projects = useMemo(() => {
    const m = new Map<string, string>();
    for (const e of visible) {
      const id = e.scope?.project;
      if (id) m.set(id, labels.get(id) ?? e.scope?.projectName ?? m.get(id) ?? id);
    }
    const asked = external?.project;
    if (asked) m.set(asked.id, labels.get(asked.id) ?? asked.name ?? m.get(asked.id) ?? asked.id);
    return m;
  }, [visible, external, labels]);
  const projectName = useCallback((id: string) => projects.get(id) ?? id, [projects]);
  /** Host keys the held entries are about (column, filter); names by key, the record's when known. */
  const { hosts, hasHost } = useMemo(() => {
    const m = new Map<string, string>();
    for (const e of visible) {
      const key = entryHostKey(e, lookup);
      if (key && !m.has(key)) m.set(key, hostKeyName(key, lookup, e.scope?.hostName ?? e.scope?.host));
    }
    // The Host column shows only when some entry is about a host.
    const fromEntries = m.size > 0;
    const asked = external?.host;
    if (asked && !m.has(asked.id)) m.set(asked.id, hostKeyName(asked.id, lookup, asked.name));
    return { hosts: m, hasHost: fromEntries };
  }, [visible, lookup, external]);
  const hostName = useCallback((key: string) => hosts.get(key) ?? hostKeyName(key, lookup), [hosts, lookup]);
  const problems = useMemo(() => hostProblemCounts(visible, lookup), [visible, lookup]);

  const selectedRow = selected == null ? null : (rows.find((r) => r.key === selected) ?? null);
  const newCount = !follow && pause ? shown.filter((e) => e.seq > pause.atSeq).length : 0;
  const homeForCopy = hideHome ? home : null;
  const room = MAX_CAP - entries.length;
  const canLoadEarlier = !earlier.reachedStart && room > 0;

  const pauseFollow = useCallback(
    (reason: PauseReason) => {
      if (!follow) return;
      setFollow(false);
      setPause({ reason, atSeq: entries.at(-1)?.seq ?? 0 });
    },
    [follow, entries],
  );

  // Following: the list stays at its end as entries arrive.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (follow && el) el.scrollTop = el.scrollHeight;
  }, [drawn, follow]);

  const onScroll = (): void => {
    const el = listRef.current;
    if (!el) return;
    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (!atEnd && follow) pauseFollow('scroll');
    else if (atEnd && !follow && pause?.reason === 'scroll' && selected == null) resume();
  };

  const select = (key: number, open: boolean): void => {
    setSelected(key);
    if (open) setDetailsOpen(true);
    pauseFollow('select');
    document.getElementById(rowDomId(key))?.scrollIntoView?.({ block: 'nearest' });
  };

  const copy = async (text: string, what: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      showToast({ tone: 'success', message: `Copied ${what}` });
    } catch (err) {
      showToast({ tone: 'error', message: 'Could not copy', detail: err instanceof Error ? err.message : String(err) });
    }
  };

  const rowText = (row: LogRow): string =>
    entryText(row.last, homeForCopy) + (row.count > 1 ? `  (${row.count} times since ${formatTime(row.first.ts)})` : '');

  const copyRow = (row: LogRow): void => void copy(rowText(row), 'the entry');
  const copyShown = (): void => void copy(shown.map((e) => entryText(e, homeForCopy)).join('\n'), `${n(shown.length)} entries`);
  const copyJson = (): void =>
    void copy(shown.map((e) => entryJson(e, homeForCopy)).join('\n'), `${n(shown.length)} entries as JSON lines`);

  const exportShown = async (): Promise<void> => {
    const text = shown.map((e) => entryText(e, homeForCopy)).join('\n') + '\n';
    try {
      const path = await window.api.logs.export(text, exportFileName(new Date()));
      if (path) {
        showToast({ tone: 'success', message: `Exported ${n(shown.length)} entries`, detail: replaceHome(path, homeForCopy) });
      }
    } catch (err) {
      showToast({ tone: 'error', message: 'Could not export the entries', detail: err instanceof Error ? err.message : String(err) });
    }
  };

  const reveal = (): void => {
    void Promise.resolve()
      .then(() => window.api.logs.reveal())
      .catch((err: unknown) =>
        showToast({ tone: 'error', message: 'Could not show the log file', detail: err instanceof Error ? err.message : String(err) }),
      );
  };

  /** "Go to window": the main window activates the project and selects the tab; this view stays as it is. */
  const goTo = (e: ViewEntry): void => {
    const projectId = e.scope?.project;
    if (!projectId) return;
    const target = {
      target: 'window' as const,
      projectId,
      ...(e.scope?.window ? { window: e.scope.window, ...(e.scope.windowKind ? { windowKind: e.scope.windowKind } : {}) } : {}),
    };
    void Promise.resolve()
      .then(() => window.api.logs.goTo(target))
      .then((ok) => {
        if (!ok) showToast({ tone: 'error', message: 'The main window is not open' });
      })
      .catch((err: unknown) =>
        showToast({ tone: 'error', message: 'Could not go to the window', detail: err instanceof Error ? err.message : String(err) }),
      );
  };
  const openHosts = (): void => {
    void Promise.resolve()
      .then(() => window.api.logs.goTo({ target: 'hosts' }))
      .catch((err: unknown) =>
        showToast({ tone: 'error', message: 'Could not open Hosts', detail: err instanceof Error ? err.message : String(err) }),
      );
  };

  const clearView = (): void => {
    const undo = useLogsStore.getState().clearView();
    setSelected(null);
    setDetailsOpen(false);
    focusView();
    showToast({
      tone: 'success',
      message: 'Cleared the view',
      detail: 'Nothing was deleted; new entries still appear.',
      actions: [{ label: 'Undo', onAction: undo }],
    });
  };

  const showEverything = (): void => {
    setFilter(defaultFilter());
    setRenderLimit(RENDER_PAGE);
    focusView();
  };

  const searchWholeFile = (): void => {
    setSearchedFile(true);
    void loadEarlier(room);
  };

  const toggleLevel = (level: LogLevel): void => {
    const next = new Set(filter.levels);
    if (next.has(level)) next.delete(level);
    else next.add(level);
    setFilter({ levels: next });
  };

  const toggleSource = (source: LogSource): void => {
    const next = new Set(filter.sources ?? []);
    if (filter.sources !== null && next.has(source)) next.delete(source);
    else next.add(source);
    setFilter({ sources: next.size === 0 ? null : next });
  };

  const sourceItems: MenuEntry[] = [
    { label: 'All sources', checked: filter.sources === null, keepOpen: true, onSelect: () => setFilter({ sources: null }) },
    { type: 'separator' },
    ...LOG_SOURCES.map((s) => ({
      label: s,
      checked: filter.sources?.has(s) ?? false,
      keepOpen: true,
      onSelect: () => toggleSource(s),
    })),
  ];
  const timeItems: MenuEntry[] = TIME_RANGES.map((t) => ({
    label: t.label,
    checked: filter.time === t.value,
    onSelect: () => setFilter({ time: t.value as TimeRange }),
  }));
  const projectItems: MenuEntry[] = [
    { label: 'All projects', checked: filter.project === null, onSelect: () => setFilter({ project: null }) },
    { type: 'separator' },
    ...[...projects].map(([id, name]) => ({ label: name, checked: filter.project === id, onSelect: () => setFilter({ project: id }) })),
  ];
  const hostItems: MenuEntry[] = [
    { label: 'All hosts', checked: filter.host === null, onSelect: () => setFilter({ host: null }) },
    { type: 'separator' },
    ...[...hosts].map(([key, name]) => ({ label: name, checked: filter.host === key, onSelect: () => setFilter({ host: key }) })),
  ];
  const sourceValue =
    filter.sources === null ? null : filter.sources.size === 1 ? [...filter.sources][0]! : `${filter.sources.size} sources`;
  const timeValue = filter.time === 'all' ? null : TIME_RANGES.find((t) => t.value === filter.time)!.short;

  const copyItems: MenuEntry[] = [
    {
      label: 'Copy selected entry',
      shortcut: '⌘C',
      disabled: !selectedRow,
      title: 'Select an entry first',
      onSelect: () => {
        if (selectedRow) copyRow(selectedRow);
      },
    },
    { label: `Copy shown entries (${n(shown.length)})`, disabled: shown.length === 0, onSelect: copyShown },
    { label: 'Copy as JSON lines', disabled: shown.length === 0, onSelect: copyJson },
    { type: 'separator' },
    {
      label: 'Hide my home directory in copies',
      description: 'Copy and Export write it as ~',
      checked: hideHome,
      keepOpen: true,
      onSelect: () => setHideHome((v) => !v),
    },
  ];
  const moreItems: MenuEntry[] = [
    { label: 'Reveal log file', onSelect: reveal },
    { type: 'separator' },
    {
      label: 'Clear view',
      description: 'Hides what is shown; Undo brings it back',
      disabled: visible.length === 0,
      onSelect: clearView,
    },
  ];

  const moveSelection = (delta: 1 | -1): void => {
    if (drawn.length === 0) return;
    const idx = selected == null ? -1 : drawn.findIndex((r) => r.key === selected);
    const next = idx === -1 ? drawn.length - 1 : Math.max(0, Math.min(drawn.length - 1, idx + delta));
    select(drawn[next]!.key, false);
  };

  /**
   * The view's keys, listened for on the document of the Logs window (one seam):
   * they act when focus is in the view, or on the page body, which is where focus
   * falls when a control that removes itself is used (Show cleared entries, a
   * toast's Undo, the new-entries pill, Load earlier, Retry). Keys in a portalled
   * menu, a toast or a dialog are theirs, and typing in a field is never taken.
   */
  const onViewKey = (e: KeyboardEvent): void => {
    if (e.defaultPrevented) return;
    const root = rootRef.current;
    if (!root) return;
    const t = e.target;
    // In its own window the page body counts as the view (focus falls there after a control removes itself); docked
    // in the main window, only the view's own elements do.
    const onBody = viewHome === 'window' && (t === null || t === document.body || t === document.documentElement);
    if (!onBody && !(t instanceof Node && root.contains(t))) return;
    const atView = onBody || t === listRef.current || t === root;
    // A combination (Shift+Arrow, Cmd+/, Alt+Enter, Cmd+Shift+C, ...) is never taken or
    // prevented here, so it keeps its own meaning. `/` may need Shift on some layouts
    // (e.key is already the character), so only Ctrl, Cmd and Alt rule it out.
    const chord = e.ctrlKey || e.metaKey || e.altKey;
    const plain = !chord && !e.shiftKey;
    const copyChord = e.metaKey !== e.ctrlKey && !e.altKey && !e.shiftKey;
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && plain && !isEditable(e.target)) {
      e.preventDefault();
      moveSelection(e.key === 'ArrowDown' ? 1 : -1);
      if (e.target !== listRef.current) listRef.current?.focus();
      return;
    }
    if (e.key === 'Enter' && plain && selectedRow && atView) {
      e.preventDefault();
      setDetailsOpen(true);
      return;
    }
    if (e.key === '/' && !chord && !isEditable(e.target)) {
      e.preventDefault();
      searchRef.current?.focus();
      return;
    }
    if (e.key === 'Escape' && !isEditable(e.target)) {
      if (detailsOpen && selectedRow) {
        e.preventDefault();
        setDetailsOpen(false);
        focusView();
      } else if (selected != null) {
        e.preventDefault();
        setSelected(null);
        setDetailsOpen(false);
      } else if (!follow) {
        e.preventDefault();
        resume();
      }
      return;
    }
    if (copyChord && e.key.toLowerCase() === 'c' && selectedRow && !isEditable(e.target)) {
      if (window.getSelection?.()?.toString()) return; // copying selected text
      e.preventDefault();
      copyRow(selectedRow);
    }
  };

  const viewKeys = useRef(onViewKey);
  useLayoutEffect(() => {
    viewKeys.current = onViewKey;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => viewKeys.current(e);
    // Docked, the keys are the view's only: listened for on its root, so the main window's own keys stay theirs.
    const target: Document | HTMLElement | null = viewHome === 'panel' ? rootRef.current : document;
    target?.addEventListener('keydown', onKey as EventListener);
    return () => target?.removeEventListener('keydown', onKey as EventListener);
  }, [viewHome]);

  const onSearchKey = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    if (filter.search) setFilter({ search: '' });
    else focusView();
  };

  const columns = hasHost
    ? 'minmax(88px,max-content) 64px 64px 84px minmax(0,1fr) auto'
    : 'minmax(88px,max-content) 64px 84px minmax(0,1fr) auto';

  const projectTag = (row: LogRow): ReactNode => {
    const id = row.last.scope?.project;
    if (!id) return null;
    return (
      <span className="max-w-[160px] truncate rounded-sm border border-edge px-[4px] text-[11px] leading-[16px] text-dim">
        {projectName(id)}
      </span>
    );
  };
  const countTag = (row: LogRow): ReactNode =>
    row.count > 1 ? (
      <span
        className="rounded-sm border border-edge px-[4px] text-[11px] leading-[16px] text-dim"
        title={`${row.count} identical entries in a row`}
      >
        ×{row.count}
      </span>
    ) : null;

  const renderRow = (row: LogRow): JSX.Element => {
    const e = row.last;
    const isSel = row.key === selected;
    const tone = e.level === 'error' ? 'bg-removed/10' : e.level === 'warn' ? 'bg-warn/5' : undefined;
    const selClass = isSel ? 'bg-elev text-fg-strong shadow-[inset_2px_0_0_var(--color-accent)]' : cn(tone, 'hover:bg-panel-2');
    const message = (
      <span
        className={cn('min-w-0', wrap ? 'whitespace-pre-wrap break-words' : 'truncate whitespace-pre')}
        title={wrap ? undefined : e.message}
      >
        {e.message}
      </span>
    );
    const props = {
      id: rowDomId(row.key),
      role: 'option' as const,
      'aria-selected': isSel,
      'data-level': e.level,
      onClick: () => select(row.key, true),
    };
    if (narrow) {
      return (
        <div key={row.key} {...props} className={cn('flex cursor-default flex-col px-[8px] py-[3px]', selClass)}>
          <span className="flex min-w-0 items-baseline gap-[8px]">
            <LevelMark level={e.level} />
            <span className="flex min-w-0 flex-1">{message}</span>
            {entryHost(e, lookup)}
            {countTag(row)}
          </span>
          <span className="flex min-w-0 gap-[8px] text-dim">
            <span className="tabular-nums">{formatTime(e.ts)}</span>·<span>{e.source}</span>
            {projectTag(row)}
          </span>
        </div>
      );
    }
    return (
      <div
        key={row.key}
        {...props}
        className={cn('grid cursor-default items-baseline gap-x-[12px] px-[8px] py-[2px]', selClass)}
        style={{ gridTemplateColumns: columns }}
      >
        <span className="tabular-nums text-dim">{formatTime(e.ts)}</span>
        <LevelMark level={e.level} />
        {hasHost ? <span className="flex min-w-0">{entryHost(e, lookup)}</span> : null}
        <span className="truncate text-dim">{e.source}</span>
        {message}
        <span className="flex items-baseline gap-[4px]">
          {projectTag(row)}
          {countTag(row)}
        </span>
      </div>
    );
  };

  const earlierLine = earlier.loading ? (
    <div role="status" className="flex items-center gap-[8px] px-[8px] py-[4px] text-[12px] text-dim">
      <SpinGlyph /> Loading earlier entries…
    </div>
  ) : earlier.error ? (
    <div role="alert" className="flex items-center gap-[8px] px-[8px] py-[4px] text-[12px] text-removed">
      <ErrorIcon size={12} />
      <span className="min-w-0 flex-1 truncate">The log file could not be read: {earlier.error}</span>
      <Button size="sm" onClick={() => void loadEarlier()}>
        Retry
      </Button>
    </div>
  ) : null;

  let body: ReactNode;
  if (visible.length === 0) {
    if (earlier.loading) body = <StateBlock kind="loading" title="Loading earlier entries…" />;
    else if (earlier.error)
      body = (
        <StateBlock
          kind="error"
          title="The log file could not be read"
          detail={earlier.error}
          actions={[{ label: 'Retry', primary: true, onAction: () => void loadEarlier() }]}
        />
      );
    else if (hiddenThrough != null && entries.length > 0)
      body = (
        <StateBlock
          kind="empty"
          title="The view is cleared"
          detail="New entries appear here as the app logs them."
          actions={[{ label: 'Show cleared entries', onAction: () => useLogsStore.getState().showCleared() }]}
        />
      );
    else
      body = (
        <StateBlock
          kind="empty"
          title="No entries yet"
          detail="Entries appear here as the app logs them."
          actions={canLoadEarlier ? [{ label: 'Load earlier entries from the log file', onAction: () => void loadEarlier() }] : []}
        />
      );
  } else if (rows.length === 0) {
    if (earlier.loading) body = <StateBlock kind="loading" title="Searching the log file…" />;
    else {
      const actions: StateAction[] = [
        filter.search
          ? {
              label: 'Clear search',
              primary: true,
              onAction: () => {
                setFilter({ search: '' });
                focusView();
              },
            }
          : { label: 'Show everything', primary: true, onAction: showEverything },
      ];
      if (canLoadEarlier) actions.push({ label: 'Search the whole log file', onAction: searchWholeFile });
      const searched = searchedFile
        ? earlier.reachedStart
          ? ' Searched the whole log file.'
          : ` Searched the newest ${n(entries.length)} entries.`
        : '';
      body = (
        <>
          {earlier.error ? earlierLine : null}
          <StateBlock
            kind="no-match"
            title="No entries match"
            detail={summarizeFilter(filter, projectName, hostName) + searched}
            actions={actions}
          />
        </>
      );
    }
  } else {
    body = (
      <div className="relative flex min-h-0 flex-1 flex-col">
        {earlierLine}
        {rows.length > drawn.length ? (
          <div className="flex items-center gap-[8px] px-[8px] py-[4px] text-[12px] text-dim">
            Showing the newest {n(drawn.length)} of {n(rows.length)} rows.
            <Button size="sm" variant="ghost" onClick={() => setRenderLimit((v) => v + RENDER_PAGE)}>
              Show more rows
            </Button>
          </div>
        ) : null}
        <div
          ref={listRef}
          role="listbox"
          aria-label="Log entries"
          tabIndex={0}
          aria-activedescendant={selectedRow ? rowDomId(selectedRow.key) : undefined}
          onScroll={onScroll}
          className="min-h-0 flex-1 overflow-auto outline-none focus-ring-inset"
          style={{ fontFamily: 'var(--font-mono)', fontSize: 'calc(var(--mono-size) - 1px)' }}
        >
          {drawn.map(renderRow)}
        </div>
        {!follow && newCount > 0 ? (
          <button
            type="button"
            onClick={resume}
            className="absolute bottom-[12px] left-1/2 inline-flex h-[28px] -translate-x-1/2 items-center gap-[4px] rounded-full border border-edge-strong bg-panel-2 px-[12px] text-[12px] text-fg-strong outline-none focus-ring elevation-menu hover:bg-elev"
          >
            <ArrowDownIcon size={12} />
            {n(newCount)} new {newCount === 1 ? 'entry' : 'entries'} · Follow
          </button>
        ) : null}
      </div>
    );
  }

  const status =
    !follow && pause?.reason === 'select' && selectedRow
      ? 'Following is paused while an entry is selected.'
      : !follow
        ? 'Following is paused.'
        : null;

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className="flex h-full min-h-0 flex-col bg-bg text-[12px] text-fg outline-none"
    >
      <div className="flex shrink-0 flex-wrap items-center gap-[6px] border-b border-edge bg-panel px-[8px] py-[6px]">
        <label className="flex h-[24px] min-w-[160px] max-w-[260px] flex-1 items-center gap-[4px] rounded border border-control-edge bg-bg px-[6px] focus-within:outline focus-within:outline-2 focus-within:outline-[var(--color-focus)]">
          <SearchIcon size={12} className="text-dim" />
          <input
            ref={searchRef}
            type="search"
            aria-label="Search logs"
            placeholder="Search messages"
            value={filter.search}
            onChange={(e) => setFilter({ search: e.target.value })}
            onKeyDown={onSearchKey}
            className="min-w-0 flex-1 bg-transparent text-[12px] text-fg outline-none placeholder:text-dim"
          />
          <kbd aria-hidden className="rounded-sm border border-edge px-[4px] text-[10px] text-dim">
            /
          </kbd>
        </label>
        <div role="group" aria-label="Levels" className="flex items-center gap-[4px]">
          {LOG_LEVELS.map((l) => (
            <LevelChip key={l} level={l} count={counts[l]} on={filter.levels.has(l)} onToggle={() => toggleLevel(l)} />
          ))}
        </div>
        <div role="group" aria-label="Filters" className="flex items-center gap-[4px]">
          {hasHost || filter.host ? <FilterChip name="Host" value={filter.host ? hostName(filter.host) : null} items={hostItems} /> : null}
          {projects.size > 0 ? (
            <FilterChip name="Project" value={filter.project ? projectName(filter.project) : null} items={projectItems} />
          ) : null}
          <FilterChip name="Source" value={sourceValue} items={sourceItems} />
          <FilterChip name="Time" value={timeValue} items={timeItems} />
        </div>
        <div className="ml-auto flex items-center gap-[4px]">
          <button
            type="button"
            role="switch"
            aria-checked={follow}
            onClick={() => (follow ? pauseFollow('toggle') : resume())}
            className="inline-flex h-[24px] items-center gap-[6px] rounded px-[4px] text-[12px] text-fg outline-none focus-ring"
          >
            <span
              aria-hidden
              className={cn(
                'relative inline-block h-[14px] w-[24px] rounded-full border',
                follow ? 'border-accent bg-accent' : 'border-control-edge bg-panel-2',
              )}
            >
              <span
                className={cn('absolute top-[2px] h-[8px] w-[8px] rounded-full', follow ? 'left-[12px] bg-on-accent' : 'left-[2px] bg-dim')}
              />
            </span>
            Follow
          </button>
          <IconButton
            label="Wrap long lines"
            size="sm"
            aria-pressed={wrap}
            className={wrap ? 'bg-elev text-fg-strong' : undefined}
            onClick={() => setWrap((w) => !w)}
          >
            <WrapIcon />
          </IconButton>
          <DropdownMenu
            label="Copy"
            returnFocus
            items={copyItems}
            trigger={
              <Button size="sm">
                <CopyIcon size={12} />
                Copy
                <ChevronDownIcon size={12} />
              </Button>
            }
          />
          <Button size="sm" disabled={shown.length === 0} onClick={() => void exportShown()}>
            <DownloadIcon size={12} />
            Export…
          </Button>
          <DropdownMenu
            label="More"
            returnFocus
            items={moreItems}
            trigger={
              <IconButton label="More" size="sm">
                <MoreIcon />
              </IconButton>
            }
          />
        </div>
      </div>

      {external ? (
        <div className="flex shrink-0 items-center gap-[8px] border-b border-edge bg-panel-2 px-[8px] py-[4px] text-[12px]">
          <span className="min-w-0 flex-1 truncate text-fg">{describeFilter(external)}</span>
          <Button size="sm" variant="ghost" onClick={showEverything}>
            Show everything
          </Button>
        </div>
      ) : null}

      {!narrow && hostList.length > 0 ? (
        <HostStrip hosts={hostList} problems={problems} selected={filter.host} onPick={(host) => setFilter({ host })} />
      ) : null}

      {!narrow && rows.length > 0 ? (
        <div
          aria-hidden
          className="grid shrink-0 gap-x-[12px] border-b border-edge px-[8px] py-[3px] text-[11px] font-semibold uppercase tracking-wide text-dim"
          style={{ gridTemplateColumns: columns }}
        >
          <span>Time</span>
          <span>Level</span>
          {hasHost ? <span>Host</span> : null}
          <span>Source</span>
          <span>Message</span>
          <span />
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col">{body}</div>

      {detailsOpen && selectedRow ? (
        <EntryDetails
          row={selectedRow}
          projectName={projectName}
          hostName={(e) => {
            const key = entryHostKey(e, lookup);
            return key ? hostName(key) : null;
          }}
          onGoTo={selectedRow.last.scope?.project ? () => goTo(selectedRow.last) : undefined}
          onOpenHosts={entryHostKey(selectedRow.last, lookup) ? openHosts : undefined}
          onClose={() => {
            setDetailsOpen(false);
            focusView();
          }}
          onCopy={() => copyRow(selectedRow)}
          onFilterSource={() => setFilter({ sources: new Set([selectedRow.last.source]) })}
          onFilterProject={
            selectedRow.last.scope?.project ? () => setFilter({ project: selectedRow.last.scope!.project! }) : undefined
          }
          onFilterHost={
            entryHostKey(selectedRow.last, lookup) ? () => setFilter({ host: entryHostKey(selectedRow.last, lookup) }) : undefined
          }
        />
      ) : null}

      <div className="flex h-[28px] shrink-0 items-center gap-[12px] border-t border-edge bg-panel px-[8px] text-[11px] text-dim">
        <span className="tabular-nums">
          {n(shown.length)} of {n(visible.length)} shown
        </span>
        {status ? <span>{status}</span> : null}
        <span aria-hidden className="ml-auto hidden min-[720px]:inline">
          / search · ↑ ↓ move · ↵ details · Esc close
        </span>
        {hiddenThrough != null ? (
          <button
            type="button"
            className="text-accent underline outline-none focus-ring"
            onClick={() => useLogsStore.getState().showCleared()}
          >
            Show cleared entries
          </button>
        ) : canLoadEarlier ? (
          <button
            type="button"
            disabled={earlier.loading}
            className="text-accent underline outline-none focus-ring disabled:opacity-50"
            onClick={() => void loadEarlier()}
          >
            Load earlier entries from the log file
          </button>
        ) : earlier.reachedStart ? (
          <span>Start of the log file</span>
        ) : null}
      </div>
    </div>
  );
}

function EntryDetails({
  row,
  projectName,
  hostName,
  onClose,
  onCopy,
  onFilterSource,
  onFilterProject,
  onFilterHost,
  onGoTo,
  onOpenHosts,
}: {
  row: LogRow;
  projectName: (id: string) => string;
  hostName: (e: ViewEntry) => string | null;
  onClose: () => void;
  onCopy: () => void;
  onFilterSource: () => void;
  onFilterProject?: () => void;
  onFilterHost?: () => void;
  /** Go to the entry's window (or its project, when it names no window) in the main window. */
  onGoTo?: () => void;
  onOpenHosts?: () => void;
}): JSX.Element {
  const e: ViewEntry = row.last;
  const facts: Array<[string, string]> = [
    ['time', `${formatDateTime(e.ts)} (local)`],
    ['level', LEVEL_WORD[e.level]],
    ['source', e.source],
  ];
  if (row.count > 1) facts.push(['repeated', `${row.count} times, first at ${formatTime(row.first.ts)}`]);
  if (e.event) facts.push(['event', e.event]);
  if (e.context && e.context !== e.source) facts.push(['tag', e.context]);
  if (e.scope?.project) facts.push(['project', projectName(e.scope.project)]);
  const host = hostName(e);
  if (host) facts.push(['host', host]);
  if (e.scope?.host && e.scope.host !== host) facts.push(['address', e.scope.host]);
  if (e.scope?.window) facts.push(['window', e.scope.windowName ?? e.scope.window]);
  if (e.scope?.session) facts.push(['session', e.scope.session]);
  for (const [k, v] of Object.entries(e.fields ?? {})) facts.push([k, String(v)]);
  return (
    <section
      aria-label="Entry details"
      className="max-h-[45%] min-h-[96px] shrink-0 overflow-auto border-t border-edge-strong bg-panel px-[12px] py-[8px]"
    >
      <div className="flex flex-wrap items-start gap-[8px]">
        <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[13px] font-semibold text-fg-strong">{e.message}</p>
        <div className="flex flex-wrap items-center gap-[4px]">
          <Button size="sm" onClick={onFilterSource}>
            Filter to this source
          </Button>
          {onFilterProject ? (
            <Button size="sm" onClick={onFilterProject}>
              Filter to this project
            </Button>
          ) : null}
          {onFilterHost ? (
            <Button size="sm" onClick={onFilterHost}>
              Filter to this host
            </Button>
          ) : null}
          {onGoTo ? (
            <Button size="sm" onClick={onGoTo}>
              {e.scope?.window ? 'Go to window' : 'Go to project'}
            </Button>
          ) : null}
          {onOpenHosts ? (
            <Button size="sm" onClick={onOpenHosts}>
              Open Hosts
            </Button>
          ) : null}
          <Button size="sm" onClick={onCopy}>
            <CopyIcon size={12} />
            Copy entry
          </Button>
          <IconButton label="Close details" size="sm" onClick={onClose}>
            <CloseIcon />
          </IconButton>
        </div>
      </div>
      <dl
        className="mt-[8px] grid grid-cols-[max-content_minmax(0,1fr)] gap-x-[16px] gap-y-[2px]"
        style={{ fontFamily: 'var(--font-mono)', fontSize: 'calc(var(--mono-size) - 1px)' }}
      >
        {facts.map(([k, v], i) => (
          <div key={`${i}:${k}`} className="contents">
            <dt className="text-dim">{k}</dt>
            <dd className="min-w-0 whitespace-pre-wrap break-words text-fg">{v}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
