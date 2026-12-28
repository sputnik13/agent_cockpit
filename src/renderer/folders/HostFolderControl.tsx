/**
 * The Host and Folder controls every create shares (docs/design/unified-tabs.md "Choosing a folder"): a host, an
 * editable folder path with completion, a Browse tree, quick picks that only fill the field, and the folder check
 * shown under the field.
 *
 * What is read, and where:
 * - Completion and Browse list folders through main's bounded listing (`folders.list`: folder names only, at most
 *   500 within 5 s, addressed by host id and absolute path). It serves any listed host something is already
 *   connected to and never connects one; a listing that was cut short says so and is asked again narrowed by the
 *   name being typed.
 * - The check (`folders.check`) is main's: this control only shows its answer. It is stored with the host and path
 *   it was asked about, so an answer for an earlier path is never read as the current one.
 * - A host that cannot be asked now (not connected, or its helper is older than this app) lists and browses
 *   nothing: the path is typed or filled from a quick pick, the line under the field says why, and main checks the
 *   folder when the window is created. Nothing here decides that from a host's state: main's answers do.
 * - Nothing here starts or records anything; a quick pick only fills the field.
 *
 * Keyboard (a combobox with a list): typing narrows the list; ↑ and ↓ choose; ⌥↑ goes to the parent; Tab completes
 * the highlighted folder while the list is open; Esc closes the list first (the dialog's own Esc comes after), and
 * Tab then moves focus as in any dialog; ↵ completes a folder chosen with the arrows, else it is the dialog's ↵.
 */
import { useEffect, useId, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import { FOLDER_CHECK_DEFERRED, folderPathRefusal, type FolderCheckRefusal, type FolderEntry } from '@shared/folders';
import type { ConnectionState } from '@shared/providers/types';
import { agentCockpit } from '../providerClient';
import { ipcErrorText } from '../providerClient/ipcError';
import { Button, Select, cn } from '../ui';
import { DirectoryTree } from '../agent/DirectoryTree';
import { hostStateWord } from '../hosts/HostChip';
import { completeTo, folderName, narrowFolders, parentOfTyped, splitTyped, trimFolder } from './folderPath';

export interface HostFolder {
  /** `local`, or an `agent_cockpit_hosts` id. */
  hostId: string;
  /** Absolute path on that host, as typed. */
  path: string;
}

export interface HostChoice {
  hostId: string;
  name: string;
  state: ConnectionState | null;
}

/**
 * What is known about the typed folder. `deferred`: nothing could be learned now and main checks it when the window
 * is created (`reason` is main's, or `no-host` when the host is not known here). `refused` carries main's `reason`
 * when main gave it; a path refused for its shape here has none.
 */
export type FolderCheck =
  | { state: 'checking' }
  | { state: 'ok'; git: { branch: string | null } | 'unknown' | null }
  | { state: 'deferred'; message: string; reason: FolderCheckRefusal | 'no-host' }
  | { state: 'refused'; message: string; reason?: FolderCheckRefusal };

/** The deferrals after which the host's folders cannot be listed either. */
const NOT_LISTABLE: ReadonlyArray<FolderCheckRefusal | 'no-host'> = ['not-connected', 'unsupported', 'no-host'];

/** Whether a create may be asked for with this check: the folder is there, or main will check it at the create. */
export const folderUsable = (check: FolderCheck | null): boolean => check?.state === 'ok' || check?.state === 'deferred';

/** How long typing rests before main is asked about the folder. */
const CHECK_DELAY_MS = 250;
/** How long typing rests before a folder is listed for completion. */
const LIST_DELAY_MS = 120;
/** Recent folders offered as quick picks. */
const RECENT_PICKS = 5;

const keyOf = (value: HostFolder): string => `${value.hostId}\n${value.path.trim()}`;

/** Main's check of a folder for an existing project (`folders.check`). */
async function checkByProject(projectId: string, hostId: string, path: string): Promise<FolderCheck> {
  const r = await agentCockpit.folders.check({ projectId, hostId, path });
  if (r.ok) return { state: 'ok', git: r.git };
  return FOLDER_CHECK_DEFERRED.includes(r.reason)
    ? { state: 'deferred', message: r.message, reason: r.reason }
    : { state: 'refused', message: r.message, reason: r.reason };
}

/**
 * The check of a folder no project names yet, answered by main's bounded listing of it (`folders.list`: addressed
 * by host and path, never connects): a folder that can be listed is there; a missing or unreadable one is refused
 * with main's sentence; a host that cannot be asked now defers to the create, where main checks the folder.
 */
async function checkByListing(hostId: string, path: string): Promise<FolderCheck> {
  const r = await agentCockpit.folders.list({ hostId, path });
  if (r.ok) return { state: 'ok', git: 'unknown' };
  return FOLDER_CHECK_DEFERRED.includes(r.reason)
    ? { state: 'deferred', message: 'That host cannot be asked now: the folder is checked when the project is created.', reason: r.reason }
    : { state: 'refused', message: r.message, reason: r.reason };
}

/**
 * The folder check of `value` while `active` (the dialog is open): asked of main after typing rests (at once for
 * the folder the dialog opened with), null while not active. A path whose shape main would refuse is refused here
 * with the same words and no call.
 *
 * `projectId` null: the project does not exist yet (the New project dialog), so main's check, which names a
 * project, cannot be asked. The host-addressed listing answers instead ({@link checkByListing}): the same "is a
 * folder that can be listed", with no git branch.
 */
export function useFolderCheck(active: boolean, projectId: string | null, value: HostFolder): FolderCheck | null {
  const [answer, setAnswer] = useState<{ key: string; check: FolderCheck } | null>(null);
  const asked = useRef(false);
  const key = keyOf(value);
  useEffect(() => {
    if (!active) {
      asked.current = false;
      setAnswer(null);
      return;
    }
    const path = value.path.trim();
    const hostId = value.hostId;
    const shape = folderPathRefusal(path);
    if (shape !== null) {
      setAnswer({ key, check: { state: 'refused', message: shape } });
      return;
    }
    if (hostId === '') {
      // The host is not known here yet: nothing can be asked about it.
      setAnswer({ key, check: { state: 'deferred', reason: 'no-host', message: 'This folder is checked on that host when the tab opens.' } });
      return;
    }
    let live = true;
    const first = !asked.current;
    asked.current = true;
    const timer = setTimeout(
      () => {
        Promise.resolve()
          .then(() => (projectId === null ? checkByListing(hostId, path) : checkByProject(projectId, hostId, path)))
          .then(
            (check) => {
              if (live) setAnswer({ key, check });
            },
            (e: unknown) => {
              if (live) setAnswer({ key, check: { state: 'refused', message: `The folder could not be checked: ${ipcErrorText(e)}` } });
            },
          );
      },
      first ? 0 : CHECK_DELAY_MS,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` is the content of `value`
  }, [active, projectId, key]);
  if (!active) return null;
  return answer && answer.key === key ? answer.check : { state: 'checking' };
}

/** The check as the line under the field says it (words and a mark, never colour alone). */
export function folderCheckText(check: FolderCheck | null): string {
  if (!check) return '';
  switch (check.state) {
    case 'checking':
      return 'Checking the folder…';
    case 'ok':
      if (check.git === 'unknown') return '✓ Folder found';
      return check.git ? `✓ Folder found · git branch ${check.git.branch ?? '(detached)'}` : '✓ Folder found · not a git repository';
    case 'deferred':
      return check.message;
    case 'refused':
      return `! ${check.message}`;
  }
}

/** One answer of main's listing, as the field keeps it. */
interface Listing {
  /** Host, folder and whether dot names are listed. */
  base: string;
  /** The name the listing was narrowed by when it was asked. */
  ask: string;
  folders: FolderEntry[];
  truncated: 'entries' | 'time' | null;
  /** Why main listed nothing, when it said so. */
  refusal: string | null;
}

/** What a listing that is not whole says (words; the list itself is still usable). */
function cutShortText(truncated: 'entries' | 'time', hostName: string): string {
  return truncated === 'entries'
    ? 'More folders are here than are listed: keep typing to narrow the list.'
    : `${hostName} answered slowly: the list may not be whole.`;
}

export interface HostFolderControlProps {
  value: HostFolder;
  onChange: (next: HostFolder) => void;
  /** The hosts offered. With one, the host is stated and there is nothing to choose. */
  hosts: readonly HostChoice[];
  /** The active tab's host and folder (the first quick pick), or null. */
  tabFolder: HostFolder | null;
  /** The folders the project uses (its own folder, its tabs' folders), on any host. */
  projectFolders: readonly HostFolder[];
  /** The check of `value` ({@link useFolderCheck}), shown under the field. */
  check: FolderCheck | null;
  /** ↵ in the field with no folder chosen in the list: the dialog's main action. */
  onSubmit: () => void;
  /** True while the completion list is showing: the dialog leaves Esc to the field then. */
  listOpenRef: MutableRefObject<boolean>;
  inputRef?: RefObject<HTMLInputElement>;
  /** The DOM id of the folder field. */
  inputId?: string;
  disabled?: boolean;
}

export function HostFolderControl({
  value,
  onChange,
  hosts,
  tabFolder,
  projectFolders,
  check,
  onSubmit,
  listOpenRef,
  inputRef,
  inputId,
  disabled = false,
}: HostFolderControlProps): JSX.Element {
  const ownId = useId();
  const fieldId = inputId ?? `${ownId}-folder`;
  const listId = `${ownId}-list`;
  const checkId = `${ownId}-check`;
  const ownRef = useRef<HTMLInputElement | null>(null);
  const fieldRef = inputRef ?? ownRef;
  const hostName = hosts.find((h) => h.hostId === value.hostId)?.name ?? 'that host';
  // Whether this host's folders can be listed is main's word, kept from its last answer about the host (a path
  // refused here for its shape says nothing about the host, and neither does a check still on its way).
  const hostWord = useRef<{ hostId: string; unlistable: boolean }>({ hostId: '', unlistable: false });
  if (check && (check.state === 'ok' || check.state === 'deferred' || (check.state === 'refused' && check.reason !== undefined))) {
    hostWord.current = { hostId: value.hostId, unlistable: check.state === 'deferred' && NOT_LISTABLE.includes(check.reason) };
  }
  const listable = !(hostWord.current.hostId === value.hostId && hostWord.current.unlistable);

  // ---- Completion ----
  const [listOpen, setListOpen] = useState(false);
  const [active, setActive] = useState(0);
  /** The user moved the highlight with the arrows: ↵ then completes that folder instead of submitting. */
  const arrowed = useRef(false);
  const split = listable ? splitTyped(value.path) : null;
  const parent = split?.parent ?? null;
  const dots = split?.prefix.startsWith('.') ?? false;
  const base = parent !== null ? `${value.hostId}\n${parent}\n${dots ? '.' : ''}` : null;
  const [listing, setListing] = useState<Listing | null>(null);
  /** Whole listings, by what was asked: one serves every name typed in its folder. */
  const cache = useRef(new Map<string, Listing>());
  /** Folders whose listing was cut short: they are asked again, narrowed by the name being typed. */
  const [cut, setCut] = useState<ReadonlySet<string>>(() => new Set());
  const ask = split !== null && base !== null && cut.has(base) ? split.prefix : dots ? '.' : '';
  const askKey = base !== null ? `${base}\n${ask}` : null;
  useEffect(() => {
    if (!listOpen || parent === null || base === null || askKey === null) return;
    const known = cache.current.get(askKey);
    if (known) {
      setListing(known);
      return;
    }
    let live = true;
    const hostId = value.hostId;
    const timer = setTimeout(() => {
      Promise.resolve()
        .then(() => agentCockpit.folders.list({ hostId, path: parent, prefix: ask }))
        .then(
          (r) => {
            if (!live) return;
            if (!r.ok) {
              // A folder that cannot be listed completes nothing; the lines under the field say why.
              setListing({ base, ask, folders: [], truncated: null, refusal: r.reason === 'missing' || r.reason === 'unreadable' || r.reason === 'invalid' ? null : r.message });
              return;
            }
            const next: Listing = { base, ask, folders: r.folders, truncated: r.truncated, refusal: null };
            if (r.truncated === null) cache.current.set(askKey, next);
            else if (ask === (dots ? '.' : '')) setCut((prev) => (prev.has(base) ? prev : new Set(prev).add(base)));
            setListing(next);
          },
          () => {
            if (live) setListing({ base, ask, folders: [], truncated: null, refusal: null });
          },
        );
    }, LIST_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `askKey` is the content of everything asked
  }, [listOpen, askKey]);
  // A listing serves what is typed when it is of this folder and was narrowed by no more than is typed now.
  const shown =
    split !== null && listing !== null && listing.base === base && split.prefix.toLowerCase().includes(listing.ask.toLowerCase()) ? listing : null;
  const links = new Set(shown ? shown.folders.filter((f) => f.link).map((f) => f.name) : []);
  const options = split && shown ? narrowFolders(shown.folders.map((f) => f.name), split.prefix) : [];
  const cutShort = shown?.truncated ? cutShortText(shown.truncated, hostName) : null;
  /** What the list has to say while it shows no folder (it is then not open to say it itself). */
  const listNote = listOpen && !disabled && options.length === 0 ? (shown?.refusal ?? cutShort) : null;
  const visible = listOpen && !disabled && options.length > 0;
  listOpenRef.current = visible;
  useEffect(
    () => () => {
      listOpenRef.current = false;
    },
    [listOpenRef],
  );
  const optionsKey = options.join('\n');
  useEffect(() => {
    setActive(0);
    arrowed.current = false;
  }, [optionsKey]);
  const at = Math.min(active, Math.max(0, options.length - 1));
  const closeList = (): void => {
    setListOpen(false);
    arrowed.current = false;
  };
  const complete = (name: string): void => {
    if (!split) return;
    arrowed.current = false;
    onChange({ ...value, path: completeTo(split.parent, name) });
    setListOpen(true);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.nativeEvent.isComposing || e.metaKey || e.ctrlKey) return;
    if (e.altKey) {
      // ⌥↑: the parent folder, with its folders listed.
      if (e.key === 'ArrowUp' && !e.shiftKey) {
        e.preventDefault();
        onChange({ ...value, path: parentOfTyped(value.path) });
        setListOpen(true);
      }
      return;
    }
    switch (e.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        if (!listable) return;
        e.preventDefault();
        if (!visible) {
          setListOpen(true);
          return;
        }
        arrowed.current = true;
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setActive((at + step + options.length) % options.length);
        return;
      }
      case 'Tab': {
        // Only while the list is open (it then completes); once Esc closed it, Tab moves focus.
        const name = options[at];
        if (!visible || e.shiftKey || name === undefined) return;
        e.preventDefault();
        complete(name);
        return;
      }
      case 'Enter': {
        e.preventDefault();
        const name = options[at];
        if (visible && arrowed.current && name !== undefined) complete(name);
        else {
          closeList();
          onSubmit();
        }
        return;
      }
      case 'Escape':
        // The dialog saw this Esc first and left it to the field (`listOpenRef`).
        if (visible) {
          e.stopPropagation();
          closeList();
        }
        return;
    }
  };

  // ---- Browse ----
  const [browsing, setBrowsing] = useState(false);
  useEffect(() => {
    if (!listable) setBrowsing(false);
  }, [listable]);

  // ---- Quick picks ----
  const [recent, setRecent] = useState<{ hostId: string; folders: string[] } | null>(null);
  useEffect(() => {
    let live = true;
    const hostId = value.hostId;
    Promise.resolve()
      .then(() => agentCockpit.folders.recent(hostId))
      .then(
        (folders) => {
          if (live) setRecent({ hostId, folders });
        },
        () => {
          if (live) setRecent({ hostId, folders: [] });
        },
      );
    return () => {
      live = false;
    };
  }, [value.hostId]);
  const picks: Array<{ label: string; path: string; kind: string }> = [];
  const seen = new Set<string>();
  const offer = (label: string, path: string, kind: string): void => {
    const folder = trimFolder(path);
    if (!folder.startsWith('/') || seen.has(folder)) return;
    seen.add(folder);
    picks.push({ label, path: folder, kind });
  };
  if (tabFolder && tabFolder.hostId === value.hostId) offer('This tab', tabFolder.path, 'tab');
  for (const f of projectFolders) if (f.hostId === value.hostId) offer(folderName(f.path), f.path, 'project');
  if (recent?.hostId === value.hostId) for (const path of recent.folders.slice(0, RECENT_PICKS)) offer(folderName(path), path, 'recent');
  const fill = (path: string): void => {
    onChange({ ...value, path });
    closeList();
    fieldRef.current?.focus();
  };

  const pickHost = (hostId: string): void => {
    if (hostId === value.hostId) return;
    // A path is a path on its own host: the new host starts from a folder known there, else from an empty field.
    const known = (tabFolder?.hostId === hostId ? tabFolder.path : undefined) ?? projectFolders.find((f) => f.hostId === hostId)?.path ?? '';
    closeList();
    onChange({ hostId, path: known });
  };

  const refused = check?.state === 'refused';
  return (
    <div className="flex flex-col gap-[10px]" data-host-folder>
      <div className="flex flex-col gap-[4px]">
        <span className="text-[12px] font-medium text-fg">Host</span>
        {hosts.length > 1 ? (
          <Select
            value={value.hostId}
            onValueChange={pickHost}
            aria-label="Host"
            options={hosts.map((h) => ({ value: h.hostId, label: `${h.name} · ${hostStateWord(h.state)}` }))}
          />
        ) : (
          <div className="text-[12px] text-fg" data-host-fixed>
            {hostName}
            {hosts[0] ? <span className="text-dim"> · {hostStateWord(hosts[0].state)}</span> : null}
          </div>
        )}
      </div>
      <div className="flex flex-col gap-[4px]">
        <label htmlFor={fieldId} className="text-[12px] font-medium text-fg">
          Folder
        </label>
        <div className="relative flex gap-[6px]">
          <input
            id={fieldId}
            ref={fieldRef}
            role="combobox"
            aria-expanded={visible}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={visible ? `${listId}-${at}` : undefined}
            aria-describedby={checkId}
            aria-invalid={refused ? true : undefined}
            value={value.path}
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => {
              onChange({ ...value, path: e.target.value });
              setListOpen(true);
            }}
            onKeyDown={onKeyDown}
            onBlur={closeList}
            className="h-[28px] min-w-0 flex-1 rounded border border-control-edge bg-bg px-[8px] font-mono text-[12px] text-fg outline-none focus-ring aria-[invalid=true]:border-removed"
          />
          <Button
            size="sm"
            aria-expanded={browsing}
            disabled={disabled || !listable}
            title={listable ? 'Choose a folder from a tree' : `Folders on ${hostName} cannot be listed now: type the path`}
            onClick={() => setBrowsing((v) => !v)}
          >
            Browse…
          </Button>
          <ul
            id={listId}
            role="listbox"
            aria-label="Folders"
            hidden={!visible}
            className="absolute left-0 right-0 top-[30px] z-20 max-h-[180px] overflow-auto rounded border border-edge-strong bg-panel py-[2px] text-[12px] elevation-menu"
          >
            {visible
              ? options.map((name, i) => (
                  <li
                    key={name}
                    id={`${listId}-${i}`}
                    role="option"
                    aria-selected={i === at}
                    data-folder-option={name}
                    // The field keeps the keyboard: a press on an option must not blur it (a blur closes the list).
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => complete(name)}
                    className={cn('cursor-pointer truncate px-[8px] py-[3px] font-mono', i === at ? 'bg-elev text-fg-strong' : 'text-fg')}
                  >
                    {name}/
                    {links.has(name) ? (
                      <span className="text-dim" data-folder-link>
                        {' '}
                        (link)
                      </span>
                    ) : null}
                  </li>
                ))
              : null}
            {visible && cutShort !== null ? (
              <li role="presentation" data-folder-list-cut className="px-[8px] py-[3px] text-[11px] text-dim">
                {cutShort}
              </li>
            ) : null}
          </ul>
        </div>
        <div
          id={checkId}
          role="status"
          data-folder-check={check?.state ?? 'none'}
          className={cn('min-h-[16px] text-[12px]', refused ? 'text-removed' : 'text-dim')}
        >
          {folderCheckText(check)}
        </div>
        {listNote !== null ? (
          <div className="text-[11px] text-dim" data-folder-list-note>
            {listNote}
          </div>
        ) : null}
        {picks.length > 0 ? (
          <div role="group" aria-label="Quick picks" className="flex flex-wrap items-center gap-[4px]" data-quick-picks>
            <span className="text-[11px] text-dim">Fill with</span>
            {picks.map((p) => (
              <button
                key={p.path}
                type="button"
                disabled={disabled}
                title={p.kind === 'recent' ? `Recent: ${p.path}` : p.path}
                data-quick-pick={p.kind}
                onClick={() => fill(p.path)}
                className="max-w-[180px] truncate rounded border border-control-edge px-[6px] py-[1px] text-[11px] text-dim hover:text-fg focus-ring"
              >
                {p.label}
              </button>
            ))}
          </div>
        ) : null}
        {browsing && listable ? (
          <DirectoryTree key={value.hostId} hostId={value.hostId} value={trimFolder(value.path)} onChange={(dir) => onChange({ ...value, path: dir })} />
        ) : null}
      </div>
    </div>
  );
}
