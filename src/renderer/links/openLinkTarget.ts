import { agentCockpit } from '../providerClient';
import { useContentSelection, type ContentSelection } from '../content/selectionStore';
import { isTooBroadDirectory } from '@shared/paths/directoryFloor';
import { useExplorerStore } from '../explorer/explorerStore';
import { useProjectsStore } from '../providerClient/projectsStore';
import { homeWorktreeOf } from '../worktree/worktreeStore';
import { homeKeyOf } from '../workspace/navigationStore';

import { deepestRoot, hasScheme, normalizeAbsolute, relativeInside, stripLineSuffix } from './pathContainment';

/** Links resolve at the project's home (its root and worktrees); a revealed path expands the home's tree. */
function revealAtHome(projectId: string, relPath: string): void {
  const key = homeKeyOf(projectId);
  if (key) useExplorerStore.getState().reveal(key, relPath);
}

export interface LinkContext {
  /** Active project the link belongs to; null disables local-path routing. */
  projectId: string | null;
  /** Directory a relative link is resolved against (the viewed file's dir for
   *  markdown, the pane cwd for a terminal). Omitted → project root. */
  base?: string;
  /**
   * The link comes from untrusted text (agent output). Then: a `#L12`/`:12`
   * suffix and any fragment are dropped, a percent-encoded path is decoded, a
   * scheme other than `file:` is refused, and only a target inside the project
   * root, a listed worktree of the project, or `sessionDir` is opened (checked
   * before the existence result is used, so an outside path is refused whether
   * or not it exists). A file opens as a `file` selection relative to the deepest
   * containing worktree, as the Explorer and `cockpit open` build it; a file
   * only inside `sessionDir` opens as an `external-file` (its absolute path).
   */
  confine?: boolean;
  /**
   * With `confine`: the directory the agent session runs in (absolute, on the
   * project's host). Paths inside it open too, unless it is too broad to trust
   * (`/`, the user's home directory on a local project, or an ancestor of the
   * project root: `isTooBroadDirectory`), in which case only the project root
   * and worktrees count. Set `base` to it as well so relative links resolve
   * against it.
   */
  sessionDir?: string;
  /** Told what the click did (the agent pane shows a notice for `missing`/`refused`). */
  onOutcome?: (outcome: LinkOutcome) => void;
}

/** What a routed link did. */
export type LinkOutcome =
  | { kind: 'web' }
  | { kind: 'opened'; projectId: string; selection: ContentSelection }
  | { kind: 'revealed-dir' }
  | { kind: 'missing'; target: string }
  | { kind: 'refused'; target: string; reason: 'outside-project' | 'scheme' }
  | { kind: 'unavailable' };

/** True for web schemes routed straight to the OS browser. */
function isWebUrl(input: string): boolean {
  return /^(https?:|mailto:)/i.test(input);
}

/**
 * The single renderer authority for what a clicked link does — shared by
 * markdown anchors (TaskDetail, content view, agent transcript) and terminal OSC 8 links.
 *
 *  - web URL (http/https/mailto) → OS browser via `window.open` (Electron's
 *    setWindowOpenHandler forwards it to shell.openExternal);
 *  - in-project file → select it in the content panel AND reveal it in the
 *    Explorer;
 *  - out-of-project file → show it in the content panel only (no Explorer);
 *  - directory inside the project → reveal/expand it in the Explorer;
 *  - non-existent local path → no-op (terminal output may print stale paths).
 *
 * With `confine` (agent output) a local path opens only inside the project root,
 * a listed worktree, or the session's own directory when it clears the floor;
 * anything else is refused (see `LinkContext.confine` and `sessionDir`).
 *
 * The renderer never stats the filesystem itself: the provider's `resolvePath`
 * resolves + validates + classifies on the correct host (local or remote).
 */
export async function openLinkTarget(input: string, ctx: LinkContext): Promise<LinkOutcome> {
  const outcome = await route(input, ctx);
  ctx.onOutcome?.(outcome);
  return outcome;
}

/** The local-path text of an untrusted link: suffix and fragment dropped, percent-decoded unless a file URL. */
function confinedTarget(target: string): string {
  const stripped = stripLineSuffix(target);
  if (/^file:/i.test(stripped)) return stripped; // the provider decodes a file URL itself
  try {
    return decodeURIComponent(stripped);
  } catch {
    return stripped;
  }
}

async function route(input: string, ctx: LinkContext): Promise<LinkOutcome> {
  let target = input.trim();
  if (target === '') return { kind: 'unavailable' };

  if (isWebUrl(target)) {
    window.open(target, '_blank', 'noopener,noreferrer');
    return { kind: 'web' };
  }

  const { projectId } = ctx;
  if (projectId == null) return { kind: 'unavailable' };

  if (ctx.confine) {
    target = confinedTarget(target);
    if (target === '') return { kind: 'unavailable' };
    if (hasScheme(target) && !/^file:/i.test(target)) return { kind: 'refused', target, reason: 'scheme' };
  }

  let resolved;
  try {
    resolved = await agentCockpit.provider.resolvePath(
      target,
      ctx.base !== undefined ? { base: ctx.base } : undefined,
      projectId,
    );
  } catch {
    // Provider unavailable (e.g. session disconnected) — nothing to open.
    return { kind: 'unavailable' };
  }

  if (ctx.confine) return openConfined(projectId, target, resolved, ctx.sessionDir);

  if (!resolved.exists) return { kind: 'missing', target }; // a printed-but-missing path is a no-op

  if (resolved.isDir) {
    if (resolved.insideProject && resolved.relPath) {
      revealAtHome(projectId, resolved.relPath);
    }
    return { kind: 'revealed-dir' };
  }

  if (resolved.insideProject && resolved.relPath) {
    // No `baseline` here: this is a plain file open, not a diff-target
    // selection, and there's no UI to pick a different ref for it. Leaving
    // it unset means Raw/Rendered show the file's actual working-tree bytes
    // (never a git-ref read) — Diff mode still compares against HEAD by
    // default via `getDiffBundle`'s own `baseline || 'HEAD'` fallback.
    // Hardcoding 'HEAD' here used to force RawFile into a `gitRef: 'HEAD'`
    // read for EVERY link-opened file, including ones that only exist in
    // the working tree — `git cat-file blob HEAD:<path>` then fails with
    // "exists on disk, but not in 'HEAD'" and the file falsely renders as
    // not found instead of showing its real content.
    const selection: ContentSelection = { path: resolved.relPath, worktreePath: '', kind: 'file' };
    useContentSelection.getState().select(projectId, selection);
    revealAtHome(projectId, resolved.relPath);
    return { kind: 'opened', projectId, selection };
  }
  const selection: ContentSelection = { path: resolved.absPath, worktreePath: '', kind: 'external-file' };
  useContentSelection.getState().select(projectId, selection);
  return { kind: 'opened', projectId, selection };
}

/**
 * The session directory as an allowed root, or null when there is none or it is too broad to trust. The floor
 * is the one `SessionManager.setActiveWorktree` applies (`isTooBroadDirectory`), with the same inputs: the
 * project's root on its host and, for a local project, this machine's home (a remote host's home is not known,
 * as there). Fails closed: an unknown project or an unreadable home gives no session root.
 */
async function sessionRoot(projectId: string, dir: string | undefined): Promise<string | null> {
  if (!dir) return null;
  const project = useProjectsStore.getState().projects.find((p) => p.id === projectId);
  if (!project) return null;
  const conn = project.connection;
  let home: string | null = null;
  if (conn.kind === 'local') {
    try {
      home = await agentCockpit.homeDir();
    } catch {
      return null;
    }
    if (typeof home !== 'string' || !home.startsWith('/')) return null;
  }
  const root = conn.kind === 'local' ? conn.rootPath : conn.remotePath;
  return isTooBroadDirectory(dir, root, home) ? null : normalizeAbsolute(dir);
}

/**
 * An untrusted link: open only inside the project root, a listed worktree, or the session's own directory
 * (`sessionRoot`). Containment is decided on the resolved absolute path BEFORE existence, never by the renderer
 * reading anything.
 */
function openConfined(
  projectId: string,
  target: string,
  resolved: Awaited<ReturnType<typeof agentCockpit.provider.resolvePath>>,
  sessionDir: string | undefined,
): LinkOutcome | Promise<LinkOutcome> {
  const worktrees = (homeWorktreeOf(projectId)?.worktrees ?? []).map((w) => w.path);
  const inWorktree = deepestRoot(worktrees, resolved.absPath);
  const inRoot = resolved.insideProject && resolved.relPath !== null;
  if (!inWorktree && !inRoot) return openInSessionDir(projectId, target, resolved, sessionDir);
  if (!resolved.exists) return { kind: 'missing', target };
  if (resolved.isDir) {
    if (inRoot) revealAtHome(projectId, resolved.relPath!);
    return { kind: 'revealed-dir' };
  }
  // No `baseline`: a plain file open (see the in-project branch above).
  const selection: ContentSelection = inWorktree
    ? { path: inWorktree.rel, worktreePath: inWorktree.root, kind: 'file' }
    : { path: resolved.relPath!, worktreePath: '', kind: 'file' };
  useContentSelection.getState().select(projectId, selection);
  if (inRoot) revealAtHome(projectId, resolved.relPath!);
  return { kind: 'opened', projectId, selection };
}

/** Outside the project and its worktrees: opens as an external file only inside the session's own directory. */
async function openInSessionDir(
  projectId: string,
  target: string,
  resolved: Awaited<ReturnType<typeof agentCockpit.provider.resolvePath>>,
  sessionDir: string | undefined,
): Promise<LinkOutcome> {
  const root = await sessionRoot(projectId, sessionDir);
  const abs = normalizeAbsolute(resolved.absPath);
  const inside = root !== null && resolved.absPath.startsWith('/') && (abs === root || relativeInside(root, abs) !== null);
  if (!inside) return { kind: 'refused', target, reason: 'outside-project' };
  if (!resolved.exists) return { kind: 'missing', target };
  if (resolved.isDir) return { kind: 'revealed-dir' };
  // Not in the project: no Explorer reveal and no git baseline, the shape a trusted out-of-project link opens as.
  const selection: ContentSelection = { path: abs, worktreePath: '', kind: 'external-file' };
  useContentSelection.getState().select(projectId, selection);
  return { kind: 'opened', projectId, selection };
}
