/**
 * The pieces a changed-file row is made of, shared by the Changes list and the Explorer's change
 * marks (docs/design/ui-design-language.md, "Changes and Explorer"): the status badge with its
 * word, the path with the name brighter than its directory, the size of the change, the
 * per-folder marks, and the panel footer's "updated" time.
 */
import { useEffect, useState, type ReactNode } from 'react';
import type { FileChange, FileChangeStatus } from '@shared/ipc/channels';
import { Badge, cn } from '@renderer/ui';

type Tone = 'neutral' | 'accent' | 'added' | 'removed' | 'warn';

/** Letter, word and tone per change status. The word is the badge's name and tooltip. */
export const STATUS_GLYPH: Record<FileChangeStatus, { letter: string; word: string; tone: Tone }> = {
  added: { letter: 'A', word: 'Added', tone: 'added' },
  modified: { letter: 'M', word: 'Modified', tone: 'warn' },
  deleted: { letter: 'D', word: 'Deleted', tone: 'removed' },
  renamed: { letter: 'R', word: 'Renamed', tone: 'accent' },
  untracked: { letter: 'U', word: 'Untracked', tone: 'neutral' },
  ignored: { letter: '!', word: 'Ignored', tone: 'neutral' },
  conflicted: { letter: 'C', word: 'Conflicted', tone: 'removed' },
};

/** Tracked (changed) statuses, i.e. not untracked/ignored. */
export function isChanged(status: FileChangeStatus): boolean {
  return status !== 'untracked' && status !== 'ignored';
}

/** The status letter in its tone; an untracked file's outline is dashed, so it never rests on colour. */
export function StatusBadge({ status, title }: { status: FileChangeStatus; title?: string }): JSX.Element {
  const glyph = STATUS_GLYPH[status];
  return (
    <Badge
      tone={glyph.tone}
      aria-label={title ?? glyph.word}
      title={title ?? glyph.word}
      className={cn('w-[16px] justify-center font-mono font-bold', status === 'untracked' && 'border-dashed')}
    >
      {glyph.letter}
    </Badge>
  );
}

/** `src/api/routes.ts` as directory `src/api/` and name `routes.ts`. */
export function splitPath(path: string): { dir: string; name: string } {
  const trimmed = path.replace(/\/+$/, '');
  const slash = trimmed.lastIndexOf('/');
  return slash < 0 ? { dir: '', name: trimmed } : { dir: trimmed.slice(0, slash + 1), name: trimmed.slice(slash + 1) };
}

/**
 * A path in monospace with the directory in the secondary colour and the name brighter (strong on
 * the selected row). The directory gives way first when the row is narrow.
 */
export function PathName({
  path,
  strong = false,
  dimmed = false,
}: {
  path: string;
  strong?: boolean;
  /** A generated file: the name too is secondary and italic. */
  dimmed?: boolean;
}): JSX.Element {
  const { dir, name } = splitPath(path);
  return (
    <span data-path={path} title={path} className="flex min-w-0 font-mono text-[12px]">
      {dir ? <span className="min-w-0 truncate text-dim">{dir}</span> : null}
      <span
        className={cn(
          'max-w-full shrink-0 truncate',
          dimmed ? 'italic text-dim' : strong ? 'text-fg-strong' : 'text-fg',
        )}
      >
        {name}
      </span>
    </span>
  );
}

/** "+12 −30", "+58" or "−140"; null when the change has no size (untracked, binary, an older helper). */
export function changeSizeText(file: Pick<FileChange, 'linesAdded' | 'linesRemoved'>): string | null {
  const added = file.linesAdded;
  const removed = file.linesRemoved;
  if (added === undefined || removed === undefined || (added === 0 && removed === 0)) return null;
  return [added > 0 ? `+${added}` : null, removed > 0 ? `−${removed}` : null].filter(Boolean).join(' ');
}

/** Lines added and removed across `files` (those with a size). */
export function changeTotals(files: readonly FileChange[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const f of files) {
    added += f.linesAdded ?? 0;
    removed += f.linesRemoved ?? 0;
  }
  return { added, removed };
}

/** Which files changed and which folders contain a change, by path relative to the worktree. */
export interface ChangeMarks {
  files: ReadonlyMap<string, FileChangeStatus>;
  dirs: ReadonlySet<string>;
}

export function changeMarks(files: readonly FileChange[]): ChangeMarks {
  const byPath = new Map<string, FileChangeStatus>();
  const dirs = new Set<string>();
  for (const f of files) {
    byPath.set(f.newPath, f.status);
    const parts = f.newPath.split('/');
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'));
  }
  return { files: byPath, dirs };
}

/** "updated just now", "updated 5 min ago", then the time of day. */
export function updatedText(at: Date, now: Date): string {
  const seconds = Math.max(0, (now.getTime() - at.getTime()) / 1000);
  if (seconds < 60) return 'updated just now';
  if (seconds < 3600) return `updated ${Math.floor(seconds / 60)} min ago`;
  return `updated at ${at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

/** The current time, re-read every `intervalMs` so a relative time stays true. */
export function useNow(intervalMs = 30_000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

/** "Updated" time that follows the clock; nothing when there is no time to state. */
export function UpdatedAt({ at }: { at: Date | null }): JSX.Element | null {
  const now = useNow();
  if (at === null) return null;
  // A read that finished after the last tick is "just now", not in the future.
  return <span className="shrink-0">{updatedText(at, now < at ? at : now)}</span>;
}

/** The panel's footer line: totals on the left, the "updated" time on the right. */
export function ListFooter({ children, updated }: { children?: ReactNode; updated?: ReactNode }): JSX.Element {
  return (
    <div
      data-testid="list-footer"
      className="flex h-[28px] shrink-0 items-center gap-[8px] border-t border-edge bg-panel px-[8px] text-[11px] text-dim"
    >
      <span className="min-w-0 flex-1 truncate tabular-nums">{children}</span>
      {updated}
    </div>
  );
}
