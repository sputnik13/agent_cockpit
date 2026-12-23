import { HARNESS_IDS, unknownHarness, type HarnessId } from './types';
import { isPiToolAccess, type PiToolAccess } from './permissions';
import { isPiSessionId, PI_READ_ONLY_ARGS } from './pi';

/**
 * A harness session as a terminal window (a mux pane running the harness TUI).
 * Main builds the whole command from this spec; the mux daemon stores opaque data only.
 */
export interface HarnessTerminalSpec {
  harness: HarnessId;
  /** Open this existing session. Not with `newSessionId`. */
  resume?: string;
  /** Claude only: start a new session that records this id (`--session-id`). Not with `resume`. */
  newSessionId?: string;
  /** Directory the harness runs in: absolute. */
  cwd: string;
  /**
   * Pi only, and set only by main from the session's record (never taken from the renderer): the tools the terminal
   * view starts with. Required for a Pi terminal; never stored with the window.
   */
  toolAccess?: PiToolAccess;
}

/** Why an Antigravity session never runs as a terminal window (decision Q5). */
export const AGY_NO_TERMINAL = 'an Antigravity session has no terminal view: it runs in its agent tab only';

/** Whether a harness's session can run as its own terminal UI in a terminal tab: every one but agy (Q5). */
export function harnessHasTerminalView(harness: HarnessId): boolean {
  switch (harness) {
    case 'claude':
    case 'codex':
    case 'pi':
      return true;
    case 'agy':
      return false;
    default:
      return unknownHarness(harness);
  }
}

/** What a harness session id may look like: it can never start with `-` and never holds shell or tmux metacharacters. */
export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validateTerminalDir(cwd: unknown): string {
  // eslint-disable-next-line no-control-regex
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || /[\u0000-\u001f\u007f]/.test(cwd)) {
    throw new Error('a harness terminal needs an absolute directory without control characters');
  }
  return cwd;
}

/**
 * The argv that replaces the shell in the mux's `env … <tail>` trampoline. Every value is its own
 * argument, never part of a shell string, and is validated here, not trusted from the renderer.
 */
export function harnessTerminalTail(spec: HarnessTerminalSpec): string[] {
  if (!HARNESS_IDS.includes(spec.harness)) throw new Error('unknown harness');
  validateTerminalDir(spec.cwd);
  const { resume, newSessionId } = spec;
  if (spec.toolAccess !== undefined && spec.harness !== 'pi') throw new Error('only a Pi terminal has a tool level');
  if (resume !== undefined && newSessionId !== undefined) throw new Error('resume and a new session id are exclusive');
  if (resume !== undefined && (typeof resume !== 'string' || !SESSION_ID_RE.test(resume))) throw new Error('invalid session id');
  if (newSessionId !== undefined && (typeof newSessionId !== 'string' || !UUID_RE.test(newSessionId))) {
    throw new Error('invalid session id');
  }
  const harness = spec.harness;
  switch (harness) {
    case 'claude':
      if (resume !== undefined) return ['claude', '--resume', resume];
      if (newSessionId !== undefined) return ['claude', '--session-id', newSessionId];
      return ['claude'];
    case 'codex':
      if (newSessionId !== undefined) throw new Error('only claude records a new session id');
      return resume !== undefined ? ['codex', 'resume', resume] : ['codex'];
    case 'pi': {
      // `--session-id` opens exactly that id in this directory or creates it; never `--session` (a partial match,
      // other directories, a fork prompt). The level is the session's record, filled in by main.
      if (!isPiToolAccess(spec.toolAccess)) throw new Error("a Pi terminal's tool level is set by main");
      const id = resume ?? newSessionId;
      if (id !== undefined && !isPiSessionId(id)) throw new Error('invalid session id');
      return ['pi', ...(id !== undefined ? ['--session-id', id] : []), ...(spec.toolAccess === 'tools-read-only' ? PI_READ_ONLY_ARGS : [])];
    }
    case 'agy':
      // Refused, not merely unlisted (decision Q5, A5): agy does not see that the cockpit holds a session, so its own
      // terminal UI on one would be a second writer, which loses a turn.
      throw new Error(AGY_NO_TERMINAL);
    default:
      return unknownHarness(harness);
  }
}

const shellQuote = (word: string): string => `'${word.replace(/'/g, `'\\''`)}'`;

/**
 * The same argv as ONE shell command string, for a backend that takes a command string (tmux's
 * `new-session [shell-command]`). Every word is single-quoted, so a value can never be read as
 * shell syntax; the spec is validated first by {@link harnessTerminalTail}.
 */
export function harnessShellCommand(spec: HarnessTerminalSpec): string {
  return harnessTerminalTail(spec).map(shellQuote).join(' ');
}

/** What the mux daemon stores for a harness pane: opaque to it, parsed and re-validated here. */
interface StoredResumeSpec {
  v: 1;
  harness: HarnessId;
  sessionId: string;
  cwd: string;
}

/**
 * The resume spec for a window that records its session (an existing session, or a new Claude
 * session started with a known id). A new Codex window records nothing, so it has none.
 */
export function encodeResumeSpec(spec: HarnessTerminalSpec): Uint8Array | undefined {
  const sessionId = spec.resume ?? spec.newSessionId;
  if (sessionId === undefined) return undefined;
  const stored: StoredResumeSpec = { v: 1, harness: spec.harness, sessionId, cwd: spec.cwd };
  return new TextEncoder().encode(JSON.stringify(stored));
}

/**
 * The harness and session id a stored spec names, for counting what a window holds (never to start anything): read
 * without the validation `parseResumeSpec` does, so a spec this build would not resume still holds its session. Null
 * when the spec is absent, not JSON, or names no harness and session id.
 */
export function heldSessionOfSpec(raw: unknown): { harness: string; sessionId: string } | null {
  if (!(raw instanceof Uint8Array) || raw.byteLength === 0) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(raw)) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const { harness, sessionId } = parsed as { harness?: unknown; sessionId?: unknown };
    return typeof harness === 'string' && harness !== '' && typeof sessionId === 'string' && sessionId !== ''
      ? { harness, sessionId }
      : null;
  } catch {
    return null;
  }
}

/** A stored spec back into a resume request, or null when it is absent or fails validation (never trusted). */
export function parseResumeSpec(raw: unknown): HarnessTerminalSpec | null {
  if (!(raw instanceof Uint8Array) || raw.byteLength === 0) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(raw)) as Partial<StoredResumeSpec> | null;
    if (!parsed || parsed.v !== 1) return null;
    const spec: HarnessTerminalSpec = {
      harness: parsed.harness as HarnessId,
      resume: parsed.sessionId as string,
      cwd: parsed.cwd as string,
    };
    // Validation only: a Pi level is never stored with the window; main fills it from the record before a start.
    harnessTerminalTail(spec.harness === 'pi' ? { ...spec, toolAccess: 'tools-read-only' } : spec);
    return spec;
  } catch {
    return null;
  }
}
