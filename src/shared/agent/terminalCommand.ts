import { HARNESS_IDS, unknownHarness, type HarnessId } from './types';
import { isPiToolAccess, type PiToolAccess } from './permissions';
import { isPiSessionId, PI_READ_ONLY_ARGS } from './pi';
import { isGrokSessionId } from './grok';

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
   * Set only by main: the absolute path of the harness executable on the session's host, as that host's executable
   * rule found it. Grok always has one; Claude, Codex and Pi only for a window on a remote host (a local one runs by
   * bare name, so its stored spec is what it always was). It is the pane's argv[0] and is stored with the pane.
   */
  exe?: string;
  /**
   * Pi only, and set only by main from the session's record (never taken from the renderer): the tools the terminal
   * view starts with. Required for a Pi terminal; never stored with the window.
   */
  toolAccess?: PiToolAccess;
  /**
   * Grok only, and set only by main from the executable rule: the executable is the older Cursor agent, which takes
   * `--resume <uuid>` (a new chat under that id, or the one it has) and nothing of grok's argv. Never stored with the
   * pane: nothing resumes a grok window in place, and a reader that ever does must classify the executable again.
   */
  legacyCursorAgent?: true;
  /**
   * The PATH the pane of a remote host starts with, set by main alone ({@link cleanHostPath}); never stored with the
   * pane. Absent on this computer and with a helper that does not send one.
   */
  path?: string;
}

/** Why an Antigravity session never runs as a terminal window (decision Q5). */
export const AGY_NO_TERMINAL = 'an Antigravity session has no terminal view: it runs in its agent tab only';

/** Whether a harness's session can run as its own terminal UI in a terminal tab: every one but agy (Q5). */
export function harnessHasTerminalView(harness: HarnessId): boolean {
  switch (harness) {
    case 'claude':
    case 'codex':
    case 'pi':
    case 'grok':
      return true;
    case 'agy':
      return false;
    default:
      return unknownHarness(harness);
  }
}

/**
 * Whether ONE session of the harness can be switched between its native pane and its terminal view (the pane's
 * "Switch to the harness terminal view", the terminal bar's "Native view"): Claude, Codex and Pi. agy has no terminal
 * view. Grok has both a native pane and a terminal pane, but a conversation stays in the one it was opened in: no
 * switch is offered, and main's one-writer rule refuses the other view while one holds the session.
 */
export function harnessSwitchesViews(harness: HarnessId): boolean {
  switch (harness) {
    case 'claude':
    case 'codex':
    case 'pi':
      return true;
    case 'agy':
    case 'grok':
      return false;
    default:
      return unknownHarness(harness);
  }
}

/** What a harness session id may look like: it can never start with `-` and never holds shell metacharacters. */
export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The most the daemon keeps of a pane's resume spec (cockpit-mux `MaxResumeSpec`). */
export const MAX_RESUME_SPEC_BYTES = 4096;
/** The longest grok executable path that is stored and launched. */
export const MAX_GROK_EXE_LENGTH = 1024;
export const GROK_SPEC_TOO_LARGE = "this folder's path is too long to remember the session";
export const unusableExe = (name: string): string =>
  `${name} was found at a path the cockpit cannot launch (it must be absolute, at most 1024 characters, with no control character and no "=")`;
export const GROK_EXE_UNUSABLE = unusableExe('grok');

/**
 * Whether a path can be launched as the pane's program. The pane's process is `/usr/bin/env ... <tail>`, and
 * `env` reads an operand holding `=` before the program name as an assignment, which would make the next argument
 * (`-s`, `--resume`) the program.
 */
export function isLaunchableExe(exe: unknown): exe is string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
  return typeof exe === 'string' && exe.startsWith('/') && exe.length <= MAX_GROK_EXE_LENGTH && !/[=\u0000-\u001f\u007f]/.test(exe);
}

/** The longest PATH given to a harness pane on a remote host. */
export const MAX_HOST_PATH_LENGTH = 8192;

/**
 * A host's login-shell PATH as a harness pane there may get it: its absolute entries only. Undefined (the pane keeps
 * the daemon's own) for anything but a string of at most {@link MAX_HOST_PATH_LENGTH} characters with no NUL or
 * control character, and when no absolute entry is left.
 */
export function cleanHostPath(raw: unknown): string | undefined {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
  if (typeof raw !== 'string' || raw.length > MAX_HOST_PATH_LENGTH || /[\u0000-\u001f\u007f]/.test(raw)) return undefined;
  return raw.split(':').filter((entry) => entry.startsWith('/')).join(':') || undefined;
}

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
  if (spec.legacyCursorAgent !== undefined && (spec.harness !== 'grok' || spec.legacyCursorAgent !== true)) {
    throw new Error('only a grok terminal can run the older Cursor agent');
  }
  if (spec.exe !== undefined && !isLaunchableExe(spec.exe)) throw new Error(unusableExe(spec.harness));
  if (resume !== undefined && newSessionId !== undefined) throw new Error('resume and a new session id are exclusive');
  if (resume !== undefined && (typeof resume !== 'string' || !SESSION_ID_RE.test(resume))) throw new Error('invalid session id');
  if (newSessionId !== undefined && (typeof newSessionId !== 'string' || !UUID_RE.test(newSessionId))) {
    throw new Error('invalid session id');
  }
  const harness = spec.harness;
  // A spec naming its executable stores it with the pane, so the daemon's size limit is checked before any pane exists.
  const recorded = resume ?? newSessionId;
  if (spec.exe !== undefined && recorded !== undefined && encodedSpec(spec, recorded).byteLength > MAX_RESUME_SPEC_BYTES) {
    throw new Error(GROK_SPEC_TOO_LARGE);
  }
  switch (harness) {
    case 'claude': {
      const claude = spec.exe ?? 'claude';
      if (resume !== undefined) return [claude, '--resume', resume];
      if (newSessionId !== undefined) return [claude, '--session-id', newSessionId];
      return [claude];
    }
    case 'codex': {
      if (newSessionId !== undefined) throw new Error('only claude records a new session id');
      const codex = spec.exe ?? 'codex';
      return resume !== undefined ? [codex, 'resume', resume] : [codex];
    }
    case 'pi': {
      // `--session-id` opens exactly that id in this directory or creates it; never `--session` (a partial match,
      // other directories, a fork prompt). The level is the session's record, filled in by main.
      if (!isPiToolAccess(spec.toolAccess)) throw new Error("a Pi terminal's tool level is set by main");
      const id = resume ?? newSessionId;
      if (id !== undefined && !isPiSessionId(id)) throw new Error('invalid session id');
      return [spec.exe ?? 'pi', ...(id !== undefined ? ['--session-id', id] : []), ...(spec.toolAccess === 'tools-read-only' ? PI_READ_ONLY_ARGS : [])];
    }
    case 'agy':
      // Refused, not merely unlisted (decision Q5, A5): agy does not see that the cockpit holds a session, so its own
      // terminal UI on one would be a second writer, which loses a turn.
      throw new Error(AGY_NO_TERMINAL);
    case 'grok': {
      // Exactly `-s <new uuid>` or `-r <uuid>`: no other flag and no positional word (grok takes one as a prompt).
      // The older Cursor agent knows neither (it too takes a positional word as a paid prompt): exactly
      // `--resume <uuid>`, which starts a chat under a new id and opens the one it has, and no update flag.
      if (!isLaunchableExe(spec.exe)) throw new Error(GROK_EXE_UNUSABLE);
      const id = resume ?? newSessionId;
      if (!isGrokSessionId(id)) throw new Error('invalid session id');
      if (spec.legacyCursorAgent === true) return [spec.exe, '--resume', id];
      return [spec.exe, resume !== undefined ? '-r' : '-s', id];
    }
    default:
      return unknownHarness(harness);
  }
}

/** What the mux daemon stores for a harness pane: opaque to it, parsed and re-validated here. */
interface StoredResumeSpec {
  v: 1;
  harness: HarnessId;
  sessionId: string;
  cwd: string;
  /** Optional, so the version stays 1; an older build reads only the three fields above. */
  exe?: string;
}

function encodedSpec(spec: HarnessTerminalSpec, sessionId: string): Uint8Array {
  const stored: StoredResumeSpec = {
    v: 1,
    harness: spec.harness,
    sessionId,
    cwd: spec.cwd,
    ...(spec.exe !== undefined ? { exe: spec.exe } : {}),
  };
  return new TextEncoder().encode(JSON.stringify(stored));
}

/**
 * The resume spec for a window that records its session (an existing session, or a new Claude
 * session started with a known id). A new Codex window records nothing, so it has none.
 */
export function encodeResumeSpec(spec: HarnessTerminalSpec): Uint8Array | undefined {
  const sessionId = spec.resume ?? spec.newSessionId;
  if (sessionId === undefined) return undefined;
  return encodedSpec(spec, sessionId);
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
      // Read back for grok alone. A remote Claude, Codex or Pi spec stores one too, but it is never used: a resume
      // resolves it again on the host, and nothing may make a local window run a stored path.
      ...(parsed.harness === 'grok' ? { exe: parsed.exe as string } : {}),
    };
    // Validation only: a Pi level is never stored with the window; main fills it from the record before a start.
    harnessTerminalTail(spec.harness === 'pi' ? { ...spec, toolAccess: 'tools-read-only' } : spec);
    return spec;
  } catch {
    return null;
  }
}
