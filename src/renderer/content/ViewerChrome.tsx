import type { ReactNode } from 'react';
import { Badge, Button, DropdownMenu, IconButton, StatusDot, type MenuEntry } from '../ui';
import { ChevronDownIcon, ChevronUpIcon, RefreshIcon } from '../ui/icons';
import { CHANGE_STATE_WORD, type ChangeState, type ChangeSummary } from './changeNav';

/**
 * The Content viewer's chrome below its tabs (docs/design/ui-ux-revamp.md, "Content viewer";
 * design/mockups/ux-revamp/05-content.html): the View menu that holds the view toggles and zoom, and the
 * file bar under the header with the file, its host, how it changed, what it is compared with, the
 * previous/next change buttons and Refresh. Presentation only: ContentViewer owns every value and action.
 */

const STATE_TONE: Record<ChangeState, 'added' | 'removed' | 'accent' | 'warn'> = {
  added: 'added',
  deleted: 'removed',
  renamed: 'accent',
  modified: 'warn',
};

/** A boolean view setting offered as a checkable menu item. */
export interface ViewToggle {
  on: boolean;
  set: (on: boolean) => void;
}

export interface ZoomControl {
  value: number;
  min: number;
  max: number;
  defaultValue: number;
  zoomIn: () => void;
  zoomOut: () => void;
  reset: () => void;
}

/** The View menu's entries. Wrap and Highlight changes appear only for a view they act on. */
export function viewMenuEntries({
  wrap,
  highlight,
  zoom,
}: {
  wrap: ViewToggle | null;
  highlight: ViewToggle | null;
  zoom: ZoomControl;
}): MenuEntry[] {
  const toggles: MenuEntry[] = [];
  if (wrap) {
    toggles.push({ label: 'Wrap long lines', checked: wrap.on, keepOpen: true, onSelect: () => wrap.set(!wrap.on) });
  }
  if (highlight) {
    toggles.push({
      label: 'Highlight changes',
      description: 'Mark changed blocks in the rendered file',
      checked: highlight.on,
      keepOpen: true,
      onSelect: () => highlight.set(!highlight.on),
    });
  }
  return [
    ...toggles,
    ...(toggles.length > 0 ? [{ type: 'separator' } as const] : []),
    { type: 'label', label: `Zoom ${zoom.value}%` },
    {
      label: 'Zoom in',
      keepOpen: true,
      disabled: zoom.value >= zoom.max,
      title: zoom.value >= zoom.max ? `Already at the largest size, ${zoom.max}%` : undefined,
      onSelect: zoom.zoomIn,
    },
    {
      label: 'Zoom out',
      keepOpen: true,
      disabled: zoom.value <= zoom.min,
      title: zoom.value <= zoom.min ? `Already at the smallest size, ${zoom.min}%` : undefined,
      onSelect: zoom.zoomOut,
    },
    {
      label: `Reset zoom to ${zoom.defaultValue}%`,
      disabled: zoom.value === zoom.defaultValue,
      title: zoom.value === zoom.defaultValue ? `Already at ${zoom.defaultValue}%` : undefined,
      onSelect: zoom.reset,
    },
  ];
}

/** The header's View menu. Its trigger shows the zoom while it is not the default, so a zoomed file says so. */
export function ViewMenu({ entries, zoom }: { entries: MenuEntry[]; zoom: ZoomControl }): JSX.Element {
  const zoomed = zoom.value !== zoom.defaultValue;
  return (
    <DropdownMenu
      label="View options"
      returnFocus
      items={entries}
      trigger={
        <Button variant="ghost" size="sm" aria-label={zoomed ? `View options, zoom ${zoom.value}%` : 'View options'}>
          View
          {zoomed ? <span className="tabular-nums text-dim">{zoom.value}%</span> : null}
          <ChevronDownIcon size={12} />
        </Button>
      }
    />
  );
}

export interface ChangeNavigation {
  /** Zero-based index of the change the count names. */
  index: number;
  count: number;
  onPrevious: () => void;
  onNext: () => void;
}

export interface FileBarProps {
  path: string;
  /** The remote host's name; null for a local project. */
  host: string | null;
  /** How the file changed against `comparedWith`; null when there is nothing to say. */
  summary: ChangeSummary | null;
  comparedWith: string;
  /** Previous/next change; null when the view on screen has none to step through. */
  navigation: ChangeNavigation | null;
  stale: boolean;
  onRefresh: () => void;
}

function splitPath(path: string): { dir: string; name: string } {
  const trimmed = path.replace(/\/+$/, '');
  const slash = trimmed.lastIndexOf('/');
  return slash < 0 ? { dir: '', name: trimmed } : { dir: trimmed.slice(0, slash + 1), name: trimmed.slice(slash + 1) };
}

/** One line under the header: the file and what the reader needs to review it. */
export function FileBar({
  path,
  host,
  summary,
  comparedWith,
  navigation,
  stale,
  onRefresh,
}: FileBarProps): JSX.Element {
  const { dir, name } = splitPath(path);
  const state = summary?.state ?? null;
  const counts = summary !== null && (summary.additions > 0 || summary.deletions > 0);
  return (
    <div
      data-testid="content-file-bar"
      className="flex h-[28px] shrink-0 items-center gap-[8px] border-b border-edge bg-panel px-[8px] text-[12px]"
    >
      <span className="flex min-w-0 font-mono" title={path}>
        {dir ? <span className="truncate text-dim">{dir}</span> : null}
        <span className="shrink-0 text-fg-strong">{name}</span>
      </span>
      {host ? (
        <span
          title={`On ${host}`}
          className="max-w-[160px] shrink-0 truncate rounded-sm border border-edge-strong px-[4px] text-[11px] leading-[16px] text-fg"
        >
          {host}
        </span>
      ) : null}
      {state ? (
        <Badge tone={STATE_TONE[state]} className="shrink-0">
          {CHANGE_STATE_WORD[state]}
        </Badge>
      ) : null}
      {state ? (
        <span className="min-w-0 truncate text-dim">
          Compared with {comparedWith}
          {counts ? (
            <>
              {' · '}
              <span className="text-added">+{summary.additions}</span>{' '}
              <span className="text-removed">−{summary.deletions}</span>
            </>
          ) : null}
        </span>
      ) : null}
      {navigation ? <ChangeNav {...navigation} /> : null}
      <span className="ml-auto flex shrink-0 items-center gap-[4px]">
        {stale ? (
          <span className="flex items-center gap-[4px] text-warn">
            <StatusDot tone="warn" title="Changed on disk — click Refresh to reload" />
            Changed on disk
          </span>
        ) : null}
        <IconButton
          label={stale ? 'File changed on disk — click to refresh' : 'Refresh from disk'}
          size="sm"
          onClick={onRefresh}
        >
          <RefreshIcon />
        </IconButton>
      </span>
    </div>
  );
}

function ChangeNav({ index, count, onPrevious, onNext }: ChangeNavigation): JSX.Element {
  return (
    <span role="group" aria-label="Changes" className="flex shrink-0 items-center gap-[2px]">
      <span aria-hidden className="mx-[4px] h-[14px] w-px bg-edge-strong" />
      <span aria-live="polite" className="tabular-nums text-dim">
        Change {index + 1} of {count}
      </span>
      <StepButton label="Previous change" atEnd={index <= 0} onStep={onPrevious}>
        <ChevronUpIcon />
      </StepButton>
      <StepButton label="Next change" atEnd={index >= count - 1} onStep={onNext}>
        <ChevronDownIcon />
      </StepButton>
    </span>
  );
}

/**
 * A previous/next button that stays focusable at the end of the list: `aria-disabled` and a no-op press
 * instead of native `disabled`, which would drop keyboard focus to the page when the last press reaches
 * the end.
 */
function StepButton({
  label,
  atEnd,
  onStep,
  children,
}: {
  label: string;
  atEnd: boolean;
  onStep: () => void;
  children: ReactNode;
}): JSX.Element {
  return (
    <IconButton
      label={label}
      size="sm"
      aria-disabled={atEnd || undefined}
      className={atEnd ? 'cursor-default opacity-50' : undefined}
      onClick={() => {
        if (!atEnd) onStep();
      }}
    >
      {children}
    </IconButton>
  );
}
