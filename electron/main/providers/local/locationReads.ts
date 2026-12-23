/**
 * The local read surface of ONE location: a directory root on this computer, read with the existing `./reads.ts`
 * primitives (each takes its root). `LocalProvider` delegates every read to one rooted at its project's `rootPath`,
 * so a project-addressed read behaves exactly as before; a location-addressed read (`electron/main/locations/`)
 * builds one at the location's root. Moved verbatim from `./index.ts`.
 */
import { join, isAbsolute } from 'node:path';
import type {
  BeadsComment,
  BeadsCreateInput,
  BeadsIssue,
  BeadsTaskGraph,
  BranchPoint,
  Changeset,
  WorktreeRecord,
} from '@shared/ipc/channels';
import { beadsArgs, parseComments, parseCreatedId, runBr } from '../../beads/runner';
import type {
  DiffBundle,
  DirEntry,
  FileBytesOptions,
  FileBytesResult,
  FileReadOptions,
  FileReadResult,
  ResolvedPath,
  ResolvePathOptions,
  StatResult,
} from '../types';
import {
  localChangeset,
  localDetectBeads,
  localFileDiff,
  localGetTask,
  resolveBeadsBase,
  localListDir,
  localListWorktrees,
  localReadFile,
  localResolvePath,
  localStat,
  localTaskGraph,
} from './reads';
import { localReadFileBytes } from './readFileBytes';
import { localExportFile } from './export';
import { resolveBranchPoint as gitResolveBranchPoint } from '../../git/branchPoint';
import type { LocationReads } from '../../locations/types';

export class LocalLocationReads implements LocationReads {
  constructor(private readonly rootPath: string) {}

  private resolve(path: string): string {
    return isAbsolute(path) ? path : join(this.rootPath, path);
  }

  // Git (read-only)
  listWorktrees(): Promise<WorktreeRecord[]> {
    return localListWorktrees(this.rootPath);
  }
  getChangeset(worktreePath: string, baseline?: string): Promise<Changeset> {
    return localChangeset(worktreePath || this.rootPath, baseline);
  }
  getFileDiff(worktreePath: string, filePath: string, baseline?: string): Promise<string> {
    return localFileDiff(worktreePath || this.rootPath, filePath, baseline);
  }
  async getDiffBundle(
    worktreePath: string,
    filePath: string,
    baseline?: string,
  ): Promise<DiffBundle> {
    // Local reads are free, so just compose the existing primitives behind the
    // shared one-call contract (the bundle exists to save round trips on remote).
    const cwd = worktreePath || this.rootPath;
    const [patch, newR, oldR] = await Promise.all([
      localFileDiff(cwd, filePath, baseline),
      // Read both sides from the worktree (not the fixed project root) so a linked
      // worktree's content is highlighted — matching remote, which already reads
      // the new side from the worktree.
      localReadFile(this.rootPath, filePath, { worktreePath: cwd }),
      // No explicit baseline means "compare against HEAD" (the default diff
      // target), not "there is no old side" — read at the literal 'HEAD' ref so
      // the default view resolves old content the same way an explicit
      // baseline would. A genuinely new file still resolves to null: getFile's
      // ref branch catches a failed `git cat-file` (path absent at that ref)
      // and returns content: null, so "no history at this ref" and "no
      // baseline supplied" stay correctly distinct.
      localReadFile(this.rootPath, filePath, { ref: baseline || 'HEAD', worktreePath: cwd }),
    ]);
    const usable = (r: FileReadResult | null): string | null =>
      r && !r.truncated && !r.isBinary ? r.content : null;
    return { patch, newContent: usable(newR), oldContent: usable(oldR) };
  }
  resolveBranchPoint(worktreePath: string): Promise<BranchPoint | null> {
    return gitResolveBranchPoint(worktreePath || this.rootPath);
  }

  // Filesystem (read-only)
  readFile(path: string, opts?: FileReadOptions): Promise<FileReadResult> {
    return localReadFile(this.rootPath, path, opts);
  }
  async stat(path: string): Promise<StatResult> {
    return localStat(this.resolve(path));
  }
  async listDir(dirPath: string, worktreePath?: string): Promise<DirEntry[]> {
    return localListDir(this.rootPath, dirPath, worktreePath);
  }
  async resolvePath(input: string, opts?: ResolvePathOptions): Promise<ResolvedPath> {
    return localResolvePath(this.rootPath, input, opts);
  }
  async readFileBytes(path: string, opts?: FileBytesOptions): Promise<FileBytesResult> {
    return localReadFileBytes(this.rootPath, path, opts);
  }

  // Filesystem (bounded export — the one write, OUT of the repo only)
  async exportFile(
    path: string,
    destAbsPath: string,
    opts?: { worktreePath?: string },
  ): Promise<void> {
    return localExportFile(this.rootPath, path, destAbsPath, opts);
  }

  // Beads (read-only)
  async detectBeads(base?: string): Promise<boolean> {
    return localDetectBeads(this.rootPath, base);
  }
  async getTaskGraph(base?: string): Promise<BeadsTaskGraph> {
    return localTaskGraph(this.rootPath, base);
  }
  async getTask(issueId: string, base?: string): Promise<BeadsIssue | null> {
    return localGetTask(this.rootPath, issueId, base);
  }

  // Beads (write — via the `br` CLI in the project root, or `base`; argv only, no shell).
  async beadsClose(issueId: string, reason?: string, base?: string): Promise<void> {
    runBr(resolveBeadsBase(this.rootPath, base), beadsArgs.close(issueId, reason));
  }
  async beadsReopen(issueId: string, base?: string): Promise<void> {
    runBr(resolveBeadsBase(this.rootPath, base), beadsArgs.reopen(issueId));
  }
  async beadsComment(issueId: string, message: string, base?: string): Promise<void> {
    runBr(resolveBeadsBase(this.rootPath, base), beadsArgs.comment(issueId, message));
  }
  async beadsCreate(input: BeadsCreateInput, base?: string): Promise<string | null> {
    return parseCreatedId(runBr(resolveBeadsBase(this.rootPath, base), beadsArgs.create(input)));
  }
  async beadsListComments(issueId: string, base?: string): Promise<BeadsComment[]> {
    return parseComments(runBr(resolveBeadsBase(this.rootPath, base), beadsArgs.listComments(issueId)));
  }
}
