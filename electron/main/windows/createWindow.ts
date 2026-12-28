/**
 * `windows:create` (docs/ARCHITECTURE.md "Windows on Other Hosts"): the one create request,
 * `{projectId, hostId, kind, directory, harness?, resume?, connectOnly?}`. Main decides; the renderer never names an
 * address, a command line or a scope it was not given.
 *
 * What it does, in order (a refusal is a typed result with a sentence for the user, never a half-made window):
 * 1. The request's shape: a known project, `local` or a host main knows, an absolute directory, a known harness.
 * 2. An agent window is taken on any host main knows, like a terminal window: its session runs on that host, through
 *    the project's presence there (docs/ARCHITECTURE.md "Agents on any host").
 * 3. The host is attached (connected) for the project: "something needs the host". A connect that fails is
 *    `host-not-connected` with its reason; nothing is recorded.
 * 4. The directory must exist on that host (its real path is returned).
 * 5. An agent window: the harness must be approved for that real path on that host (`consentedRoot`, the same
 *    record and scope as every other start). Unapproved is `agent-consent-required`; nothing starts.
 *
 * 6. A terminal window is then CREATED here, through the scope's own provider (`createTerminal.ts`), and the answer
 *    carries it: the pane key on the project folder's host, the window record on another host. The renderer shows
 *    the tab from that answer; it creates nothing itself and waits for no listing. A create the host refuses is
 *    `failed` with its reason. `connectOnly` stops after step 4 (the offline card's Reconnect): no window is made.
 *
 * An agent window is started with `agent:start`, which checks consent again.
 *
 * A project with a name only (no home yet, `projects:create`) is located by its first window: before step 4 it is
 * given the requested host and directory as its home (`nameOnly.locate`), so the window is a home window. When the
 * window is then refused, the project is made name-only again (`nameOnly.unlocate`); an agent that only waits for its
 * approval keeps the project located (its pending tab asks in that project).
 */
import { HARNESS_IDS, isConsentRequired, type HarnessId } from '@shared/agent/types';
import type { Location } from '@shared/hostProject/keys';
import type { TerminalWindowInfo, WindowCreateRefusal, WindowCreateRequest, WindowCreateResult } from '@shared/windows';

export interface CreateWindowDeps {
  /** The project's home location, or null when there is no such project. */
  homeOf: (projectId: string) => Location | null;
  /** Whether main knows `hostId` (this computer, or a listed host with an address). */
  hostKnown: (hostId: string) => boolean;
  /** A host's display name (for messages). */
  hostName: (hostId: string) => string;
  /** Attach the project to the host and connect it; resolves to the scope id. */
  attach: (projectId: string, hostId: string, directory: string) => Promise<string>;
  /** The real path of an existing directory as seen from the scope's host, or null. */
  realDirectory: (scopeId: string, directory: string) => Promise<string | null>;
  /** The approved real path of `directory` for `harness` on the scope's host; throws AGENT_CONSENT_REQUIRED when not. */
  consentedRoot: (scopeId: string, harness: HarnessId, directory: string) => Promise<string>;
  /**
   * Create a terminal window in `directory` (a real path) through the scope's provider and answer with it: its pane
   * key, and on a host other than the project folder's its window record. Rejects when the host refused the create.
   */
  createTerminal: (scopeId: string, directory: string) => Promise<{ terminalId: string; window?: TerminalWindowInfo }>;
  /** Name-only projects, located by their first window. Absent: such a project is refused as unknown. */
  nameOnly?: {
    is: (projectId: string) => boolean;
    /** Make `hostId` and `directory` the project's home (throws when it cannot be). */
    locate: (projectId: string, hostId: string, directory: string) => void;
    /** Undo a `locate` just made: close anything it opened, then make the project name-only again. */
    unlocate: (projectId: string) => Promise<void>;
    /** The project stays located: the project lists changed. */
    located: (projectId: string) => void;
  };
}

const MAX_PATH = 4096;

function refuse(reason: WindowCreateRefusal, message: string): WindowCreateResult {
  return { ok: false, reason, message };
}

/** Windows is unsupported: a new window's directory is an absolute POSIX path. */
function isAbsolute(p: string): boolean {
  return p.startsWith('/');
}

/** The request read from the boundary, or the refusal of its shape. */
export function parseWindowCreate(raw: unknown): WindowCreateRequest | WindowCreateResult {
  if (!raw || typeof raw !== 'object') return refuse('invalid', 'The request is not a window.');
  const r = raw as Record<string, unknown>;
  const text = (v: unknown, max = 1024): string | null =>
    typeof v === 'string' && v.length > 0 && v.length <= max && !v.includes('\0') ? v : null;
  const projectId = text(r['projectId']);
  const hostId = text(r['hostId']);
  const directory = text(r['directory'], MAX_PATH);
  const kind = r['kind'];
  if (!projectId || !hostId) return refuse('invalid', 'The window names no project or host.');
  if (kind !== 'terminal' && kind !== 'agent') return refuse('invalid', 'The window kind is not known.');
  if (!directory || !isAbsolute(directory)) return refuse('invalid', 'The directory must be an absolute path.');
  const req: WindowCreateRequest = { projectId, hostId, kind, directory };
  if (kind === 'agent') {
    const harness = r['harness'];
    if (typeof harness !== 'string' || !(HARNESS_IDS as readonly string[]).includes(harness)) {
      return refuse('invalid', 'The agent window names no known harness.');
    }
    req.harness = harness as HarnessId;
    if (r['resume'] !== undefined && r['resume'] !== null) {
      const resume = r['resume'];
      if (typeof resume !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(resume)) {
        return refuse('invalid', 'The session to resume is not a session id.');
      }
      req.resume = resume;
    }
  } else if (r['harness'] !== undefined || r['resume'] !== undefined) {
    return refuse('invalid', 'A terminal window takes no harness or session.');
  }
  if (r['connectOnly'] !== undefined && r['connectOnly'] !== false) {
    if (r['connectOnly'] !== true || kind !== 'terminal') return refuse('invalid', 'Only a terminal request can connect without a window.');
    req.connectOnly = true;
  }
  return req;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export async function createWindow(deps: CreateWindowDeps, raw: unknown): Promise<WindowCreateResult> {
  const parsed = parseWindowCreate(raw);
  if ('ok' in parsed) return parsed;
  const req = parsed;
  const home = deps.homeOf(req.projectId);
  if (home) return createAt(deps, req);
  const nameOnly = deps.nameOnly;
  if (!nameOnly?.is(req.projectId)) return refuse('unknown-project', 'The project no longer exists.');
  if (!deps.hostKnown(req.hostId)) return refuse('unknown-host', 'The host is not known: add it in Hosts first.');
  try {
    nameOnly.locate(req.projectId, req.hostId, req.directory);
  } catch (err) {
    return refuse('failed', `The project could not be placed on ${deps.hostName(req.hostId)}: ${errorText(err)}`);
  }
  const located = deps.homeOf(req.projectId);
  const result = located
    ? await createAt(deps, req).catch((err: unknown) => refuse('failed', errorText(err)))
    : refuse('failed', `The project could not be placed on ${deps.hostName(req.hostId)}.`);
  if (result.ok || result.reason === 'agent-consent-required') nameOnly.located(req.projectId);
  else await nameOnly.unlocate(req.projectId);
  return result;
}

async function createAt(deps: CreateWindowDeps, req: WindowCreateRequest): Promise<WindowCreateResult> {
  if (!deps.hostKnown(req.hostId)) return refuse('unknown-host', 'The host is not known: add it in Hosts first.');
  const host = deps.hostName(req.hostId);
  let scopeId: string;
  try {
    scopeId = await deps.attach(req.projectId, req.hostId, req.directory);
  } catch (err) {
    return refuse('host-not-connected', `Could not connect to ${host}: ${errorText(err)}`);
  }
  let directory: string | null;
  try {
    directory = await deps.realDirectory(scopeId, req.directory);
  } catch {
    directory = null;
  }
  if (directory === null) return refuse('directory-missing', `${req.directory} is not a directory on ${host}.`);
  if (req.kind === 'agent') {
    try {
      directory = await deps.consentedRoot(scopeId, req.harness!, directory);
    } catch (err) {
      if (isConsentRequired(err)) return refuse('agent-consent-required', errorText(err));
      return refuse('directory-missing', errorText(err));
    }
  }
  const accepted = { ok: true as const, kind: req.kind, hostId: req.hostId, scopeId, directory };
  if (req.kind !== 'terminal' || req.connectOnly) return accepted;
  try {
    const made = await deps.createTerminal(scopeId, directory);
    return { ...accepted, terminalId: made.terminalId, ...(made.window ? { window: made.window } : {}) };
  } catch (err) {
    return refuse('failed', `The terminal could not be opened on ${host}: ${errorText(err)}`);
  }
}
