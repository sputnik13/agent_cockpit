/**
 * The remote read surface of ONE location: a directory root on a remote host, read through the host's helper RPC
 * (every helper method takes an absolute base per request; spike 0 "helper root per request", GO by inspection) and,
 * for the two byte-exact reads, over SFTP (`readFileBytes` without a ref, `exportFile`).
 *
 * `RemoteProvider` delegates every read to one of these rooted at the project's `remotePath`, with its own phase-gated
 * RPC and its own transport, so a project-addressed read behaves exactly as before. A location-addressed read
 * (`electron/main/locations/`) builds one over the HOST's RPC with no transport: SFTP rides a project's own transport
 * (the host's is private to `HostConnection`), so those two reads refuse with `LocationReadUnsupportedError` there.
 *
 * Moved verbatim from `./index.ts` (which re-exports the pure helpers); behaviour is unchanged.
 */
import { posix } from 'node:path';
import type {
  BeadsComment,
  BeadsCreateInput,
  BeadsDep,
  BeadsIssue,
  BeadsTaskGraph,
  BranchPoint,
  Changeset,
  FileChange,
  FileChangeStatus,
  WorktreeRecord,
} from '@shared/ipc/channels';
import type {
  DirEntry,
  DiffBundle,
  FileBytesOptions,
  FileBytesResult,
  FileBytesUnavailableReason,
  FileReadOptions,
  FileReadResult,
  ResolvedPath,
  ResolvePathOptions,
  StatResult,
} from '../types';
import type { RemoteTransport } from './transportTypes';
import { writeStreamToDest } from '../exportWrite';
import { FILE_BYTES_CAP } from '@shared/providers/fileBytesCap';
import { GRAPH_READ_MAX_BYTES } from '@shared/providers/graphReadCap';
import type {
  GitDiffBundleResult,
  GitStatusEntry,
  HelperRpcClient,
  ReadFileBytesResult,
  ReadFileResult,
} from './rpcClient';
import { beadsArgs, beadsErrorMessage, parseComments, parseCreatedId } from '../../beads/runner';
import type { LocationReads } from '../../locations/types';
import { LocationReadUnsupportedError } from '../../locations/errors';

/**
 * Map a git porcelain/name-status code to a FileChangeStatus. Codes come from
 * the helper's `gitStatus` (porcelain v1 two-letter codes for the working tree
 * and `--name-status` letters for a baseline diff).
 */
export function mapGitStatus(code: string): FileChangeStatus {
  const c = code.trim();
  if (c === '??') return 'untracked';
  if (c === '!!') return 'ignored';
  if (c.includes('U') || c === 'AA' || c === 'DD') return 'conflicted';
  const letter = c[0] ?? '';
  switch (letter) {
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'added';
    case 'M':
    default:
      return 'modified';
  }
}

/** Assemble a Changeset from helper gitStatus entries with v1-shape defaults. */
export function assembleChangeset(
  worktree: string,
  baseline: string,
  entries: GitStatusEntry[],
): Changeset {
  const files: FileChange[] = entries.map((e) => ({
    status: mapGitStatus(e.status),
    oldPath: null,
    newPath: e.path,
    isBinary: false,
    isGenerated: false,
    sizeBytes: null,
    staged: false,
    ...(typeof e.added === 'number' && typeof e.removed === 'number'
      ? { linesAdded: e.added, linesRemoved: e.removed }
      : {}),
  }));
  return {
    worktree,
    baseline,
    baselineKind: 'HEAD',
    files,
    generatedAt: new Date().toISOString(),
  };
}

/** Parse a remote `.beads/issues.jsonl` body into a BeadsTaskGraph. */
function parseBeadsJsonl(path: string, text: string): BeadsTaskGraph {
  const issues: BeadsIssue[] = [];
  const deps: BeadsDep[] = [];
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (parsed['status'] === 'tombstone') continue;
    issues.push({
      id: String(parsed['id']),
      title: String(parsed['title'] ?? ''),
      body: String(parsed['description'] ?? ''),
      status: String(parsed['status'] ?? 'open'),
      priority: Number(parsed['priority'] ?? 2),
      issueType: String(parsed['issue_type'] ?? 'task'),
      labels: Array.isArray(parsed['labels']) ? (parsed['labels'] as string[]) : [],
      externalRef: (parsed['external_ref'] as string | undefined) ?? null,
      createdAt: String(parsed['created_at'] ?? ''),
      updatedAt: String(parsed['updated_at'] ?? ''),
    });
    if (Array.isArray(parsed['dependencies'])) {
      for (const d of parsed['dependencies'] as Array<{
        issue_id: string;
        depends_on_id: string;
        type: string;
      }>) {
        deps.push({ from: d.issue_id, to: d.depends_on_id, type: d.type });
      }
    }
  }
  return { source: { kind: 'jsonl', path }, schemaCompatible: true, issues, deps };
}

/** Turn a `readFile` RPC result for `.beads/issues.jsonl` into a task graph.
 *  Never silently parses a truncated read as an empty-but-valid graph
 *  (`parseBeadsJsonl('')` → `{issues:[],deps:[]}`) — that would render as an
 *  ordinary "no tasks" empty state with no indication anything is wrong.
 *  Throwing here surfaces through `beadsStore.load()`'s catch as an explicit
 *  "Failed to load workgraph" error instead (local_repo_explorer video_manager
 *  diagnosis: a JSONL over GRAPH_READ_MAX_BYTES was silently read as empty). */
export function toTaskGraph(path: string, file: ReadFileResult): BeadsTaskGraph {
  if (file.truncated) {
    throw new Error(
      `.beads/issues.jsonl is too large to read (over ${String(GRAPH_READ_MAX_BYTES / (1 << 20))} MiB); ` +
        'the workgraph cannot be loaded until it is pruned (e.g. tombstone compaction via br).',
    );
  }
  return parseBeadsJsonl(path, file.content);
}

/** Strip a `file://` URI to its POSIX path; pass anything else through. */
function stripRemoteFileUri(input: string): string {
  if (!/^file:\/\//i.test(input)) return input;
  try {
    return decodeURIComponent(new URL(input).pathname);
  } catch {
    return input;
  }
}

/**
 * The remote byte source for the bounded binary-preview read primitive
 * (`WorkspaceProvider.readFileBytes`) — the WORKING-TREE (non-`ref`) branch
 * only. Exported (alongside `mapGitStatus`/`assembleChangeset` above) so it is
 * directly unit-testable against a fake transport — `RemoteProvider` has no
 * transport-injection seam (it always builds its transport via
 * `createRemoteTransport()`), so this is the only way to exercise the SFTP
 * byte-read path without a live SSH host.
 *
 * Deliberately goes over `RemoteTransport` SFTP (`stat` + `createReadStream`),
 * NEVER the helper RPC's `readFile` (text-only, hard-capped at 2 MiB) — see
 * the `WorkspaceProvider.readFileBytes` doc comment for the full rationale.
 * Stats first and refuses (metadata only) when missing/dir/over-cap, exactly
 * like `localReadFileBytes`; never passes a `{start,end}` range.
 *
 * A `ref`-bearing call NEVER reaches this function — SFTP is filesystem-only
 * and cannot serve a git-object read; `RemoteProvider.readFileBytes` routes
 * that case through the helper's dedicated `readFileBytes` RPC instead (see
 * `toFileBytesResult` below, local_repo_explorer-bn8a).
 *
 * NOTE: a successful read opens TWO SFTP sessions (stat ends its own channel;
 * then `createReadStream` opens and releases a second on `'close'`/`'error'`)
 * — this is expected and correct (matches `RemoteTransport`'s per-operation
 * channel lifecycle), not a bug to dedupe.
 */
export async function readFileBytesOverTransport(
  transport: Pick<RemoteTransport, 'stat' | 'createReadStream'>,
  absPath: string,
): Promise<FileBytesResult> {
  const st = await transport.stat(absPath);
  if (!st.exists) return { bytesBase64: null, sizeBytes: 0, exists: false, reason: 'missing' };
  if (st.isDir) return { bytesBase64: null, sizeBytes: st.size, exists: true, reason: 'is-dir' };
  if (st.isFile === false) return { bytesBase64: null, sizeBytes: 0, exists: true, reason: 'not-regular' };
  if (st.size > FILE_BYTES_CAP) {
    return { bytesBase64: null, sizeBytes: st.size, exists: true, reason: 'too-large' };
  }
  // No opts — no range, ever (see the readFileBytes doc comment's NON-GOAL note).
  const stream = await transport.createReadStream(absPath);
  const buf = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (c: Buffer) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    // A stream read error MUST reject, never resolve with silent empty bytes.
    stream.on('error', reject);
  });
  return { bytesBase64: buf.toString('base64'), sizeBytes: st.size, exists: true, reason: null };
}

/**
 * Adapt a helper `readFileBytes` RPC response (the git-`ref` branch of the
 * binary-preview read primitive — local_repo_explorer-bn8a) into the
 * `FileBytesResult` contract. Exported (alongside `toFileReadResult`/
 * `readFileBytesOverTransport` above) for the same reason: `RemoteProvider`
 * has no transport-injection seam, so this pure adapter is the only way to
 * exercise the ref-read response shape without a live SSH host + a helper
 * build new enough to serve this RPC.
 *
 * `reason` is validated against the known set (plus the RPC's own `''` =
 * "bytes present" sentinel) rather than cast blindly, so a malformed/future
 * wire value degrades to `'missing'` (refuse) instead of silently passing an
 * unrecognized reason through. `bytesBase64`/`sizeBytes` are read defensively
 * (not trusted at their static type), matching `toFileReadResult`'s existing
 * degrade-gracefully precedent for a response from a build that predates a
 * field.
 */
export function toFileBytesResult(res: ReadFileBytesResult): FileBytesResult {
  const sizeBytes = typeof res.sizeBytes === 'number' ? res.sizeBytes : 0;
  if (res.reason === '') {
    return {
      bytesBase64: typeof res.bytesBase64 === 'string' ? res.bytesBase64 : '',
      sizeBytes,
      exists: true,
      reason: null,
    };
  }
  const reason: FileBytesUnavailableReason = res.reason === 'too-large' ? 'too-large' : 'missing';
  return { bytesBase64: null, sizeBytes, exists: res.exists === true, reason };
}

/**
 * Adapt a helper `readFile` RPC response into the `FileReadResult` contract,
 * mirroring `LocalProvider`'s null-content-when-binary rule (electron/main/
 * git/files.ts's `getFile`: `content: isBin ? null : buf.toString('utf8')`).
 * Exported (alongside `readFileBytesOverTransport` above) so this
 * one-line-looking but load-bearing transformation is directly unit-testable
 * — `RemoteProvider` has no transport-injection seam, so this is the only way
 * to exercise it without a live SSH host + built helper binary (br r3s6).
 *
 * Without the null, every consumer (RawFile.tsx, HtmlPreview.tsx) branches on
 * `content !== null` BEFORE ever consulting `isBinary` — a non-null (if
 * U+FFFD-mangled, since Go's encoding/json substitutes invalid UTF-8 rather
 * than failing) string always won the text branch and `isBinary` was never
 * consulted.
 *
 * `content` is ALSO nulled when `truncated === true` (local_repo_explorer-
 * ftbq — a separate, genuinely load-bearing fix from the `isBinary` one
 * above, found while wiring the `maxBytes` read-cap override): the Go helper
 * now refuses (never truncates) a file over its effective cap — see
 * remote-helper/commands.go's `handleReadFile` — but `content` is still a
 * plain, always-present `string` field on the wire (`""` when refused, never
 * absent), so without this OR clause a refused-but-non-null `content` would
 * win the same `content !== null` branch every consumer checks first, and a
 * refuse (empty content, `truncated: true`) would misrender as a genuinely
 * empty FILE rather than the "too large to preview inline" placeholder. This
 * mirrors local's `getFile` exactly, whose working-tree branch already
 * returns `content: null` together with `truncated: true` — refuse-never-
 * truncate, never a partial/truncated string silently served as complete.
 *
 * `sizeBytes` comes from the helper's own stat/blob-length, never derived
 * from `content` — computing it via `Buffer.byteLength` over a possibly
 * U+FFFD-mangled string would inflate the reported size for binary content
 * (every invalid byte becomes a 3-byte replacement char).
 *
 * Both `isBinary` and `sizeBytes` are read defensively (not trusted at their
 * static type) so a stale helper build that predates one or both fields
 * degrades to "not binary" / a content-derived size instead of `undefined`
 * reaching the renderer — matches this repo's existing additive/optional-
 * field degradation pattern (e.g. `worktreePath`).
 */
export function toFileReadResult(res: ReadFileResult): FileReadResult {
  const isBinary = res.isBinary === true;
  const truncated = res.truncated === true;
  const sizeBytes =
    typeof res.sizeBytes === 'number'
      ? res.sizeBytes
      : Buffer.byteLength(res.content ?? '', 'utf8');
  const notRegular = res.notRegular === true;
  return {
    content: isBinary || truncated || notRegular ? null : res.content,
    truncated,
    isBinary,
    sizeBytes,
    ...(notRegular ? { notRegular: true } : {}),
  };
}

/** Map the helper's getDiffBundle RPC result into the shared DiffBundle shape.
 *  Old-side content is gated on the helper's own `oldReadable`/`oldTruncated`
 *  flags alone — the same gate already applied to `newContent` — never
 *  re-gated on whether the caller supplied an explicit `baseline`. The helper
 *  is the sole authority on whether it found old content at the requested
 *  ref; double-gating here on `baseline` would incorrectly null out old
 *  content the helper actually read back. */
export function toDiffBundle(res: GitDiffBundleResult): DiffBundle {
  return {
    patch: res.patch,
    newContent: res.newReadable && !res.newTruncated ? res.newContent : null,
    oldContent: res.oldReadable && !res.oldTruncated ? res.oldContent : null,
  };
}

/** The SFTP primitives the byte-exact reads use. */
export type LocationSftp = Pick<RemoteTransport, 'stat' | 'createReadStream' | 'realpath'>;

/** Reads of one remote location (see the module comment). */
export class RemoteLocationReads implements LocationReads {
  /**
   * @param root The location root (a project's `remotePath`, or a location's root).
   * @param rpcOf The helper RPC to use; called per read, so it may throw "not connected".
   * @param transport SFTP for the byte-exact reads, or a resolver called at EACH byte-exact read (a location's reads
   *   borrow a connected project's SFTP, which can go away between two reads, e.g. while a save dialog is open); null
   *   (or a resolver returning null) refuses them with `LocationReadUnsupportedError`.
   */
  constructor(
    private readonly root: string,
    private readonly rpcOf: () => HelperRpcClient,
    private readonly transport: LocationSftp | null | (() => LocationSftp | null),
  ) {}

  private sftp(): LocationSftp {
    const sftp = typeof this.transport === 'function' ? this.transport() : this.transport;
    if (!sftp) {
      throw new LocationReadUnsupportedError(
        'a byte-exact read (SFTP) of a remote location with no connected project on its host',
      );
    }
    return sftp;
  }

  /** Resolve a path against the location root (POSIX semantics). */
  private resolve(path: string): string {
    return this.resolveIn(this.root, path);
  }

  /** Resolve `path` against `base` (POSIX). An absolute path is returned as-is;
   *  a relative path is joined onto `base`. Callers pass `worktreePath ||
   *  root` as the base to make a read worktree-aware. */
  private resolveIn(base: string, path: string): string {
    return posix.isAbsolute(path) ? path : posix.join(base, path);
  }

  /** Path relative to the remote repository root — the pathspec form `git show
   *  <ref>:<path>` expects. Selection paths are usually already repo-relative;
   *  an absolute path is made relative to the repo root. */
  private repoRelative(path: string): string {
    return posix.isAbsolute(path) ? posix.relative(this.root, path) : path;
  }

  // Git (read-only) — helper RPC reads (br h7a.7.3).
  async listWorktrees(): Promise<WorktreeRecord[]> {
    const entries = await this.rpcOf().listWorktrees(this.root);
    return entries.map((e) => {
      const detached = e.branch === '' || e.branch === '(detached)';
      return {
        path: e.path,
        branch: detached ? null : e.branch,
        head: e.head,
        locked: false,
        prunable: false,
        detached,
      };
    });
  }
  async getChangeset(worktreePath: string, baseline?: string): Promise<Changeset> {
    const cwd = worktreePath || this.root;
    const entries = await this.rpcOf().gitStatus(cwd, baseline);
    return assembleChangeset(cwd, baseline ?? 'HEAD', entries);
  }
  async getFileDiff(worktreePath: string, filePath: string, baseline?: string): Promise<string> {
    const cwd = worktreePath || this.root;
    const res = await this.rpcOf().gitDiff(cwd, filePath, baseline);
    return res.patch;
  }
  async getDiffBundle(
    worktreePath: string,
    filePath: string,
    baseline?: string,
  ): Promise<DiffBundle> {
    // One round trip: patch + both sides' content. The helper reads the new side
    // from the working tree and the old side via `git show <baseline>:<path>`
    // (repo-relative). Unreadable/truncated sides come back as null so the
    // renderer falls back to plain text for that side. `baseline` is forwarded
    // exactly as given (including undefined) — this method must not widen it to
    // a literal 'HEAD' here, because the helper's `getDiffBundle` RPC reuses the
    // same param to build the `git diff` args for `patch`, and substituting
    // 'HEAD' would change patch semantics whenever the index has staged changes
    // (out of scope; patch generation already matches git's own default). See
    // toDiffBundle's doc comment for the old-content mapping fix on this side;
    // handleGetDiffBundle (remote-helper/commands.go) completes the other half
    // server-side — it now defaults its old-side READ (not the patch-args
    // above) to HEAD when Baseline is empty, so default-target old-content
    // parity with LocalProvider is complete end to end.
    const cwd = worktreePath || this.root;
    const res = await this.rpcOf().getDiffBundle(cwd, this.repoRelative(filePath), baseline);
    return toDiffBundle(res);
  }
  async resolveBranchPoint(worktreePath: string): Promise<BranchPoint | null> {
    const cwd = worktreePath || this.root;
    const res = await this.rpcOf().gitBranchPoint(cwd);
    // The Go handler returns an empty parentRef as the null sentinel.
    if (!res.parentRef) return null;
    return { parentRef: res.parentRef, parentKind: res.parentKind, mergeBase: res.mergeBase };
  }

  // Filesystem (read-only) — helper RPC reads (br h7a.7.3).
  async readFile(path: string, opts?: FileReadOptions): Promise<FileReadResult> {
    // Resolve against the worktree root when supplied; empty/absent = project
    // root. Additive/optional — no worktree behaves exactly as before.
    const base = opts?.worktreePath || this.root;
    // Honor opts.ref: read the file AT the git ref (diff old side / raw at
    // baseline) via the helper's `git show <ref>:<repo-relative-path>` run in the
    // worktree (`cwd = base`). Without a ref, read the working-tree file resolved
    // against the worktree base, forwarding worktreePath so the helper honors it.
    const res = opts?.ref
      ? await this.rpcOf().readFile(this.repoRelative(path), {
          ref: opts.ref,
          cwd: base,
          maxBytes: opts?.maxBytes,
        })
      : await this.rpcOf().readFile(this.resolveIn(base, path), {
          worktreePath: opts?.worktreePath,
          maxBytes: opts?.maxBytes,
        });
    return toFileReadResult(res);
  }
  async stat(path: string): Promise<StatResult> {
    const res = await this.rpcOf().stat(this.resolve(path));
    return {
      exists: res.exists,
      size: res.size,
      isDir: res.isDir,
      mtime: res.exists ? res.mtime : null,
    };
  }
  async listDir(dirPath: string, worktreePath?: string): Promise<DirEntry[]> {
    // Resolve the dir path against the worktree root when supplied; empty/absent
    // = project root (POSIX semantics). Root is the same base so the returned
    // entry paths stay base-relative (clean 'src/a.ts', not '../wt/src/a.ts').
    const base = worktreePath || this.root;
    const absDir = this.resolveIn(base, dirPath);
    const entries = await this.rpcOf().listDir(absDir, base, worktreePath);
    return entries.map((e) => ({
      name: e.name,
      path: e.path,
      isDir: e.isDir,
    }));
  }
  async resolvePath(input: string, opts?: ResolvePathOptions): Promise<ResolvedPath> {
    const raw = stripRemoteFileUri(input.trim());
    const root = this.root;
    const baseDir = opts?.base
      ? posix.isAbsolute(opts.base)
        ? opts.base
        : posix.join(root, opts.base)
      : root;
    const absPath = posix.isAbsolute(raw) ? posix.normalize(raw) : posix.join(baseDir, raw);
    const st = await this.rpcOf().stat(absPath);
    const rel = posix.relative(root, absPath);
    const insideProject = rel !== '..' && !rel.startsWith('../') && !posix.isAbsolute(rel);
    const relPath = insideProject ? (rel === '' ? '.' : rel) : null;
    return { exists: st.exists, isDir: st.isDir, insideProject, relPath, absPath };
  }
  // Bounded binary-preview read. Working-tree (no `ref`): over SFTP, never
  // the helper RPC (see readFileBytesOverTransport's doc comment and the
  // WorkspaceProvider one). `ref` set (local_repo_explorer-bn8a): SFTP is
  // filesystem-only and cannot serve a git-object read, so this routes
  // through the helper's dedicated readFileBytes RPC instead — repoRelative()
  // gives `git show` the repo-relative POSIX pathspec it expects, mirroring
  // readFile's own ref branch below.
  async readFileBytes(path: string, opts?: FileBytesOptions): Promise<FileBytesResult> {
    const base = opts?.worktreePath || this.root;
    if (opts?.ref) {
      const res = await this.rpcOf().readFileBytes(this.repoRelative(path), opts.ref, base);
      return toFileBytesResult(res);
    }
    const transport = this.sftp();
    let absPath = this.resolveIn(base, path);
    if (opts?.confineToWorktree === true) {
      const [root, target] = transport.realpath
        ? await Promise.all([transport.realpath(base), transport.realpath(absPath)]).catch(() => [null, null])
        : [null, null];
      const rel = root && target && posix.isAbsolute(root) && posix.isAbsolute(target) ? posix.relative(root, target) : '';
      if (!target || !rel || rel === '..' || rel.startsWith('../') || posix.isAbsolute(rel)) {
        return { bytesBase64: null, sizeBytes: 0, exists: false, reason: 'missing' };
      }
      absPath = target;
    }
    return readFileBytesOverTransport(transport, absPath);
  }

  // Filesystem (bounded export — the one write, OUT of the repo only). Goes
  // over the SFTP-backed RemoteTransport primitive, NOT the helper RPC's
  // text-only, 2 MiB-capped readFile — this is the whole point of the SFTP
  // design (see the issue's Contract). Always the whole file; never a range.
  async exportFile(
    path: string,
    destAbsPath: string,
    opts?: { worktreePath?: string },
  ): Promise<void> {
    const base = opts?.worktreePath || this.root;
    const abs = this.resolveIn(base, path);
    const st = await this.sftp().stat(abs);
    if (st.exists && st.isFile === false) throw new Error(`not a regular file: ${abs}`);
    const source = await this.sftp().createReadStream(abs);
    await writeStreamToDest(source, destAbsPath);
  }

  // Beads (read-only) — helper RPC reads (br h7a.7.3).
  // We read .beads/issues.jsonl over readFile and parse it client-side rather
  // than shelling out to `br`: it avoids depending on `br` being installed on
  // the remote host and on the exact `br ... --json` output shape.
  /** The remote directory a beads call works in: the project root, or `base` (an absolute POSIX path: the
   *  active worktree or an agent tab's directory). */
  private beadsBase(base?: string): string {
    if (base === undefined || base === '') return this.root;
    if (!posix.isAbsolute(base)) throw new Error('the beads directory must be an absolute path');
    return base;
  }
  async detectBeads(base?: string): Promise<boolean> {
    const res = await this.rpcOf().stat(this.resolveIn(this.beadsBase(base), '.beads'));
    return res.exists && res.isDir;
  }
  async getTaskGraph(base?: string): Promise<BeadsTaskGraph> {
    const remotePath = this.resolveIn(this.beadsBase(base), '.beads/issues.jsonl');
    const exists = await this.rpcOf().stat(remotePath);
    if (!exists.exists) {
      return { source: { kind: 'jsonl', path: '' }, schemaCompatible: false, issues: [], deps: [] };
    }
    // Override the helper's default 2 MiB text-read cap: issues.jsonl is
    // full task history (including tombstones), not a preview, and routinely
    // outgrows 2 MiB on active projects. GRAPH_READ_MAX_BYTES sits well under
    // the helper's own 12 MiB frame-size ceiling (maxReadFileCapBytes), which
    // clamps a caller-requested override rather than honoring it verbatim.
    const file = await this.rpcOf().readFile(remotePath, { maxBytes: GRAPH_READ_MAX_BYTES });
    return toTaskGraph(remotePath, file);
  }
  async getTask(issueId: string, base?: string): Promise<BeadsIssue | null> {
    const graph = await this.getTaskGraph(base);
    return graph.issues.find((i) => i.id === issueId) ?? null;
  }

  // Beads (write) — run `br` on the remote host via the helper exec RPC. Same
  // argv builders as the local provider, so both transports issue identical,
  // injection-safe commands. The helper returns {stdout, exitCode}; a non-zero
  // exit becomes a thrown error carrying br's message.
  private async runBeads(args: string[], base?: string): Promise<string> {
    const res = await this.rpcOf().beadsExec(this.beadsBase(base), [...args, '--json']);
    if (res.exitCode !== 0) {
      throw new Error(
        beadsErrorMessage(res.stdout, null) ??
          `br ${args.join(' ')} exited ${String(res.exitCode)}`,
      );
    }
    return res.stdout;
  }
  async beadsClose(issueId: string, reason?: string, base?: string): Promise<void> {
    await this.runBeads(beadsArgs.close(issueId, reason), base);
  }
  async beadsReopen(issueId: string, base?: string): Promise<void> {
    await this.runBeads(beadsArgs.reopen(issueId), base);
  }
  async beadsComment(issueId: string, message: string, base?: string): Promise<void> {
    await this.runBeads(beadsArgs.comment(issueId, message), base);
  }
  async beadsCreate(input: BeadsCreateInput, base?: string): Promise<string | null> {
    return parseCreatedId(await this.runBeads(beadsArgs.create(input), base));
  }
  async beadsListComments(issueId: string, base?: string): Promise<BeadsComment[]> {
    return parseComments(await this.runBeads(beadsArgs.listComments(issueId), base));
  }
}
