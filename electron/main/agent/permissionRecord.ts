/**
 * The permission values each agent session was started with or last changed to, by agent id.
 * Written only by main: at a launch, and after a change that passed main's confirm and consent
 * gate. A view that attaches again after an app restart has no settings yet; it resumes with
 * these, so no restore path can enter a value the user did not confirm for that session.
 *
 * Pi (docs/design/agent-pane-controls.md "Tool access"): a session's entry holds `{ toolAccess }`, written
 * only when the user selects a level in the picker. Every Pi start reads it through {@link PermissionRecord.inspect},
 * which tells "no entry" (the default, full) apart from "an entry or a file that cannot be read" (read-only, with a
 * notice), so a session the user set read-only never silently comes back as a writer.
 *
 * A second record of the same shape is kept by HARNESS SESSION ({@link sessionRecordKey}; `agent-session-permissions.json`
 * in the app profile): what a Claude or Codex conversation last ran with, which outlives its tab (the record by agent
 * id leaves when the tab is closed). A resume of that conversation under a new agent id starts with it
 * (docs/design/agent-pane-controls.md "Which mode a start uses"). It is bounded ({@link SESSION_RECORD_LIMIT}).
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { writeFileAtomicSync } from '../atomicWrite';
import { dirname } from 'node:path';
import {
  isClaudePermissionMode,
  isCodexApprovalPolicy,
  isCodexReviewer,
  isCodexSandbox,
  isPiToolAccess,
  type StartPermissions,
} from '@shared/agent/permissions';
import { isAgyLevel } from '@shared/agent/agy';
import { isGrokLevel } from '@shared/agent/grok';

/** What the record holds for one agent id: nothing, a valid value, or something that cannot be read as one. */
export type RecordEntry =
  | { state: 'none' }
  | { state: 'valid'; permissions: StartPermissions }
  /** An entry that is not a known value, or a record file that could not be read at all. */
  | { state: 'unreadable' };

export interface PermissionRecord {
  get(agentId: string): StartPermissions | undefined;
  set(agentId: string, permissions: StartPermissions): void;
  delete(agentId: string): void;
  /** The entry as it is, telling a missing one from one that cannot be read. */
  inspect(agentId: string): RecordEntry;
}

/** Only complete, known values: anything else reads as no record. */
export function parseStartPermissions(v: unknown): StartPermissions | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).sort().join(',');
  if (keys === 'permissionMode' && isClaudePermissionMode(o.permissionMode)) return { permissionMode: o.permissionMode };
  if (keys === 'approvalPolicy,sandbox' && isCodexApprovalPolicy(o.approvalPolicy) && isCodexSandbox(o.sandbox)) {
    return { approvalPolicy: o.approvalPolicy, sandbox: o.sandbox };
  }
  // A record from before the reviewer existed has two keys and means `user`.
  if (
    keys === 'approvalPolicy,approvalsReviewer,sandbox' &&
    isCodexApprovalPolicy(o.approvalPolicy) &&
    isCodexSandbox(o.sandbox) &&
    isCodexReviewer(o.approvalsReviewer)
  ) {
    return { approvalPolicy: o.approvalPolicy, sandbox: o.sandbox, approvalsReviewer: o.approvalsReviewer };
  }
  if (keys === 'toolAccess' && isPiToolAccess(o.toolAccess)) return { toolAccess: o.toolAccess };
  // agy's own key, so an agy `default` is never read as a Claude `permissionMode` (which has a `default` too).
  if (keys === 'agyLevel' && isAgyLevel(o.agyLevel)) return { agyLevel: o.agyLevel };
  // grok's own key too: a grok level is never read as another harness's, nor another harness's value as grok's.
  if (keys === 'grokLevel' && isGrokLevel(o.grokLevel)) return { grokLevel: o.grokLevel };
  return undefined;
}

const entryOf = (raw: unknown): RecordEntry => {
  if (raw === undefined) return { state: 'none' };
  const permissions = parseStartPermissions(raw);
  return permissions ? { state: 'valid', permissions } : { state: 'unreadable' };
};

/** Keep the existing key for ordinary sessions. Named sessions also carry their broker namespace. */
export const sessionRecordKey = (hostId: string, harness: string, sessionId: string, namespace?: string): string =>
  namespace === undefined ? `${harness} ${sessionId} ${hostId}` : JSON.stringify([namespace, hostId, harness, sessionId]);

/**
 * How many harness sessions the by-session record keeps. Past it the entry written longest ago leaves, and a resume
 * of that conversation then starts as one main has no record of (the Preferences default).
 */
export const SESSION_RECORD_LIMIT = 10_000;

/** In memory only (tests, and the fallback when the file cannot be written). */
export function memoryPermissionRecord(): PermissionRecord {
  const map = new Map<string, unknown>();
  return {
    get: (id) => parseStartPermissions(map.get(id)),
    set: (id, p) => void map.set(id, p),
    delete: (id) => void map.delete(id),
    inspect: (id) => entryOf(map.get(id)),
  };
}

/**
 * A JSON file in the app's profile, replaced whole on every write. The path is read on first use. Entries are kept as
 * they were read, so one this build cannot parse is written back unchanged rather than dropped (a dropped Pi entry
 * would read as "no record", which is full access). A file that exists but cannot be read is never overwritten in
 * this run: every entry that is not set in this run then inspects as unreadable.
 *
 * `limit` (the by-session record): at most that many entries are kept, in the order they were last written (the
 * file's own key order); a write past it drops the oldest.
 */
export function filePermissionRecord(where: () => string, options: { limit?: number } = {}): PermissionRecord {
  let map: Map<string, unknown> | null = null;
  let unreadable = false;
  let path = '';
  const load = (): Map<string, unknown> => {
    if (map) return map;
    map = new Map();
    path = where();
    if (!existsSync(path)) return map;
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
      for (const [id, v] of Object.entries(raw)) map.set(id, v);
    } catch {
      unreadable = true;
    }
    return map;
  };
  // Best effort: a record that cannot be written only means a reattach after an app restart falls
  // back to the strict default, never to a looser value.
  const save = (): void => {
    if (unreadable) return; // kept in memory for this run; the file is left for the user to look at
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileAtomicSync(path, JSON.stringify(Object.fromEntries(load())), { mode: 0o600 });
    } catch {
      /* kept in memory for this run */
    }
  };
  return {
    get: (id) => parseStartPermissions(load().get(id)),
    set: (id, p) => {
      const entries = load();
      if (options.limit !== undefined) {
        // Written last is kept longest: the entry moves to the end, and the oldest leave past the limit.
        entries.delete(id);
        for (const oldest of entries.keys()) {
          if (entries.size < options.limit) break;
          entries.delete(oldest);
        }
      }
      entries.set(id, p);
      save();
    },
    delete: (id) => {
      if (load().delete(id)) save();
    },
    inspect: (id) => {
      const raw = load().get(id);
      if (raw === undefined && unreadable) return { state: 'unreadable' };
      return entryOf(raw);
    },
  };
}
