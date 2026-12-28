import { useEffect, useState } from 'react';
import type { FolderEntry } from '@shared/folders';
import { agentCockpit } from '../providerClient';
import { Spinner } from '../ui';
import { ChevronDownIcon, ChevronIcon } from '../ui/icons';

const INDENT = 14;
const HIDDEN = new Set(['node_modules']);

/** Path segments of an absolute path: '/a/b' -> ['a', 'b']. */
const segments = (p: string): string[] => p.split('/').filter(Boolean);
const join = (parts: string[]): string => `/${parts.join('/')}`;

/**
 * A folder tree of one host (this computer or a listed host something is connected to), listed lazily from `/`
 * through main's bounded folder listing (`folders:list`: folder names only, never a file; dot folders are not
 * shown). It picks a folder and starts nothing. The branch holding the chosen folder is open. A link to a folder is
 * marked; a listing that was cut short, or one main refused, says so under its folder.
 */
export function DirectoryTree({
  hostId,
  value,
  onChange,
}: {
  /** `local`, or an `agent_cockpit_hosts` id. */
  hostId: string;
  value: string;
  onChange: (dir: string) => void;
}): JSX.Element {
  return (
    <div
      role="tree"
      aria-label="Folders"
      data-directory-tree
      className="mt-2 max-h-48 overflow-auto rounded border border-edge bg-bg py-1 text-xs"
    >
      <Node hostId={hostId} path="/" name="/" link={false} depth={0} value={value} onChange={onChange} />
    </div>
  );
}

function Node({
  hostId,
  path,
  name,
  link,
  depth,
  value,
  onChange,
}: {
  hostId: string;
  path: string;
  name: string;
  link: boolean;
  depth: number;
  value: string;
  onChange: (dir: string) => void;
}): JSX.Element {
  const chosen = value.trim().replace(/\/+$/, '') || '/';
  const here = path === '/' ? [] : segments(path);
  const want = segments(chosen);
  const onPath = here.length <= want.length && here.every((s, i) => want[i] === s);
  // Open by default along the chosen path; a click toggles after that.
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? onPath;
  const [children, setChildren] = useState<FolderEntry[] | null>(null);
  /** Why nothing is listed here, or that the list is not whole. */
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    if (!open || children !== null) return;
    let live = true;
    Promise.resolve()
      .then(() => agentCockpit.folders.list({ hostId, path }))
      .then(
        (r) => {
          if (!live) return;
          if (!r.ok) {
            setChildren([]);
            setNote(r.message);
            return;
          }
          setChildren(r.folders.filter((f) => !HIDDEN.has(f.name)));
          setNote(
            r.truncated === 'entries'
              ? 'More folders are here than are listed: type the name in the field.'
              : r.truncated === 'time'
                ? 'The host answered slowly: this list may not be whole.'
                : null,
          );
        },
        () => {
          if (!live) return;
          setChildren([]);
          setNote('This folder cannot be listed.');
        },
      );
    return () => {
      live = false;
    };
  }, [open, children, path, hostId]);

  const selected = path === chosen;
  return (
    <div role="none">
      <div
        role="treeitem"
        aria-expanded={open}
        aria-selected={selected}
        data-directory-node={path}
        className={`flex cursor-pointer items-center gap-1 py-0.5 pr-2 hover:bg-hover ${selected ? 'bg-selected text-fg' : 'text-dim'}`}
        style={{ paddingLeft: depth * INDENT + 6 }}
        onClick={() => {
          onChange(path);
          setToggled(!open || !selected ? true : false);
        }}
      >
        <button
          type="button"
          tabIndex={-1}
          aria-label={open ? 'Collapse' : 'Expand'}
          className="w-3 shrink-0 text-left"
          onClick={(e) => {
            e.stopPropagation();
            setToggled(!open);
          }}
        >
          {open ? <ChevronDownIcon size={12} /> : <ChevronIcon size={12} />}
        </button>
        <span className="min-w-0 truncate font-mono">{name}</span>
        {link ? (
          <span className="shrink-0 text-dim" data-directory-link>
            (link)
          </span>
        ) : null}
      </div>
      {open ? (
        children === null ? (
          <div className="flex items-center gap-1 py-0.5 text-dim" style={{ paddingLeft: (depth + 1) * INDENT + 6 }}>
            <Spinner /> loading…
          </div>
        ) : (
          <div role="group">
            {children.map((c) => (
              <Node
                key={c.name}
                hostId={hostId}
                path={join([...here, c.name])}
                name={c.name}
                link={c.link}
                depth={depth + 1}
                value={value}
                onChange={onChange}
              />
            ))}
            {note !== null ? (
              <div className="py-0.5 text-dim" data-directory-note style={{ paddingLeft: (depth + 1) * INDENT + 6 }}>
                {note}
              </div>
            ) : null}
          </div>
        )
      ) : null}
    </div>
  );
}
