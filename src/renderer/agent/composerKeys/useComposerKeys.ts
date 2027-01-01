/**
 * The message box's line editor (docs/design/ui-pane-keybindings.md): the keys of the binding table, history recall,
 * the kill ring, reverse search and the cheat sheet, for one agent pane. The pane calls `onBoxKey` from the message
 * box's `onKeyDown` AFTER its own keys (the `@` and `/` lists, a confirm's Escape, a queued message's Up) and BEFORE
 * Enter sends; the search field calls `onSearchKey`.
 *
 * Every change to the box goes through the edit seam (`editSeam.ts`), so it is an undo step and reaches the draft the
 * way typing does (the box's own `input` event, React's `onChange`). Nothing here listens to a native `input` event.
 */
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
} from 'react';
import { isMacPlatform } from '../../workspace/tabShortcuts';
import { resolveKey, type ComposerCommand } from './bindings';
import { caretOnBottomRow, caretOnTopRow } from './caretRows';
import {
  charBack,
  charForward,
  deleteBack,
  deleteChar,
  insertText,
  killLineEnd,
  killLineStart,
  killWordBack,
  killWordBackToSpace,
  killWordForward,
  lineEnd,
  lineMove,
  lineStart,
  onFirstLine,
  onLastLine,
  transpose,
  wordBack,
  wordForward,
  type CommandResult,
  type TextState,
} from './commands';
import { composerKeySet } from './composerClaims';
import { applyEdit, replaceAll, undo } from './editSeam';
import {
  historyDown,
  historyUp,
  isUneditedRecall,
  openSearch,
  searchNewer,
  searchOlder,
  searchQuery,
  searchText,
  type Browse,
  type Search,
} from './history';
import { killRing } from './killRing';
import { usePromptHistoryStore } from './promptHistoryStore';
import { draftKey, selectBrowse, useDraftStore } from '../draftStore';
import { useComposerKeySetStore } from './keySetStore';

export interface ComposerKeysOptions {
  projectId: string;
  /** The session whose box this is: the recall position is kept beside its draft. */
  agentId: string;
  promptRef: MutableRefObject<HTMLTextAreaElement | null>;
  draft: string;
  /** The pane is the shown tab: an open search closes when it is not. */
  active: boolean;
  /** A recall or an accepted search put text in the box: the `/` list must not open for it. */
  onRecalled: () => void;
  onLatest: () => void;
  /** Scroll the conversation one page (-1 up, 1 down); the keyboard stays in the box. */
  onPage: (direction: -1 | 1) => void;
  /** Send the box as it is now (the search's primary+Enter). */
  onSend: () => void;
  /**
   * Messages are queued: Up in an empty box belongs to them (it takes the newest back, a key the pane handles before
   * this one), so it recalls nothing even while that take-back is in flight.
   */
  queued: boolean;
}

export interface ComposerSearchState {
  search: Search;
  entries: readonly string[];
}

export interface ComposerKeys {
  onBoxKey: (e: ReactKeyboardEvent<HTMLTextAreaElement>) => boolean;
  onSearchKey: (e: ReactKeyboardEvent<HTMLInputElement>) => void;
  onSearchQuery: (query: string) => void;
  /** The open search, or null. */
  search: ComposerSearchState | null;
  /** What the box shows instead of the draft while a search is open (read-only), or null. */
  preview: string | null;
  /** The quiet line under the box ("Draft set aside · Down to restore", "Kill 2 of 5"), or null. */
  status: string | null;
  cheatSheetOpen: boolean;
  setCheatSheetOpen: (open: boolean) => void;
  searchRef: MutableRefObject<HTMLInputElement | null>;
}

const EMPTY: readonly string[] = Object.freeze([]);

const KILLS: ReadonlySet<ComposerCommand> = new Set([
  'kill-line-end',
  'kill-line-start',
  'kill-word-back-ws',
  'kill-word-back',
  'kill-word-forward',
]);

export function useComposerKeys(opts: ComposerKeysOptions): ComposerKeys {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const { projectId, agentId, draft, active } = opts;
  const entries = usePromptHistoryStore((s) => s.byProject[projectId]) ?? EMPTY;
  const entriesRef = useRef(entries);
  entriesRef.current = entries;

  // The recall position (the set-aside draft) lives beside the draft, so a remount (a project switch) keeps it.
  const browse = useDraftStore(selectBrowse(projectId, agentId));
  const currentBrowse = (): Browse => selectBrowse(projectId, agentId)(useDraftStore.getState());
  const setBrowse = (b: Browse): void => useDraftStore.getState().setBrowse(projectId, agentId, b);
  const [yankNote, setYankNote] = useState<string | null>(null);
  /** The last yank: its range in the box and which ring entry it put there (M-y replaces it with the older one). */
  const lastYank = useRef<{ from: number; to: number; index: number } | null>(null);
  const [search, setSearch] = useState<Search | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [cheatSheetOpen, setCheatSheetOpen] = useState(false);
  /** The search's primary+Enter: send once the accepted text is the draft, then give the set-aside draft back. */
  const [sendWhen, setSendWhen] = useState<{ text: string; saved: string } | null>(null);
  /** The match to put in the box once the search row closed (and the draft it sets aside). */
  const pendingAccept = useRef<{ text: string; browse: Browse } | null>(null);

  useEffect(() => {
    void usePromptHistoryStore.getState().load(projectId);
  }, [projectId]);
  useEffect(() => {
    void useComposerKeySetStore.getState().load();
  }, []);
  // A box mounted again (a project switch) over a recalled message: as at the recall, its `/word` opens no command
  // list, or the list would take Down from the set-aside draft.
  useEffect(() => {
    const { projectId: p, agentId: a, draft: text } = optsRef.current;
    if (isUneditedRecall(selectBrowse(p, a)(useDraftStore.getState()), text)) optsRef.current.onRecalled();
  }, []);

  // A search in a pane that is no longer shown closes, the draft as it was.
  useEffect(() => {
    if (!active) setSearch(null);
  }, [active]);

  // After the search row closed: the accepted match goes in through the edit seam (an undo step), and the keyboard
  // goes back to the box when it was in the row (the row is gone: it fell to the page). Only on that edge: a pane that
  // mounts never takes focus here.
  const wasOpen = useRef(false);
  useEffect(() => {
    const open = search !== null;
    const closed = wasOpen.current && !open;
    wasOpen.current = open;
    if (!closed) return;
    const el = optsRef.current.promptRef.current;
    const accepted = pendingAccept.current;
    pendingAccept.current = null;
    if (!el) return;
    if (accepted !== null) {
      // The draft is set aside as by Up (recorded first: the draft store keeps it while the box holds the match).
      const { projectId: p, agentId: a } = optsRef.current;
      if (accepted.browse.saved !== accepted.text) useDraftStore.getState().setBrowse(p, a, accepted.browse);
      replaceAll(el, accepted.text);
      optsRef.current.onRecalled();
    }
    const at = document.activeElement;
    if (optsRef.current.active && (at === null || at === document.body || at === el)) el.focus();
  }, [search]);

  useEffect(() => {
    if (sendWhen === null || draft !== sendWhen.text) return;
    setSendWhen(null);
    optsRef.current.onSend();
    // The match was sent, not the user's draft: it comes back into the box (only into an empty one, so nothing the
    // send left there is overwritten).
    const { projectId: p, agentId: a } = optsRef.current;
    const drafts = useDraftStore.getState();
    if (sendWhen.saved !== '' && sendWhen.saved !== sendWhen.text && (drafts.byKey[draftKey(p, a)] ?? '') === '') drafts.set(p, a, sendWhen.saved);
  }, [draft, sendWhen]);

  // A search field that has just opened takes the keyboard.
  const searchOpen = search !== null;
  useEffect(() => {
    if (searchOpen) searchRef.current?.focus();
  }, [searchOpen]);

  const apply = (el: HTMLTextAreaElement, r: CommandResult | null): void => {
    if (!r) return;
    if (r.edit) applyEdit(el, r.edit, r.caret);
    else el.setSelectionRange(r.caret, r.caret);
  };

  const recall = (el: HTMLTextAreaElement, step: { browse: Browse; text: string }): void => {
    replaceAll(el, step.text);
    setBrowse(step.browse);
    optsRef.current.onRecalled();
  };

  const onBoxKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>): boolean => {
    const el = e.currentTarget;
    const mac = isMacPlatform();
    const command = resolveKey(e.nativeEvent, { mac, keySet: composerKeySet(), domain: 'box' });
    if (command === null || !KILLS.has(command)) killRing.breakRun();
    if (command !== 'yank-pop') {
      setYankNote(null);
      if (command !== 'yank') lastYank.current = null;
    }
    if (command === null) return false;
    // While a search is open the box is a read-only preview: none of its keys edit it.
    if (search !== null) return false;
    const state: TextState = { text: el.value, start: el.selectionStart, end: el.selectionEnd };
    const claim = (): true => {
      e.preventDefault();
      e.stopPropagation();
      return true;
    };
    const history = entriesRef.current;
    switch (command) {
      case 'line-start':
        apply(el, lineStart(state));
        return claim();
      case 'line-end':
        apply(el, lineEnd(state));
        return claim();
      case 'char-back':
        apply(el, charBack(state));
        return claim();
      case 'char-forward':
        apply(el, charForward(state));
        return claim();
      case 'word-back':
        apply(el, wordBack(state));
        return claim();
      case 'word-forward':
        apply(el, wordForward(state));
        return claim();
      case 'history-up':
      case 'line-prev': {
        const atTop = onFirstLine(state.text, state.start);
        if (
          !atTop ||
          !(
            state.text === '' ||
            isUneditedRecall(currentBrowse(), state.text) ||
            caretOnTopRow(el)
          )
        ) {
          // Not at the top edge: an ordinary move up (C-p moves by logical line where the platform has no such key).
          if (command === 'history-up' || mac) return false;
          const to = lineMove(state, -1);
          if (to !== null) el.setSelectionRange(to, to);
          return claim();
        }
        if (state.text === '' && optsRef.current.queued) return command === 'line-prev' ? claim() : false;
        const step = historyUp(currentBrowse(), history, state.text);
        if (!step) return command === 'line-prev' ? claim() : false;
        recall(el, step);
        return claim();
      }
      case 'history-down':
      case 'line-next': {
        const atBottom = onLastLine(state.text, state.end);
        const browsing = isUneditedRecall(currentBrowse(), state.text);
        if (!atBottom || !(browsing || caretOnBottomRow(el))) {
          if (command === 'history-down' || mac) return false;
          const to = lineMove(state, 1);
          if (to !== null) el.setSelectionRange(to, to);
          return claim();
        }
        const step = historyDown(currentBrowse(), history, state.text);
        if (!step) return command === 'line-next' ? claim() : false;
        recall(el, step);
        return claim();
      }
      case 'kill-line-end':
      case 'kill-line-start':
      case 'kill-word-back-ws':
      case 'kill-word-back':
      case 'kill-word-forward': {
        const r =
          command === 'kill-line-end'
            ? killLineEnd(state)
            : command === 'kill-line-start'
              ? killLineStart(state)
              : command === 'kill-word-back-ws'
                ? killWordBackToSpace(state)
                : command === 'kill-word-back'
                  ? killWordBack(state)
                  : killWordForward(state);
        if (r?.kill) killRing.kill(r.kill.text, r.kill.direction, el);
        apply(el, r);
        return claim();
      }
      case 'delete-char':
        apply(el, deleteChar(state));
        return claim();
      case 'delete-back':
        apply(el, deleteBack(state));
        return claim();
      case 'transpose':
        apply(el, transpose(state));
        return claim();
      case 'yank': {
        const text = killRing.at(0);
        if (text === null) return claim();
        apply(el, insertText(state, text));
        lastYank.current = { from: state.start, to: state.start + text.length, index: 0 };
        return claim();
      }
      case 'yank-pop': {
        const last = lastYank.current;
        // Only right after a yank whose text is still where it was put.
        if (
          !last ||
          killRing.size < 2 ||
          el.value.slice(last.from, last.to) !== killRing.at(last.index)
        )
          return claim();
        const index = (last.index + 1) % killRing.size;
        const text = killRing.at(index)!;
        applyEdit(el, { from: last.from, to: last.to, insert: text }, last.from + text.length);
        lastYank.current = { from: last.from, to: last.from + text.length, index };
        setYankNote(`Kill ${index + 1} of ${killRing.size}`);
        return claim();
      }
      case 'undo':
        undo(el);
        return claim();
      case 'newline':
        apply(el, insertText(state, '\n'));
        return claim();
      case 'search':
        setSearch(openSearch(history, state.text));
        return claim();
      case 'latest':
        optsRef.current.onLatest();
        return claim();
      case 'page-up':
        optsRef.current.onPage(-1);
        return claim();
      case 'page-down':
        optsRef.current.onPage(1);
        return claim();
      case 'cheat-sheet':
        setCheatSheetOpen(true);
        return claim();
      default:
        return false;
    }
  };

  const onSearchQuery = (query: string): void => {
    setSearch((s) => (s ? searchQuery(s, entriesRef.current, query) : s));
  };

  const onSearchKey = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (search === null) return;
    const command = resolveKey(e.nativeEvent, {
      mac: isMacPlatform(),
      keySet: composerKeySet(),
      domain: 'search',
    });
    if (command === null) return;
    e.preventDefault();
    e.stopPropagation();
    const list = entriesRef.current;
    switch (command) {
      case 'search-older':
        setSearch(searchOlder(search, list));
        return;
      case 'search-newer':
        setSearch(searchNewer(search, list));
        return;
      case 'search-accept':
      case 'search-accept-send': {
        const text = searchText(search, list);
        // What is set aside is the user's own draft: when the search opened over a recalled message, the draft that
        // recall set aside.
        const before = currentBrowse();
        const own = isUneditedRecall(before, search.saved) ? before.saved : search.saved;
        pendingAccept.current = text === null ? null : { text, browse: { index: search.index, saved: own, shown: text } };
        if (command === 'search-accept-send' && text !== null && text.trim() !== '')
          setSendWhen({ text, saved: own });
        setSearch(null);
        return;
      }
      case 'search-cancel':
        pendingAccept.current = null;
        setSearch(null);
        return;
      case 'search-start':
      case 'search-end': {
        const field = e.currentTarget;
        const at = command === 'search-start' ? 0 : field.value.length;
        field.setSelectionRange(at, at);
        return;
      }
      default:
        return;
    }
  };

  const browsingShown =
    browse.index >= 0 && browse.saved.trim() !== '' && isUneditedRecall(browse, draft);
  const status = yankNote ?? (browsingShown ? 'Draft set aside · Down to restore' : null);
  const preview = search ? (searchText(search, entries) ?? search.saved) : null;

  return {
    onBoxKey,
    onSearchKey,
    onSearchQuery,
    search: search ? { search, entries } : null,
    preview,
    status,
    cheatSheetOpen,
    setCheatSheetOpen,
    searchRef,
  };
}
