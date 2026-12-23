/**
 * Reads of a location's panel data (step 4, P4.3): one call per read, addressed by the {@link ReadTarget} of the
 * location key (`readTargetOf`): a project's home through that project, anything else by `{hostId, root}`. Every
 * call is explicitly addressed; none resolves through the ambient active project.
 */
import type { BeadsComment, BeadsCreateInput, BeadsTaskGraph, BranchPoint, Changeset, WorktreeRecord } from '@shared/ipc/channels';
import type { DirEntry, DiffBundle, FileBytesOptions, FileBytesResult, FileReadOptions, FileReadResult, ResolvedPath, ResolvePathOptions } from '@shared/providers/types';
import { agentCockpit } from '@renderer/providerClient';
import type { ReadTarget } from '@renderer/workspace/navigationStore';

export type { ReadTarget };

export const locationReads = {
  listWorktrees(t: ReadTarget): Promise<WorktreeRecord[]> {
    return t.kind === 'project'
      ? agentCockpit.provider.listWorktrees(t.projectId)
      : agentCockpit.location.listWorktrees(t.location);
  },
  getChangeset(t: ReadTarget, worktreePath: string, baseline: string | undefined): Promise<Changeset> {
    return t.kind === 'project'
      ? agentCockpit.provider.getChangeset(worktreePath, baseline, t.projectId)
      : agentCockpit.location.getChangeset(t.location, worktreePath, baseline);
  },
  resolveBranchPoint(t: ReadTarget, worktreePath: string): Promise<BranchPoint | null> {
    return t.kind === 'project'
      ? agentCockpit.provider.resolveBranchPoint(worktreePath, t.projectId)
      : agentCockpit.location.resolveBranchPoint(t.location, worktreePath);
  },
  getDiffBundle(t: ReadTarget, worktreePath: string, filePath: string, baseline?: string): Promise<DiffBundle> {
    return t.kind === 'project'
      ? agentCockpit.provider.getDiffBundle(worktreePath, filePath, baseline, t.projectId)
      : agentCockpit.location.getDiffBundle(t.location, worktreePath, filePath, baseline);
  },
  readFile(t: ReadTarget, path: string, opts?: FileReadOptions): Promise<FileReadResult> {
    return t.kind === 'project'
      ? agentCockpit.provider.readFile(path, opts, t.projectId)
      : agentCockpit.location.readFile(t.location, path, opts);
  },
  readFileBytes(t: ReadTarget, path: string, opts?: FileBytesOptions): Promise<FileBytesResult> {
    return t.kind === 'project'
      ? agentCockpit.provider.readFileBytes(path, opts, t.projectId)
      : agentCockpit.location.readFileBytes(t.location, path, opts);
  },
  listDir(t: ReadTarget, dirPath: string, worktreePath?: string): Promise<DirEntry[]> {
    return t.kind === 'project'
      ? agentCockpit.provider.listDir(dirPath, worktreePath, t.projectId)
      : agentCockpit.location.listDir(t.location, dirPath, worktreePath);
  },
  resolvePath(t: ReadTarget, input: string, opts?: ResolvePathOptions): Promise<ResolvedPath> {
    return t.kind === 'project'
      ? agentCockpit.provider.resolvePath(input, opts, t.projectId)
      : agentCockpit.location.resolvePath(t.location, input, opts);
  },
  detectBeads(t: ReadTarget, base: string | undefined): Promise<boolean> {
    return t.kind === 'project'
      ? agentCockpit.provider.detectBeads(t.projectId, base)
      : agentCockpit.location.detectBeads(t.location, base);
  },
  getTaskGraph(t: ReadTarget, base: string | undefined): Promise<BeadsTaskGraph> {
    return t.kind === 'project'
      ? agentCockpit.provider.getTaskGraph(t.projectId, base)
      : agentCockpit.location.getTaskGraph(t.location, base);
  },
  beadsClose(t: ReadTarget, issueId: string, reason: string | undefined, base: string | undefined): Promise<void> {
    return t.kind === 'project'
      ? agentCockpit.provider.beadsClose(issueId, reason, t.projectId, base)
      : agentCockpit.location.beadsClose(t.location, issueId, reason, base);
  },
  beadsReopen(t: ReadTarget, issueId: string, base: string | undefined): Promise<void> {
    return t.kind === 'project'
      ? agentCockpit.provider.beadsReopen(issueId, t.projectId, base)
      : agentCockpit.location.beadsReopen(t.location, issueId, base);
  },
  beadsComment(t: ReadTarget, issueId: string, message: string, base: string | undefined): Promise<void> {
    return t.kind === 'project'
      ? agentCockpit.provider.beadsComment(issueId, message, t.projectId, base)
      : agentCockpit.location.beadsComment(t.location, issueId, message, base);
  },
  beadsCreate(t: ReadTarget, input: BeadsCreateInput, base: string | undefined): Promise<string | null> {
    return t.kind === 'project'
      ? agentCockpit.provider.beadsCreate(input, t.projectId, base)
      : agentCockpit.location.beadsCreate(t.location, input, base);
  },
  beadsListComments(t: ReadTarget, issueId: string, base: string | undefined): Promise<BeadsComment[]> {
    return t.kind === 'project'
      ? agentCockpit.provider.beadsListComments(issueId, t.projectId, base)
      : agentCockpit.location.beadsListComments(t.location, issueId, base);
  },
  saveAs(t: ReadTarget, path: string, opts: { worktreePath?: string; suggestedName?: string }): Promise<string | null> {
    return t.kind === 'project'
      ? agentCockpit.files.saveAs(path, { ...opts, projectId: t.projectId })
      : agentCockpit.location.saveAs(t.location, path, opts);
  },
};
