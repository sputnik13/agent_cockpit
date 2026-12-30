/**
 * The main-side gate in front of every harness terminal window (docs/design/unified-tabs.md
 * "Launch and consent"). The renderer names a harness, a directory and a session id; nothing
 * else is trusted: the backend must be able to run a harness window, the directory must already be approved for
 * that harness (the same record `agent:start` answers to, resolved to its real path once), and the command is
 * built and validated by the backend from the returned spec.
 *
 * A window on a remote host is checked on THAT host ({@link HarnessHost}): the directory against the approval
 * recorded for that host, and the executable found there, never this computer's approval or bare name. A remote
 * provider with no host checks is refused.
 *
 * Grok (docs/design/unified-tabs.md "Grok in a terminal tab") is gated further, all of it here: main picks a new
 * session's id and finds the executable itself, and an earlier session is started only when no pane, broker or other
 * open holds it and grok's own list for the directory returns its id (grok does not refuse an id it does not have:
 * `-r` silently starts another session). Each of those reads fails closed. A session a native grok agent tab holds
 * is held too (one writer per grok session, both ways): its broker, its remembered tab while the broker is gone (a
 * restore starts it again) and a native start of it in flight.
 *
 * A host whose only grok is the older Cursor agent (the executable rule marks it `legacyCursorAgent`) runs it here
 * with its own argv (`<exe> --resume <id>`, an id main picks), under the same consent. NEW sessions only: it has no
 * session list to check an earlier id against, and its `--resume` of an id it does not have (or from another folder)
 * silently opens an empty chat, so a request naming one is refused.
 */
import { HARNESS_IDS, type HarnessId } from '@shared/agent/types';
import { AGY_NO_TERMINAL, harnessHasTerminalView, harnessTerminalTail, type HarnessTerminalSpec } from '@shared/agent/terminalCommand';
import type { HarnessTerminalInfo, HarnessTerminalSupport, ResumeExpectation } from '@shared/providers/types';
import type { PiToolAccess } from '@shared/agent/permissions';
import { isGrokSessionId } from '@shared/agent/grok';
import { consentedRoot, LOCAL_SCOPE, type ConsentScope, type ConsentStore } from '../agent/consent';
import { GROK_NOT_FOUND } from '../agent/grokExe';

/**
 * The tool level of a Pi session's terminal view: the record of the agent tab that holds that session (read-only when
 * it cannot be read), the default when no tab holds it. Never taken from the renderer.
 */
export type PiLevelOf = (sessionId: string | undefined) => PiToolAccess;

/** A harness found on its host: the executable, and on a remote host the PATH its pane starts with. */
export interface HarnessExe {
  exe: string;
  path?: string;
  /** grok only: the executable is the older Cursor agent, which runs only in a terminal tab, with its own argv. */
  legacyCursorAgent?: true;
}

/** What a window on a remote host is checked with. */
export interface HarnessHost {
  /** Where the host's approvals are recorded and its directories resolved. */
  scope: ConsentScope;
  /** The harness executable on the host. Rejects when it is not found or cannot be asked. */
  findExe(harness: HarnessId): Promise<HarnessExe>;
}

export const HARNESS_HOST_UNCHECKED = "this terminal's host could not be checked, so no harness was started there";

/** The host checks of a provider: required for a remote one, ignored for this computer's (which has none). */
function hostChecks(provider: { kind?: string }, host: HarnessHost | undefined): HarnessHost | undefined {
  if (provider.kind !== 'remote') return undefined;
  if (!host) throw new Error(HARNESS_HOST_UNCHECKED);
  return host;
}

/** What a grok open needs beyond the other harnesses', for one project's presence. */
export interface GrokOpenDeps {
  /** The grok executable on the session's host, or null. Nothing is run. */
  findExe(): Promise<HarnessExe | null>;
  newId(): string;
  /** Every terminal pane of the host's daemon with a session, of any project. Rejects when it cannot be read. */
  terminals(): Promise<Array<{ harness: string; sessionId: string }>>;
  /** Every broker the presence's helper lists. Rejects when it cannot be asked. */
  brokers(): Promise<Array<{ harness: string; sessionId: string | null }>>;
  /** grok's list for the directory on the session's host. Rejects when it cannot be read. */
  listSessions(cwd: string): Promise<Array<{ id: string }>>;
  /**
   * Every remembered, not closed agent tab's harness session of this profile (any project, any host): a native grok
   * tab holds its session while its broker is gone too, because a restore or a Restart starts it again. Throws when
   * the tab memory cannot be read.
   */
  remembered(): Array<{ harness: string; sessionId: string }>;
  /** A native start of the grok session under a new agent tab is in flight. */
  starting(id: string): boolean;
}

export const GROK_HELD = 'this grok session is already open in a terminal tab; show that tab instead';
export const GROK_HELD_NATIVE = 'this grok session is open in an agent tab; use that tab, or close it first';
export const GROK_HOLDERS_UNREADABLE = 'grok was not started: the cockpit could not check which tabs hold this session';
export const GROK_LIST_UNREADABLE = "grok was not started: grok's session list could not be read";
export const GROK_SESSION_NOT_LISTED =
  'grok lists no conversation for this session in this folder, so it was not started: start a new one instead';
export const GROK_NO_EARLIER_SESSION =
  'the older Cursor agent on this host cannot open an earlier session: nothing can check that it exists';
export const GROK_NO_RESUME = 'a grok terminal cannot be resumed in place: close it and open the session from New agent';

/**
 * The grok sessions an open is starting now. Held from before the holder check until the pane exists (or the open
 * failed): a second open of the same id would otherwise read no holder.
 */
const grokStarting = new Set<string>();

/** The grok sessions a terminal open is starting now: a native start counts them as held (`grokTerminals` in main's agent wiring). */
export const grokTerminalStarting = (): string[] => [...grokStarting];

/** Call once the pane of a guarded spec exists, or its create failed. A no-op for every other spec. */
export function releaseHarnessSpec(spec: HarnessTerminalSpec | undefined): void {
  if (spec?.harness === 'grok' && spec.resume !== undefined) grokStarting.delete(spec.resume);
}

const reasonOf = (err: unknown): string => (err instanceof Error && err.message ? ` (${err.message})` : '');

/** Refuses unless the earlier session is free and grok lists it for this directory (the older Cursor agent: free). */
async function checkGrokResume(deps: GrokOpenDeps, id: string, cwd: string): Promise<void> {
  const holds = (h: { harness: string; sessionId: string | null }): boolean => h.harness === 'grok' && h.sessionId === id;
  let pane: boolean;
  let native: boolean;
  try {
    pane = (await deps.terminals()).some(holds);
    native = deps.starting(id) || (await deps.brokers()).some(holds) || deps.remembered().some(holds);
  } catch (err) {
    throw new Error(`${GROK_HOLDERS_UNREADABLE}${reasonOf(err)}`);
  }
  if (pane) throw new Error(GROK_HELD);
  if (native) throw new Error(GROK_HELD_NATIVE);
  let listed: boolean;
  try {
    listed = (await deps.listSessions(cwd)).some((s) => s.id === id);
  } catch (err) {
    throw new Error(`${GROK_LIST_UNREADABLE}${reasonOf(err)}`);
  }
  if (!listed) throw new Error(GROK_SESSION_NOT_LISTED);
}

export async function guardHarnessSpec(
  provider: { kind?: string; harnessTerminalSupport(): Promise<HarnessTerminalSupport> },
  raw: unknown,
  store: ConsentStore,
  piLevel?: PiLevelOf,
  grok?: GrokOpenDeps,
  host?: HarnessHost,
): Promise<HarnessTerminalSpec | undefined> {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object') throw new Error('invalid harness terminal request');
  const r = raw as Record<string, unknown>;
  const harness = r['harness'];
  if (typeof harness !== 'string' || !(HARNESS_IDS as readonly string[]).includes(harness)) {
    throw new Error('unknown harness');
  }
  if (typeof r['cwd'] !== 'string') throw new Error('a harness terminal needs a directory');
  if (r['resume'] !== undefined && typeof r['resume'] !== 'string') throw new Error('invalid session id');
  if (r['newSessionId'] !== undefined && typeof r['newSessionId'] !== 'string') throw new Error('invalid session id');
  if (r['toolAccess'] !== undefined) throw new Error("a terminal's tool level is set by main");
  // Before consent or any window: an agy session has no terminal view (decision Q5), not merely none listed.
  if (!harnessHasTerminalView(harness as HarnessId)) throw new Error(AGY_NO_TERMINAL);
  if (harness === 'pi' && !piLevel) throw new Error('this terminal cannot run Pi');
  if (harness === 'grok') {
    if (!grok) throw new Error('this terminal cannot run grok');
    // The id of a new session and the executable are main's: a request naming either, or anything else, is refused.
    if (Object.keys(r).some((k) => k !== 'harness' && k !== 'cwd' && k !== 'resume')) {
      throw new Error('a grok terminal request names a directory and, for an earlier session, its id');
    }
  }
  const remote = hostChecks(provider, host);
  if (!(await provider.harnessTerminalSupport()).open) {
    throw new Error('this project cannot run a harness in a terminal window');
  }
  // The real path is resolved once and used from here on: a symlink swapped later cannot redirect the harness.
  const cwd = await consentedRoot(store, harness as HarnessId, r['cwd'], remote?.scope ?? LOCAL_SCOPE);
  const spec: HarnessTerminalSpec = {
    harness: harness as HarnessId,
    cwd,
    ...(r['resume'] !== undefined ? { resume: r['resume'] as string } : {}),
    ...(r['newSessionId'] !== undefined ? { newSessionId: r['newSessionId'] as string } : {}),
  };
  if (spec.harness === 'grok') return grokSpec(grok!, spec);
  if (spec.harness === 'pi') spec.toolAccess = piLevel!(spec.resume ?? spec.newSessionId);
  // Asked only of an approved directory. A local window runs by bare name, its stored spec unchanged.
  if (remote) Object.assign(spec, await remote.findExe(spec.harness));
  harnessTerminalTail(spec); // refuse a bad session id here, before any window or process exists
  return spec;
}

/** The grok spec of an approved request: the executable, then either a new id or the checked earlier one. */
async function grokSpec(grok: GrokOpenDeps, spec: HarnessTerminalSpec): Promise<HarnessTerminalSpec> {
  const { resume } = spec;
  if (resume !== undefined && !isGrokSessionId(resume)) throw new Error('invalid session id');
  const found = await grok.findExe();
  if (found === null) throw new Error(GROK_NOT_FOUND);
  if (resume !== undefined && found.legacyCursorAgent) throw new Error(GROK_NO_EARLIER_SESSION);
  const full: HarnessTerminalSpec = { ...spec, ...found, ...(resume === undefined ? { newSessionId: grok.newId() } : {}) };
  harnessTerminalTail(full); // the path, the id and the stored spec's size, before any pane exists
  if (resume === undefined) return full;
  if (grokStarting.has(resume)) throw new Error(GROK_HELD);
  grokStarting.add(resume);
  try {
    await checkGrokResume(grok, resume, full.cwd);
  } catch (err) {
    grokStarting.delete(resume);
    throw err;
  }
  return full;
}

/**
 * Resume a recovered harness window: the recorded directory must still be approved, and the process is started in
 * the consent-resolved real path (not the stored, unchecked one). The provider reads the stored spec again when it
 * builds the command; `expected` makes it refuse if that second read names another harness or session.
 */
export async function resumeHarnessGuarded(
  provider: {
    kind?: string;
    harnessTerminalInfo(id: string): Promise<HarnessTerminalInfo | null>;
    resumeHarnessTerminal(id: string, expected?: ResumeExpectation): Promise<void>;
  },
  id: string,
  store: ConsentStore,
  piLevel?: PiLevelOf,
  host?: HarnessHost,
): Promise<void> {
  const remote = hostChecks(provider, host);
  const info = await provider.harnessTerminalInfo(id);
  if (!info) throw new Error('this terminal has no recorded harness session to resume');
  if (!harnessHasTerminalView(info.harness)) throw new Error(AGY_NO_TERMINAL);
  // No resume in place for grok: nothing here checks that grok still lists the session, and `-r` of one it does not
  // have silently starts another.
  if (info.harness === 'grok') throw new Error(GROK_NO_RESUME);
  if (info.harness === 'pi' && !piLevel) throw new Error('this terminal cannot run Pi');
  const cwd = await consentedRoot(store, info.harness, info.cwd, remote?.scope ?? LOCAL_SCOPE);
  // The rule runs again on the host: the path stored with the pane is never used.
  const found = remote ? await remote.findExe(info.harness) : undefined;
  await provider.resumeHarnessTerminal(id, {
    ...found,
    harness: info.harness,
    sessionId: info.sessionId,
    cwd,
    ...(info.harness === 'pi' ? { toolAccess: piLevel!(info.sessionId || undefined) } : {}),
  });
}
