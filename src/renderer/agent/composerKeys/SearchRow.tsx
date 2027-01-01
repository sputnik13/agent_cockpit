/**
 * The reverse-search row (docs/design/ui-pane-keybindings.md "Reverse search"): a strip at the top of the composer
 * card with the scope, a labelled search field that has the keyboard, the match's place ("3 of 12") and, under them, a
 * one-line excerpt of the match with the matched text emphasised (weight and underline, not colour alone). Each change
 * of match is announced in a polite status region. The keys are the search's own (`onSearchKey`); the hint line under
 * the card names them.
 */
import { useId, type KeyboardEvent, type MutableRefObject } from 'react';
import { AlertIcon, SearchIcon } from '../../ui/icons';
import { COMPOSER_SEARCH_ATTR } from './composerClaims';
import { matchCount, matchRange, searchText, type Search } from './history';

const EXCERPT_BEFORE = 40;

/** One line of the match around the matched text: line breaks shown as ⏎, a long head cut with an ellipsis. */
function excerpt(text: string, query: string): { before: string; hit: string; after: string } {
  const flat = text.replace(/\r?\n/g, ' ⏎ ');
  const range = matchRange(flat, query) ?? [0, 0];
  const start = Math.max(0, range[0] - EXCERPT_BEFORE);
  return {
    before: (start > 0 ? '…' : '') + flat.slice(start, range[0]),
    hit: flat.slice(range[0], range[1]),
    after: flat.slice(range[1], range[1] + 200),
  };
}

export function SearchRow({
  search,
  entries,
  inputRef,
  onQuery,
  onKey,
}: {
  search: Search;
  entries: readonly string[];
  inputRef: MutableRefObject<HTMLInputElement | null>;
  onQuery: (query: string) => void;
  onKey: (e: KeyboardEvent<HTMLInputElement>) => void;
}): JSX.Element {
  const labelId = useId();
  const text = searchText(search, entries);
  const { position, total } = matchCount(search, entries);
  const empty = entries.length === 0;
  const parts = text !== null ? excerpt(text, search.query) : null;
  const announcement = empty
    ? 'No sent messages in this project yet'
    : search.failed || text === null
      ? 'No match'
      : `Match ${position} of ${total}: ${parts ? parts.before + parts.hit + parts.after : ''}`;
  return (
    <div className="border-b border-edge px-3 pb-1.5 pt-2 text-[length:calc(var(--mono-size)*0.92)]" data-composer-search-row>
      <div className="flex min-w-0 items-center gap-2">
        <label id={labelId} className="shrink-0 text-dim">
          <span className="@max-lg:sr-only">Search sent messages in this project</span>
          <SearchIcon aria-hidden size={12} className="hidden @max-lg:inline" />
        </label>
        <input
          ref={inputRef}
          type="search"
          aria-labelledby={labelId}
          {...{ [COMPOSER_SEARCH_ATTR]: '' }}
          value={search.query}
          onChange={(e) => onQuery(e.target.value)}
          onKeyDown={onKey}
          spellCheck={false}
          autoComplete="off"
          className="min-w-0 flex-1 rounded-sm border border-control-edge bg-bg px-1.5 py-0.5 text-fg outline-none focus:border-accent"
        />
        <span className="shrink-0 text-dim" data-composer-search-count>
          {empty ? null : search.failed || text === null ? (
            <span className="inline-flex items-center gap-1 text-warn">
              <AlertIcon size={11} />
              No match
            </span>
          ) : (
            `${position} of ${total}`
          )}
        </span>
      </div>
      <div className="mt-1 min-w-0 truncate text-dim" data-composer-search-excerpt>
        {empty ? (
          'No sent messages in this project yet'
        ) : parts ? (
          <>
            {parts.before}
            <span className="font-semibold text-fg underline">{parts.hit}</span>
            {parts.after}
          </>
        ) : null}
      </div>
      <span role="status" aria-live="polite" className="sr-only">
        {announcement}
      </span>
    </div>
  );
}
