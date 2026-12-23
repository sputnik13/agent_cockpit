/**
 * `windows:create` (docs/ARCHITECTURE.md "Windows on Other Hosts"): the New window dialog's one
 * request, `{projectId, hostId, kind, directory, harness?, resume?}`. Main decides; the renderer never names an
 * address, a command line or a scope it was not given.
 *
 * What it does, in order (a refusal is a typed result with a sentence for the user, never a half-made window):
 * 1. The request's shape: a known project, `local` or a host main knows, an absolute directory, a known harness.
 * 2. The terminal-backend rule (proposal open question 5): a project's tmux terminals live on ONE host, its home, in
 *    its one tmux session. A terminal window on another host is made only on Cockpit mux; under tmux it is refused
 *    (`second-tmux-host`) before anything connects, so no non-home attachment ever needs a tmux control session.
 * 3. An agent window on another host than the home is refused (`agent-other-host`): agent sessions are still keyed to
 *    the project's home host (package P4.4); taking them to other hosts is not in this build.
 * 4. The host is attached (connected) for the project: "something needs the host". A connect that fails is
 *    `host-not-connected` with its reason; nothing is recorded.
 * 5. The directory must exist on that host (its real path is returned).
 * 6. An agent window: the harness must be approved for that real path on that host (`consentedRoot`, the same
 *    record and scope as every other start). Unapproved is `agent-consent-required`; nothing starts.
 *
 * A terminal window is then created by the renderer through the scope's terminal source and recorded by main on the
 * scope's first topology listing (`terminalRecords.ts`); an agent window is started with `agent:start`, which
 * checks consent again.
 */
import { HARNESS_IDS, isConsentRequired, type HarnessId } from '@shared/agent/types';
import type { Location } from '@shared/hostProject/keys';
import type { TerminalBackend } from '@shared/settings';
import type { WindowCreateRefusal, WindowCreateRequest, WindowCreateResult } from '@shared/windows';

export interface CreateWindowDeps {
  /** The project's home location, or null when there is no such project. */
  homeOf: (projectId: string) => Location | null;
  /** Whether main knows `hostId` (this computer, or a listed host with an address). */
  hostKnown: (hostId: string) => boolean;
  /** A host's display name (for messages). */
  hostName: (hostId: string) => string;
  /** The terminal backend in force (one per app). */
  backend: () => TerminalBackend;
  /** Attach the project to the host and connect it; resolves to the scope id. */
  attach: (projectId: string, hostId: string, directory: string) => Promise<string>;
  /** The real path of an existing directory as seen from the scope's host, or null. */
  realDirectory: (scopeId: string, directory: string) => Promise<string | null>;
  /** The approved real path of `directory` for `harness` on the scope's host; throws AGENT_CONSENT_REQUIRED when not. */
  consentedRoot: (scopeId: string, harness: HarnessId, directory: string) => Promise<string>;
}

const MAX_PATH = 4096;

function refuse(reason: WindowCreateRefusal, message: string): WindowCreateResult {
  return { ok: false, reason, message };
}

function isAbsolute(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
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
  return req;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export async function createWindow(deps: CreateWindowDeps, raw: unknown): Promise<WindowCreateResult> {
  const parsed = parseWindowCreate(raw);
  if ('ok' in parsed) return parsed;
  const req = parsed;
  const home = deps.homeOf(req.projectId);
  if (!home) return refuse('unknown-project', 'The project no longer exists.');
  if (!deps.hostKnown(req.hostId)) return refuse('unknown-host', 'The host is not known: add it in Hosts first.');
  const atHome = req.hostId === home.hostId;
  const host = deps.hostName(req.hostId);
  if (req.kind === 'terminal' && !atHome && deps.backend() !== 'cockpit-mux') {
    return refuse(
      'second-tmux-host',
      `This project's terminals run in one tmux session on ${deps.hostName(home.hostId)}. ` +
        `A terminal on ${host} needs the Cockpit mux terminal backend (Preferences).`,
    );
  }
  if (req.kind === 'agent' && !atHome) {
    return refuse(
      'agent-other-host',
      `An agent window on ${host} is not available yet: this project's agent sessions run on ${deps.hostName(home.hostId)}.`,
    );
  }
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
  return { ok: true, kind: req.kind, hostId: req.hostId, scopeId, directory };
}
