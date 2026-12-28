import type { ResolvedPath } from '@shared/providers/types';
import { agentCockpit } from '../providerClient';
import { useContentSelection, type ContentSelection } from '../content/selectionStore';
import { useExplorerStore } from '../explorer/explorerStore';
import { homeWorktreeOf } from '../worktree/worktreeStore';
import { homeKeyOf } from '../workspace/navigationStore';

import { deepestRoot, hasScheme, normalizeAbsolute, stripLineSuffix } from './pathContainment';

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
   * suffix and any fragment are dropped, a percent-encoded path is decoded, and
   * a scheme other than `file:` is refused. There is no containment rule: a
   * click only asks the Content panel to show a file, and the user works across
   * projects. What it shows is decided at the read: the provider's file reads
   * refuse anything that is not a regular file (a device, pipe, socket or
   * directory), so a link to `/dev/zero` is a message, never a hang. A file inside a listed
   * worktree opens as a `file` selection relative to its deepest worktree, as the
   * Explorer and `cockpit open` build it; one inside the project root opens as a
   * `file` selection and is revealed in the Explorer; any other existing file
   * opens as an `external-file` (its absolute path, no Explorer reveal).
   */
  confine?: boolean;
  /** Told what the click did (the agent pane shows a notice for `missing`/`refused`). */
  onOutcome?: (outcome: LinkOutcome) => void;
}

/** What a routed link did. */
export type LinkOutcome =
  | { kind: 'web' }
  | { kind: 'opened'; projectId: string; selection: ContentSelection }
  | { kind: 'revealed-dir' }
  | { kind: 'missing'; target: string }
  | { kind: 'refused'; target: string; reason: 'scheme' }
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
 * With `confine` (agent output) the text is cleaned first and a scheme other than
 * `file:` is refused (see `LinkContext.confine`); a path is not refused for lying
 * outside the project.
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

/**
 * What a link names before anything is resolved: a web address, a path to resolve on the project's host, or nothing
 * to act on (no text, no project, a refused scheme). The one place the click and the copy agree on the link's text.
 */
export type ClassifiedLink =
  | { kind: 'web'; url: string }
  | { kind: 'path'; projectId: string; target: string }
  | { kind: 'none'; outcome: LinkOutcome };

/** Classify a link the way a click routes it (synchronous: no read). */
export function classifyLink(input: string, ctx: LinkContext): ClassifiedLink {
  let target = input.trim();
  if (target === '') return { kind: 'none', outcome: { kind: 'unavailable' } };
  if (isWebUrl(target)) return { kind: 'web', url: target };
  const { projectId } = ctx;
  if (projectId == null) return { kind: 'none', outcome: { kind: 'unavailable' } };
  if (ctx.confine) {
    target = confinedTarget(target);
    if (target === '') return { kind: 'none', outcome: { kind: 'unavailable' } };
    if (hasScheme(target) && !/^file:/i.test(target)) {
      return { kind: 'none', outcome: { kind: 'refused', target, reason: 'scheme' } };
    }
  }
  return { kind: 'path', projectId, target };
}

/** The provider's resolution of a classified path (on the project folder's host), or null when it cannot answer. */
async function resolveClassified(
  link: Extract<ClassifiedLink, { kind: 'path' }>,
  ctx: LinkContext,
): Promise<ResolvedPath | null> {
  try {
    return await agentCockpit.provider.resolvePath(
      link.target,
      ctx.base !== undefined ? { base: ctx.base } : undefined,
      link.projectId,
    );
  } catch {
    // Provider unavailable (e.g. session disconnected) — nothing to open.
    return null;
  }
}

/** What "Copy path" of a link copies: the absolute path a click resolves it to, on the project folder's host. */
export type LinkPath =
  | { kind: 'web'; url: string }
  | { kind: 'path'; path: string; exists: boolean; isDir: boolean }
  | { kind: 'none'; outcome: LinkOutcome };

/**
 * Resolve a link's absolute path exactly as a click would (same classification, same `resolvePath` call, same
 * base), without opening anything and without telling `onOutcome`. A remote project's path is the path on its host.
 * A path that does not exist still has a path: the click would do nothing with it, a copy still copies it.
 */
export async function linkPathFor(input: string, ctx: LinkContext): Promise<LinkPath> {
  const link = classifyLink(input, ctx);
  if (link.kind !== 'path') return link;
  const resolved = await resolveClassified(link, ctx);
  if (!resolved) return { kind: 'none', outcome: { kind: 'unavailable' } };
  return { kind: 'path', path: normalizeAbsolute(resolved.absPath), exists: resolved.exists, isDir: resolved.isDir };
}

async function route(input: string, ctx: LinkContext): Promise<LinkOutcome> {
  const link = classifyLink(input, ctx);
  if (link.kind === 'none') return link.outcome;
  if (link.kind === 'web') {
    window.open(link.url, '_blank', 'noopener,noreferrer');
    return { kind: 'web' };
  }
  const { projectId, target } = link;
  const resolved = await resolveClassified(link, ctx);
  if (!resolved) return { kind: 'unavailable' };

  if (ctx.confine) return openConfined(projectId, target, resolved);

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
 * An untrusted link: a file in a listed worktree opens relative to it, one in the project root as a project
 * file, and any other existing file as an external file. Nothing is refused for its place; the renderer never
 * reads anything itself.
 */
function openConfined(
  projectId: string,
  target: string,
  resolved: ResolvedPath,
): LinkOutcome {
  const worktrees = (homeWorktreeOf(projectId)?.worktrees ?? []).map((w) => w.path);
  const inWorktree = deepestRoot(worktrees, resolved.absPath);
  const inRoot = resolved.insideProject && resolved.relPath !== null;
  if (!resolved.exists) return { kind: 'missing', target };
  if (resolved.isDir) {
    if (inRoot) revealAtHome(projectId, resolved.relPath!);
    return { kind: 'revealed-dir' };
  }
  // No `baseline`: a plain file open (see the in-project branch above).
  const selection: ContentSelection = inWorktree
    ? { path: inWorktree.rel, worktreePath: inWorktree.root, kind: 'file' }
    : inRoot
      ? { path: resolved.relPath!, worktreePath: '', kind: 'file' }
      : // Not in the project: no Explorer reveal and no git baseline, the shape a trusted out-of-project link opens as.
        { path: normalizeAbsolute(resolved.absPath), worktreePath: '', kind: 'external-file' };
  useContentSelection.getState().select(projectId, selection);
  if (inRoot) revealAtHome(projectId, resolved.relPath!);
  return { kind: 'opened', projectId, selection };
}
