/**
 * `@` file mentions in the composer (docs/design/agent-pane-controls.md "File mentions"). Typing `@` at the start of a
 * word lists the files of the session's directory that match what follows (searched on the session's host by its
 * helper, which never lists or follows a link); choosing one puts `@path` into the message. Only the path is sent:
 * nothing here, in main or in the helper reads the file. Offered only where the session reports
 * `capabilities.fileMentions`.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type MutableRefObject } from 'react';
import { checkMentionFiles, insertMention, mentionAt } from '@shared/agent/mention';
import type { MentionFile } from '@shared/agent/types';
import type { AgentPaneRef } from '@shared/ipc/channels';
import { agentCockpit } from '../providerClient';
import { cn } from '../ui';
import { ipcErrorText } from '../providerClient/ipcError';

/** How long typing pauses before a search is asked for. */
export const MENTION_DEBOUNCE_MS = 150;

export interface FileMentions {
  /** The list is shown (files, "no match" or why the search failed). */
  open: boolean;
  files: MentionFile[];
  selected: number;
  /** Why the last search failed (shown in the list), or null. */
  error: string | null;
  /** The search answered and found nothing. */
  empty: boolean;
  /** The search stopped at a bound before it had seen every file: a file not listed may exist. */
  truncated: boolean;
  choose: (file: MentionFile) => void;
  /** Keys the open list takes before the prompt's own; true when it took the key. */
  onKey: (e: KeyboardEvent) => boolean;
}

export function useFileMentions({
  target,
  enabled,
  draft,
  promptRef,
  setDraft,
}: {
  target: AgentPaneRef;
  enabled: boolean;
  draft: string;
  promptRef: MutableRefObject<HTMLTextAreaElement | null>;
  setDraft: (text: string) => void;
}): FileMentions {
  const [caret, setCaret] = useState<number | null>(null);
  const [answer, setAnswer] = useState<{ key: string; files: MentionFile[]; truncated: boolean; error: string | null } | null>(null);
  const [picked, setPicked] = useState(0);
  /** The `@` the user closed the list for (Escape): it stays closed until the caret is in another one. */
  const [dismissed, setDismissed] = useState<number | null>(null);
  const caretAfter = useRef<number | null>(null);

  // The caret, read from the box itself: clicking and arrow keys move it; typing is read by the `[draft]` effect below.
  // NOT on `input`: this listener runs on the textarea BEFORE React's own `onChange` dispatch, and a real browser flushes
  // the state update in a microtask between the two, which re-renders the controlled box with the OLD draft and so
  // undoes the keystroke before `onChange` sees it (jsdom runs no microtask between listeners, so tests cannot see it).
  useEffect(() => {
    const el = promptRef.current;
    if (!enabled || !el) return;
    const read = (): void => setCaret(el.selectionStart === el.selectionEnd ? el.selectionStart : null);
    read();
    const events = ['select', 'keyup', 'click', 'focus'] as const;
    for (const e of events) el.addEventListener(e, read);
    return () => {
      for (const e of events) el.removeEventListener(e, read);
    };
  }, [enabled, promptRef]);
  useEffect(() => {
    const el = promptRef.current;
    if (!enabled || !el) return;
    // A chosen file puts the caret after it once the draft holds it.
    const want = caretAfter.current;
    if (want !== null && want <= draft.length) {
      caretAfter.current = null;
      el.setSelectionRange(want, want);
    }
    setCaret(el.selectionStart === el.selectionEnd ? el.selectionStart : null);
  }, [draft, enabled, promptRef]);

  const at = enabled && caret !== null ? mentionAt(draft, caret) : null;
  const active = at && at.start !== dismissed ? at : null;
  const key = active ? `${target.projectId}\u0000${target.agentId}\u0000${active.start}\u0000${active.query}` : null;

  // One search at a time: a word typed while one runs waits for it and then only the latest word is searched; an
  // answer for a word no longer under the caret is dropped. (A search already sent cannot be withdrawn.)
  const latestKey = useRef<string | null>(null);
  latestKey.current = key;
  const running = useRef(false);
  const waiting = useRef<{ key: string; target: AgentPaneRef; query: string } | null>(null);
  const search = (job: { key: string; target: AgentPaneRef; query: string }): void => {
    if (running.current) {
      waiting.current = job;
      return;
    }
    running.current = true;
    const settle = (next: { files: MentionFile[]; truncated: boolean; error: string | null }): void => {
      running.current = false;
      if (latestKey.current === job.key) {
        setAnswer({ key: job.key, ...next });
        if (next.error === null) setPicked(0);
      }
      const queued = waiting.current;
      waiting.current = null;
      if (queued && queued.key === latestKey.current) search(queued);
    };
    agentCockpit.agent.searchFiles(job.target, job.query).then(
      (r) => settle({ files: checkMentionFiles(r?.files), truncated: r?.truncated === true, error: null }),
      (err: unknown) => settle({ files: [], truncated: false, error: ipcErrorText(err) }),
    );
  };

  useEffect(() => {
    if (!active || !key) {
      waiting.current = null;
      return;
    }
    const job = { key, target, query: active.query };
    const timer = setTimeout(() => search(job), MENTION_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // `key` names the session and the word searched for; `active` and `target` are read through it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // Only the answer to the word under the caret now is shown; an older one is not.
  const shown = answer && answer.key === key ? answer : null;
  const files = shown?.files ?? [];
  const selected = Math.min(picked, Math.max(0, files.length - 1));

  const choose = (file: MentionFile): void => {
    if (!active) return;
    const next = insertMention(draft, active.start, file);
    caretAfter.current = next.caret;
    setAnswer(null);
    setDraft(next.text);
    promptRef.current?.focus();
  };

  const onKey = (e: KeyboardEvent): boolean => {
    if (!active || !shown || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.nativeEvent.isComposing) return false;
    if (e.key === 'Escape') setDismissed(active.start);
    else if (files.length === 0) return false;
    else if (e.key === 'ArrowDown') setPicked((selected + 1) % files.length);
    else if (e.key === 'ArrowUp') setPicked((selected - 1 + files.length) % files.length);
    else if (e.key === 'Tab' || e.key === 'Enter') choose(files[selected]!);
    else return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  };

  return {
    open: shown !== null,
    files,
    selected,
    error: shown?.error ?? null,
    empty: shown !== null && shown.error === null && files.length === 0,
    truncated: shown?.truncated === true,
    choose,
    onKey,
  };
}

/** The list above the message box: one row per file (a directory ends in `/`), or why there is none. */
export function MentionList({ mentions }: { mentions: FileMentions }): JSX.Element | null {
  const pickedRef = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    pickedRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [mentions.selected, mentions.files.length]);
  if (!mentions.open) return null;
  return (
    <ul
      role="listbox"
      aria-label="Files to mention"
      className="absolute inset-x-0 bottom-full z-10 mb-1.5 max-h-48 overflow-y-auto rounded-lg border border-edge-strong bg-panel p-1 text-[length:calc(var(--mono-size)*0.92)] elevation-menu"
      data-agent-mentions
    >
      {mentions.error ? (
        <li role="option" aria-selected={false} aria-disabled className="px-2 py-1 text-removed" data-agent-mentions-error>
          {mentions.error}
        </li>
      ) : mentions.empty ? (
        <li role="option" aria-selected={false} aria-disabled className="px-2 py-1 text-dim" data-agent-mentions-none>
          {mentions.truncated
            ? 'No match in the files searched: the search was cut short. Type more of the name.'
            : 'No matching files in the session\'s directory'}
        </li>
      ) : (
        mentions.files.map((f, i) => (
          <li
            key={f.path}
            ref={i === mentions.selected ? pickedRef : undefined}
            role="option"
            aria-selected={i === mentions.selected}
            title={f.path}
            className={cn(
              'flex cursor-pointer items-baseline gap-2 rounded-sm px-2 py-1',
              i === mentions.selected ? 'bg-accent/20 text-fg' : 'hover:bg-elev',
            )}
            onMouseDown={(e) => {
              e.preventDefault();
              mentions.choose(f);
            }}
          >
            <span className="min-w-0 truncate font-mono text-fg">
              @{f.path}
              {f.dir ? '/' : ''}
            </span>
            {f.dir ? <span className="shrink-0 text-dim">folder</span> : null}
          </li>
        ))
      )}
      {mentions.truncated && !mentions.error && !mentions.empty ? (
        <li role="option" aria-selected={false} aria-disabled className="px-2 py-1 text-dim" data-agent-mentions-truncated>
          Results cut short: type more of the name to find others.
        </li>
      ) : null}
    </ul>
  );
}
