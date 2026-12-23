import { useEffect, useState } from 'react';
import { agentCockpit } from '../providerClient';
import { Spinner } from '../ui';
import { ChevronDownIcon, ChevronIcon } from '../ui/icons';

const INDENT = 14;
const HIDDEN = new Set(['.git', 'node_modules']);

/** Path segments of an absolute path: '/a/b' -> ['a', 'b']. */
const segments = (p: string): string[] => p.split('/').filter(Boolean);
const join = (parts: string[]): string => `/${parts.join('/')}`;

/**
 * A directory tree of the project's host (this machine or the remote one), listed lazily from `/`,
 * that picks a directory for a session. The branch holding the chosen directory is open.
 */
export function DirectoryTree({
  projectId,
  value,
  onChange,
}: {
  projectId: string;
  value: string;
  onChange: (dir: string) => void;
}): JSX.Element {
  return (
    <div
      role="tree"
      aria-label="Directory"
      data-directory-tree
      className="mt-2 max-h-48 overflow-auto rounded border border-edge bg-bg py-1 text-xs"
    >
      <Node projectId={projectId} path="/" name="/" depth={0} value={value} onChange={onChange} />
    </div>
  );
}

function Node({
  projectId,
  path,
  name,
  depth,
  value,
  onChange,
}: {
  projectId: string;
  path: string;
  name: string;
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
  const [children, setChildren] = useState<string[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!open || children !== null) return;
    let live = true;
    // Relative to `/` as the base, like the Explorer's root browse.
    const rel = path === '/' ? '' : path.slice(1);
    agentCockpit.provider.listDir(rel, '/', projectId).then(
      (entries) => {
        if (live) setChildren(entries.filter((e) => e.isDir && !HIDDEN.has(e.name)).map((e) => e.name));
      },
      () => {
        if (live) {
          setChildren([]);
          setFailed(true);
        }
      },
    );
    return () => {
      live = false;
    };
  }, [open, children, path, projectId]);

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
      </div>
      {open ? (
        children === null ? (
          <div className="flex items-center gap-1 py-0.5 text-dim" style={{ paddingLeft: (depth + 1) * INDENT + 6 }}>
            <Spinner /> loading…
          </div>
        ) : failed ? (
          <div className="py-0.5 text-dim" style={{ paddingLeft: (depth + 1) * INDENT + 6 }}>
            cannot list this directory
          </div>
        ) : (
          <div role="group">
            {children.map((c) => (
              <Node
                key={c}
                projectId={projectId}
                path={join([...here, c])}
                name={c}
                depth={depth + 1}
                value={value}
                onChange={onChange}
              />
            ))}
          </div>
        )
      ) : null}
    </div>
  );
}
