import { createInterface } from 'node:readline';
import type { AgentSessionInfo, HarnessId, MentionSearch } from '@shared/agent/types';
import type { NamedProfileHarness } from '@shared/agent/launchProfiles';
import { isAgySessionId } from '@shared/agent/agy';
import { checkMentionFiles } from '@shared/agent/mention';
import { HELPER_TOO_OLD_FOR_SESSION_ACTIONS, isSessionAction, withActions, type AgentSessionAction } from '@shared/agent/sessionActions';
import { BROKER_ID_RE, PROFILE_HASH_RE, launchProfileBrokerNamespace } from './profile';
import { FrameError, FrameParser, type BrokerEvent, type BrokerReply } from './frames';
import type { BrokerChannel, BrokerSpawn } from './spawn';
import { HistoryReadError } from '../historyFailure';

/** What the helper's `agent-start` reads on stdin: the helper builds argv and env itself. */
export interface BrokerSpec {
  harness: HarnessId;
  projectRoot: string;
  dir: string;
  sessionId: string;
  resume: boolean;
  projectId: string;
  profileHash: string;
  /** A label the app shows for the session; the helper stores and lists it. */
  title?: string;
  trustKeys?: string[];
  trustLevel?: string;
  /**
   * Claude: start the binary allowing bypass mode. Sent only when true: a helper older than this
   * field refuses a spec that names it, so every other start works with it unchanged.
   */
  allowBypass?: boolean;
  /**
   * How long the broker may sit unattached and quiet before it ends itself: minutes, or -1 for never. Sent only when
   * it is not the helper's default (0): a helper older than this field refuses a spec that names it.
   */
  idleMinutes?: number;
  /** Pi only: the tools it is started with (the helper adds the read-only flags for `tools-read-only`). */
  toolAccess?: string;
  /** Pi and Claude (and required for both): the oldest `pi --version` / `claude --version` the helper starts. */
  minVersion?: string;
  /**
   * Claude only: the session this new one is a fork of (`--resume` of it with `--fork-session`; `sessionId` is the
   * new session's). Sent only for a fork: a helper older than this field refuses a spec that names it.
   */
  forkFrom?: string;
}

/** The launch host's directory binding. This is separate from the broker app-profile hash. */
export interface BrokerLaunchProfileHome {
  home: string;
  identity: string;
}

export interface BrokerListing {
  id: string;
  sessionId: string;
  projectId: string;
  root: string;
  title: string;
  /** Codex: the project paths the app-server was started trusting, and the level (empty: none). */
  trustKeys: string[] | null;
  trustLevel: string;
  /** Claude: the binary was started allowing bypass mode (absent from an older helper: not allowed). */
  allowBypass?: boolean;
  harness: string;
  startedAt: string;
  pid: number;
  live: boolean;
  reachable: boolean;
  attached: boolean;
  exited: boolean;
  exitCode: number;
  nextSeq: number;
  launchProfile?: BrokerLaunchProfileHome;
}

/**
 * A stop of a broker that had to SIGKILL its binary, as `agent-list` reports it (`stopRecords`, kept 7 days): a
 * command the binary was running may still run. Keyed by `id` and `stoppedAt` (a later stop of the id replaces it).
 */
export interface BrokerStopRecord {
  id: string;
  harness: string;
  projectId: string;
  sessionId: string;
  stoppedAt: string;
  /** The stop had to SIGKILL the harness. */
  killed: boolean;
  /** Why the broker stopped the harness itself, when it says ({@link STOP_REASON_BACKGROUND_BOUND}); else ''. */
  reason: string;
}

/**
 * The helper's `stopReasonBackgroundBound`: a grok broker with no view attached and background work running for its
 * whole hard bound ended grok itself. Recorded although nothing was killed.
 */
export const STOP_REASON_BACKGROUND_BOUND = 'background-bound';

/** The well-formed stop records of an `agent-list` answer (an older helper sends none; a malformed one is skipped). */
export function parseStopRecords(value: unknown): BrokerStopRecord[] {
  if (!Array.isArray(value)) return [];
  const out: BrokerStopRecord[] = [];
  for (const r of value as unknown[]) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const text = (k: string): string | null => (typeof o[k] === 'string' ? (o[k] as string) : null);
    const id = text('id');
    const stoppedAt = text('stoppedAt');
    const killed = o['killed'] === true;
    // Only a reason this build knows makes a record of a stop that killed nothing.
    const reason = text('reason') === STOP_REASON_BACKGROUND_BOUND ? STOP_REASON_BACKGROUND_BOUND : '';
    if (!id || !stoppedAt || (!killed && !reason)) continue;
    out.push({ id, harness: text('harness') ?? '', projectId: text('projectId') ?? '', sessionId: text('sessionId') ?? '', stoppedAt, killed, reason });
  }
  return out;
}

export type BrokerErrorCode = 'spawn' | 'timeout' | 'refused' | 'protocol' | 'closed';

/**
 * A helper that predates a subcommand does not report an unknown one: it falls through to its
 * request server, which logs its own banner on stderr and ends when its input does. So an
 * ended-without-output channel, or that banner, reads as "not there".
 */
export function isUnknownCommand(err: unknown): boolean {
  return err instanceof BrokerError && (err.code === 'closed' || (err.code === 'refused' && /remote-helper: /.test(err.message)));
}

/** The usage refusal of `agent-threads` (a harness or an argument this helper does not take). */
const isThreadsUsage = (err: unknown): boolean =>
  err instanceof BrokerError && err.code === 'refused' && /usage: agent-threads /.test(err.message);

/** What a rename on a host whose helper predates `agent-rename` says. */
export const HELPER_TOO_OLD_TO_RENAME = "the project's remote helper is too old to rename sessions; update the remote helper by reconnecting the project";

/** What agy's earlier-sessions list, fork and plan limits say on a host whose helper predates them (wave A3). */
export const HELPER_TOO_OLD_FOR_AGY_LIST =
  "This host's helper is older than this app and cannot list earlier Antigravity sessions. Reconnect the project to update it.";
export const HELPER_TOO_OLD_FOR_AGY_FORK =
  "This host's helper is older than this app and cannot fork an Antigravity session. Reconnect the project to update it.";
export const HELPER_TOO_OLD_FOR_AGY_USAGE = "This host's helper is older than this app and cannot read agy's plan limits.";

/** One window of `agy usage` as the helper prints it: the fraction left (0 to 1) and when it resets (epoch seconds). */
export interface AgyUsageWindow {
  remaining: number;
  resetsAt?: number;
}
/** One model group of `agy usage` (its name, the models it names, and its two windows), figures only. */
export interface AgyUsageGroup {
  name: string;
  models: string[];
  fiveHour?: AgyUsageWindow;
  weekly?: AgyUsageWindow;
}

const AGY_USAGE_GROUPS_MAX = 20;
const AGY_USAGE_MODELS_MAX = 50;

function agyUsageWindow(v: unknown): AgyUsageWindow | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const remaining = o['remaining'];
  if (typeof remaining !== 'number' || !Number.isFinite(remaining)) return undefined;
  const at = o['resetsAt'];
  return { remaining: Math.min(1, Math.max(0, remaining)), ...(typeof at === 'number' && Number.isFinite(at) && at > 0 ? { resetsAt: Math.floor(at) } : {}) };
}

/**
 * The helper's `agent-usage agy` answer, checked again: at most 20 groups, names plain text. A group with no window this
 * reads is KEPT (so "the only group" is honest when the model's group is picked; `agy/limits.ts` `groupOf`).
 */
export function parseAgyUsage(groups: unknown): AgyUsageGroup[] {
  if (!Array.isArray(groups)) throw new BrokerError('protocol', 'agent-usage answered with something else');
  const out: AgyUsageGroup[] = [];
  for (const raw of groups.slice(0, AGY_USAGE_GROUPS_MAX)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const g = raw as Record<string, unknown>;
    const fiveHour = agyUsageWindow(g['fiveHour']);
    const weekly = agyUsageWindow(g['weekly']);
    const name = typeof g['name'] === 'string' ? g['name'].slice(0, 100) : '';
    const models = Array.isArray(g['models'])
      ? (g['models'] as unknown[]).filter((m): m is string => typeof m === 'string' && m.length > 0 && m.length <= 100).slice(0, AGY_USAGE_MODELS_MAX)
      : [];
    out.push({ name, models, ...(fiveHour ? { fiveHour } : {}), ...(weekly ? { weekly } : {}) });
  }
  return out;
}

/** What a file search on a host whose helper predates `agent-files` says. */
export const HELPER_TOO_OLD_FOR_FILES = "This host's helper is older than this app and cannot search files. Reconnect the project to update it.";

export class BrokerError extends Error {
  constructor(
    readonly code: BrokerErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** A broker that went away before a stop or write reached it: the helper's own words, or its metadata file already gone. */
export const isNoSuchBroker = (err: unknown): boolean =>
  err instanceof BrokerError && /no such broker|no such file or directory/i.test(err.message);

export interface AttachHandlers {
  /** Called after `attach()` has resolved, never before, in the order the broker sent. */
  onEvent(event: BrokerEvent): void;
  /**
   * An attach that had resolved has ended: the bridge exited, the connection dropped, or
   * the stream broke (`reason`). The session lives on. Never called for an attach that
   * was rejected.
   */
  onClose(reason?: string): void;
}

export interface BrokerAttach {
  reply: BrokerReply;
  /** One input line for the harness (a newline is added; one inside the line is refused). */
  send(line: string): void;
  /** Detaches; the session keeps running. Input already sent is delivered first. */
  close(): void;
}

const COMMAND_TIMEOUT_MS = 30_000;
const MAX_OUTPUT = 8 << 20;
const SCOPED_COMMANDS = new Set([
  'agent-start', 'agent-list', 'agent-stop', 'agent-session', 'agent-bridge', 'agent-collect',
  'agent-profile-trust', 'agent-profile-threads', 'agent-profile-account', 'agent-profile-login',
  'agent-profile-claude-session', 'agent-profile-claude-login', 'agent-profile-pi-history', 'agent-profile-pi-login',
  'agent-profile-grok-login', 'agent-profile-agy-login', 'agent-profile-claude-terminal', 'agent-profile-terminal',
  'agent-profile-agy-fork', 'agent-profile-agy-usage', 'agent-files',
]);
/** After a detach, how long the bridge has to finish on its own before it is ended. */
const CLOSE_GRACE_MS = 2000;

function validProfileLoginUrl(value: string, origin: string, pathname: string): boolean {
  if (value.length > 4096 || !/^[!-~]+$/u.test(value) || !value.startsWith(`${origin}${pathname}?`)) return false;
  try {
    const url = new URL(value);
    return url.origin === origin && url.pathname === pathname && !!url.search && !url.hash;
  } catch {
    return false;
  }
}

function validAntigravityLoginUrl(value: string): boolean {
  if (!validProfileLoginUrl(value, 'https://accounts.google.com', '/o/oauth2/auth')) return false;
  const query = new URL(value).searchParams;
  const scopes = [
    'https://www.googleapis.com/auth/aicode',
    'https://www.googleapis.com/auth/cclog',
    'https://www.googleapis.com/auth/cloud-platform',
    'https://www.googleapis.com/auth/experimentsandconfigs',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/userinfo.profile',
    'openid',
  ];
  // Match the public request parameters checked by the host helper.
  const required = {
    redirect_uri: 'https://antigravity.google/oauth-callback',
    client_id: '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com',
    response_type: 'code',
  };
  const foundScopes = query.get('scope')?.trim().split(/\s+/u).sort();
  return Object.entries(required).every(([key, expected]) => query.getAll(key).length === 1 && query.get(key) === expected) &&
    query.getAll('scope').length === 1 && foundScopes?.length === scopes.length &&
    scopes.every((scope, index) => scope === foundScopes[index]);
}

function validGrokLoginUrl(value: string): boolean {
  const origin = 'https://cursor.com';
  if (!validProfileLoginUrl(value, origin, '/api/auth/login')) return false;
  const fields = new URL(value).searchParams;
  const redirects = fields.getAll('redirect_uri');
  const route = redirects[0];
  if (redirects.length !== 1 || !route?.startsWith('/loginDeepControl?') || fields.size !== 1 + fields.getAll('force_authkit').length ||
    fields.getAll('force_authkit').length > 1) return false;
  const redirect = new URL(route, origin);
  const target = redirect.searchParams.getAll('redirectTarget');
  const allowed = ['challenge', 'mode', 'redirectTarget', 'signInStarted', 'supportsSelectedTeamLogin', 'surface', 'uuid'];
  const fixedFields = [...redirect.searchParams.keys()].every((name) => allowed.includes(name) && redirect.searchParams.getAll(name).length === 1);
  return fixedFields && redirect.origin === origin && redirect.pathname === '/loginDeepControl' && !redirect.hash && target.length === 1 && target[0] === 'cli';
}

/**
 * Stateless: every call asks the helper, which owns the sessions (H12). Nothing is kept
 * between calls except an open attach the caller holds.
 */
export class BrokerClient {
  readonly namespace: string;

  constructor(
    private readonly spawn: BrokerSpawn,
    readonly profile: string,
    private readonly timeoutMs = COMMAND_TIMEOUT_MS,
    private readonly launchProfile?: BrokerLaunchProfileHome,
    private readonly assertCurrent?: () => void,
  ) {
    if (!PROFILE_HASH_RE.test(profile)) throw new BrokerError('protocol', 'bad profile hash');
    this.namespace = launchProfile ? launchProfileBrokerNamespace(profile, launchProfile.home, launchProfile.identity) : profile;
  }

  /** Restrict a profile-bound client to operations that have a scoped host path. */
  forLaunchProfile({ home, identity }: BrokerLaunchProfileHome, assertCurrent?: () => void): BrokerClient {
    return new BrokerClient(this.spawn, this.profile, this.timeoutMs, { home, identity }, this.assertCurrent ?? assertCurrent);
  }

  async start(id: string, spec: BrokerSpec, beforeWrite?: () => void): Promise<{ id: string; pid: number }> {
    this.checkId(id);
    if (spec.profileHash !== this.profile) throw new BrokerError('protocol', 'the spec belongs to another profile');
    // Only the known fields: the helper refuses a spec with anything else.
    const body: BrokerSpec = {
      harness: spec.harness,
      projectRoot: spec.projectRoot,
      dir: spec.dir,
      sessionId: spec.sessionId,
      resume: spec.resume,
      projectId: spec.projectId,
      profileHash: spec.profileHash,
      ...(this.launchProfile ? { launchProfile: this.launchProfile } : {}),
      ...(spec.title ? { title: spec.title } : {}),
      ...(!this.launchProfile && spec.trustKeys ? { trustKeys: spec.trustKeys } : {}),
      ...(!this.launchProfile && spec.trustLevel ? { trustLevel: spec.trustLevel } : {}),
      ...(spec.allowBypass === true ? { allowBypass: true } : {}),
      ...(typeof spec.idleMinutes === 'number' && Number.isInteger(spec.idleMinutes) && spec.idleMinutes !== 0
        ? { idleMinutes: spec.idleMinutes }
        : {}),
      ...(spec.toolAccess ? { toolAccess: spec.toolAccess } : {}),
      ...(spec.minVersion ? { minVersion: spec.minVersion } : {}),
      // A Claude fork: the helper builds `--resume=<forkFrom> --fork-session --session-id=<sessionId>`.
      ...(spec.forkFrom ? { forkFrom: spec.forkFrom } : {}),
    };
    const r = await this.run(['agent-start', '--id', id], JSON.stringify(body), beforeWrite);
    if (r.ok !== true || r.id !== id || !Number.isInteger(r.pid)) throw new BrokerError('protocol', 'agent-start answered with something else');
    return { id, pid: r.pid as number };
  }

  /**
   * The executable of `harness` on this helper's host, or null. `envPath` is the PATH it was looked for with, as the
   * helper sent it (unvalidated; absent from an older helper). For grok alone, a host whose only grok is the older
   * Cursor agent answers no `path` and the agent's path as `legacyCursorAgent` (absent from an older helper, which
   * never finds it): it comes back marked, for a terminal tab only.
   */
  async which(harness: HarnessId): Promise<{ exe: string; envPath?: unknown; legacyCursorAgent?: true } | null> {
    const r = await this.run(['agent-which', harness]);
    if (typeof r.path !== 'string') throw new BrokerError('protocol', 'agent-which answered with something else');
    if (r.path !== '') return { exe: r.path, envPath: r.envPath };
    const legacy = r.legacyCursorAgent;
    if (harness === 'grok' && typeof legacy === 'string' && legacy !== '') return { exe: legacy, envPath: r.envPath, legacyCursorAgent: true };
    return null;
  }

  async list(): Promise<BrokerListing[]> {
    return (await this.listing()).brokers;
  }

  /** {@link list}, with the stop records the helper keeps (`stopRecords`; none from a helper older than them). */
  async listing(): Promise<{ brokers: BrokerListing[]; stopRecords: BrokerStopRecord[] }> {
    const r = await this.run(['agent-list', '--profile', this.namespace]);
    if (!Array.isArray(r.brokers)) throw new BrokerError('protocol', 'agent-list returned no list');
    return { brokers: r.brokers as BrokerListing[], stopRecords: parseStopRecords(r.stopRecords) };
  }

  async stop(id: string): Promise<void> {
    this.checkId(id);
    await this.run(['agent-stop', '--profile', this.namespace, '--id', id]);
  }

  /**
   * Codex: the process-only trust override a session in `root` must start with, worked out by the
   * helper next to the binary (a read of the user's own codex config), so a remote helper decides
   * about its own files.
   */
  async trustPlan(root: string): Promise<{
    override: { key: string; level: 'trusted' | 'untrusted' } | null;
    keys: string[];
    level: 'trusted' | 'untrusted';
    rejection?: string;
  }> {
    const r = this.launchProfile
      ? await this.runProfileCommand('agent-profile-trust', { profile: this.launchProfile, cwd: root })
      : await this.run(['agent-trust', '--root', root]);
    const level = r.level;
    const override = r.override as { key?: unknown; level?: unknown } | null;
    const okLevel = (v: unknown): v is 'trusted' | 'untrusted' => v === 'trusted' || v === 'untrusted';
    if (!okLevel(level) || !Array.isArray(r.keys) || !(r.keys as unknown[]).every((k) => typeof k === 'string')) {
      throw new BrokerError('protocol', 'agent-trust answered with something else');
    }
    if (override !== null && !(typeof override?.key === 'string' && okLevel(override.level))) {
      throw new BrokerError('protocol', 'agent-trust answered with something else');
    }
    return {
      override: override === null ? null : { key: override.key as string, level: override.level as 'trusted' | 'untrusted' },
      keys: r.keys as string[],
      level,
      ...(typeof r.rejection === 'string' ? { rejection: r.rejection } : {}),
    };
  }

  /** Whether the helper runs on another machine. */
  get remote(): boolean {
    return this.spawn.remote === true;
  }

  get profileBound(): boolean {
    return this.launchProfile !== undefined;
  }

  /**
   * The earlier sessions of a directory on the helper's machine (newest first, at most 50), read
   * there: Codex asks a throwaway app-server for its thread list, Claude reads its transcripts.
   * A read only: nothing is started or resumed. A helper too old to know the command lists none.
   */
  async threads(harness: HarnessId, cwd: string, opts?: { archived?: boolean }): Promise<AgentSessionInfo[]> {
    const archived = opts?.archived === true;
    if (this.launchProfile) {
      if (harness === 'claude' || harness === 'pi' || harness === 'grok' || harness === 'agy') {
        const result = await this.runProfileCommand('agent-profile-threads', {
          profile: this.launchProfile, harness, cwd, archived,
        });
        return this.readThreadList(result, archived);
      }
      if (harness !== 'codex') throw new BrokerError('refused', 'The helper does not support this harness in a launch profile');
      return this.profileCodexThreads(this.launchProfile, cwd, archived);
    }
    let r: Record<string, unknown>;
    try {
      r = await this.run(['agent-threads', harness, cwd, ...(archived ? ['archived'] : [])]);
    } catch (err) {
      // A helper that predates the archived list refuses the extra word with its usage: say so, never "none".
      if (archived && (isUnknownCommand(err) || isThreadsUsage(err))) throw new BrokerError('refused', HELPER_TOO_OLD_FOR_SESSION_ACTIONS);
      // agy's list (wave A3): a helper that predates it says so (its usage names claude, codex and pi only).
      if (harness === 'agy' && (isUnknownCommand(err) || isThreadsUsage(err))) throw new BrokerError('refused', HELPER_TOO_OLD_FOR_AGY_LIST);
      // One that predates the command, or the Pi list (its usage names only claude and codex), lists none.
      // grok's list is also a resume's existence check: a helper without it is an error, never "no sessions".
      if (harness !== 'grok' && (isUnknownCommand(err) || (harness === 'pi' && isThreadsUsage(err)))) return [];
      throw err;
    }
    return this.readThreadList(r, archived);
  }

  async resolveLaunchProfile(key: string, location?: string, others?: Array<{ key: string; location?: string }>): Promise<BrokerLaunchProfileHome> {
    const { home, identity } = await this.runProfileCommand('agent-profile-resolve', { key, location, ...(others?.length ? { others } : {}) });
    if (
      typeof home !== 'string' ||
      !home.startsWith('/') ||
      ['\0', '\r', '\n'].some((char) => home.includes(char)) ||
      typeof identity !== 'string' ||
      !/^[0-9a-f]+:[0-9a-f]+$/u.test(identity)
    ) {
      throw new BrokerError('protocol', 'agent-profile-resolve returned no valid home binding');
    }
    return { home, identity };
  }

  async profileAccountStatus(): Promise<{ ready: boolean; chatgpt: boolean }> {
    if (!this.launchProfile) throw new BrokerError('refused', 'A named launch profile is required.');
    const { ready, chatgpt } = await this.runProfileCommand('agent-profile-account', this.launchProfile);
    if (typeof ready !== 'boolean' || typeof chatgpt !== 'boolean') throw new BrokerError('protocol', 'The helper returned no account status.');
    return { ready, chatgpt };
  }

  async profileSubscriptionReady(harness: 'claude' | 'pi' | 'grok' | 'agy'): Promise<boolean> {
    if (!this.launchProfile) throw new BrokerError('refused', 'A named launch profile is required.');
    const { ready } = await this.runProfileCommand('agent-profile-account', { ...this.launchProfile, harness });
    if (typeof ready !== 'boolean') throw new BrokerError('protocol', 'The helper returned no account status.');
    return ready;
  }

  async signInToProfile(signal: AbortSignal, revalidate: () => void, onCode: (code: string) => void, harness: 'codex' | 'pi' = 'codex'): Promise<void> {
    let pending = false;
    const command = harness === 'pi' ? 'agent-profile-pi-login' : 'agent-profile-login';
    await this.runProfileLogin(command, signal, revalidate, (reply) => {
      if (reply.state === 'pending' && !pending && typeof reply.code === 'string' && /^[A-Z0-9-]{5,32}$/u.test(reply.code)) {
        pending = true;
        onCode(reply.code);
      }
      return reply.state === 'complete' && pending;
    }, 'Could not complete device sign-in. Check that device-code sign-in is enabled for your ChatGPT account.');
  }

  async signInToProfileWithCode(
    signal: AbortSignal,
    revalidate: () => void,
    onChallenge: (url: string, submit: (code: string) => void) => void,
    harness: 'claude' | 'agy' = 'claude',
  ): Promise<void> {
    let pending = false;
    let submitted = false;
    const command = harness === 'agy' ? 'agent-profile-agy-login' : 'agent-profile-claude-login';
    const provider = harness === 'agy' ? 'Google' : 'Claude';
    const valid = (value: string): boolean => {
      if (harness === 'claude') return validProfileLoginUrl(value, 'https://claude.ai', '/oauth/authorize');
      return validAntigravityLoginUrl(value);
    };
    await this.runProfileLogin(command, signal, revalidate, (reply, send) => {
      if (reply.state === 'pending' && !pending && typeof reply.url === 'string' && valid(reply.url)) {
        pending = true;
        onChallenge(reply.url, (code) => {
          signal.throwIfAborted();
          revalidate();
          if (submitted || !/^[A-Za-z0-9_.#~+/=-]{4,2048}$/u.test(code)) throw new Error(`Enter the one-time code shown by ${provider}.`);
          submitted = true;
          send({ code });
        });
      }
      return reply.state === 'complete' && submitted;
    }, `${provider} could not complete subscription sign-in.`);
  }

  async signInToGrokProfile(signal: AbortSignal, revalidate: () => void, onChallenge: (url: string) => void): Promise<void> {
    let pending = false;
    await this.runProfileLogin('agent-profile-grok-login', signal, revalidate, (reply) => {
      if (reply.state === 'pending' && !pending && typeof reply.url === 'string' && validGrokLoginUrl(reply.url)) {
        pending = true;
        onChallenge(reply.url);
      }
      return reply.state === 'complete' && pending;
    }, 'Grok Build could not complete browser sign-in.');
  }

  async signInThroughProfileTerminal(
    harness: NamedProfileHarness,
    signal: AbortSignal, revalidate: () => void, onReady: (send: (request: object) => void) => void,
    onOutput: (data: string) => void, onBrowser: (url: string) => void,
  ): Promise<void> {
    let ready = false;
    const command = harness === 'claude' ? 'agent-profile-claude-terminal' : 'agent-profile-terminal';
    const valid = (url: string): boolean => {
      if (harness === 'claude') return validProfileLoginUrl(url, 'https://claude.ai', '/oauth/authorize');
      if (harness === 'agy') return validAntigravityLoginUrl(url);
      if (harness === 'grok') return validGrokLoginUrl(url);
      return url === 'https://auth.openai.com/codex/device' || validProfileLoginUrl(url, 'https://auth.openai.com', '/oauth/authorize');
    };
    await this.runProfileLogin(command, signal, revalidate, (reply, send) => {
      if (reply.state === 'terminal' && !ready) {
        ready = true;
        onReady((request) => {
          signal.throwIfAborted();
          revalidate();
          send(request);
        });
      } else if (ready && reply.state === 'output' && typeof reply.data === 'string' &&
          /^[A-Za-z0-9+/]+={0,2}$/u.test(reply.data) && reply.data.length % 4 === 0) {
        onOutput(reply.data);
      } else if (ready && reply.state === 'browser' && typeof reply.url === 'string' &&
          valid(reply.url)) {
        onBrowser(reply.url);
      }
      return ready && reply.state === 'complete';
    }, 'The harness could not complete sign-in in the terminal.', 16 * 1024 * 1024, harness === 'claude' ? [] : [harness]);
  }

  private async runProfileLogin(
    command: string,
    signal: AbortSignal,
    revalidate: () => void,
    receive: (reply: Record<string, unknown>, send: (request: object) => void) => boolean,
    failure: string,
    totalLimit = 16384,
    args: string[] = [],
  ): Promise<void> {
    if (!this.launchProfile) throw new BrokerError('refused', 'A named launch profile is required.');
    signal.throwIfAborted();
    const channel = await this.open([command, ...args]);
    const lines = createInterface({ input: channel.stdout, crlfDelay: Infinity });
    const cancel = (): void => {
      lines.close();
      channel.stdin.end();
      channel.kill();
    };
    let bytes = 0;
    const limit = (chunk: Buffer | string): void => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > totalLimit) cancel();
    };
    signal.addEventListener('abort', cancel, { once: true });
    channel.stdout.on('data', limit);
    channel.stderr.resume();
    try {
      signal.throwIfAborted();
      revalidate();
      channel.stdin.write(`${JSON.stringify(this.launchProfile)}\n`);
      for await (const line of lines) {
        if (line.length > 8192) break;
        let reply: Record<string, unknown>;
        try {
          reply = JSON.parse(line);
        } catch {
          continue; // A host's login shell can have a banner.
        }
        if (!reply || typeof reply !== 'object') continue;
        signal.throwIfAborted();
        revalidate();
        if (receive(reply, (request) => channel.stdin.write(`${JSON.stringify(request)}\n`))) return;
      }
      throw new BrokerError('refused', failure);
    } finally {
      signal.removeEventListener('abort', cancel);
      channel.stdout.off('data', limit);
      cancel();
    }
  }

  async profileCodexThreads(
    { home, identity }: BrokerLaunchProfileHome,
    cwd: string,
    archived = false,
  ): Promise<AgentSessionInfo[]> {
    if (this.launchProfile && (home !== this.launchProfile.home || identity !== this.launchProfile.identity)) {
      throw new BrokerError('refused', 'The requested sessions belong to a different launch profile.');
    }
    const result = await this.runProfileCommand('agent-profile-threads', {
      profile: { home, identity },
      cwd,
      archived,
    });
    return this.readThreadList({ sessions: result.sessions }, archived);
  }

  private async runProfileCommand(
    command: string,
    request: object,
    beforeWrite?: () => void,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.run([command], JSON.stringify(request), beforeWrite);
    } catch (err) {
      if (isUnknownCommand(err))
        throw new BrokerError('refused', 'the host helper does not support agent launch profiles');
      throw err;
    }
  }

  private readThreadList(r: Record<string, unknown>, archived: boolean): AgentSessionInfo[] {
    if (!Array.isArray(r.sessions))
      throw new BrokerError('protocol', 'helper returned no session list');
    // The actions this helper can do; one that predates them sends none, so its sessions offer none.
    const supported = Array.isArray(r.actions) ? (r.actions as unknown[]).filter(isSessionAction) : [];
    const sessions = (r.sessions as Array<Record<string, unknown>>).flatMap((s) =>
      typeof s.id === 'string' && typeof s.updatedAt === 'number'
        ? [
            {
              id: s.id,
              title: typeof s.title === 'string' ? s.title : '',
              updatedAt: s.updatedAt,
              ...(typeof s.branch === 'string' && s.branch ? { branch: s.branch } : {}),
              ...(archived ? { archived: true } : {}),
            },
          ]
        : [],
    );
    return withActions(sessions, supported);
  }

  /**
   * Archive, unarchive or delete an earlier session of a directory on the helper's machine (`archived`: the state the
   * list showed). The helper finds the session among the directory's own first and refuses any other. A helper that
   * predates the command is refused with {@link HELPER_TOO_OLD_FOR_SESSION_ACTIONS}.
   */
  async threadAction(harness: HarnessId, cwd: string, sessionId: string, action: AgentSessionAction, archived: boolean): Promise<void> {
    let r: Record<string, unknown>;
    try {
      r = await this.run(['agent-thread-action', harness, cwd, sessionId, action, archived ? 'archived' : 'listed']);
    } catch (err) {
      if (isUnknownCommand(err)) throw new BrokerError('refused', HELPER_TOO_OLD_FOR_SESSION_ACTIONS);
      if (err instanceof BrokerError && err.code === 'refused') throw new BrokerError('refused', err.message.replace(/^agent-thread-action: /, ''));
      throw err;
    }
    if (r.ok !== true) throw new BrokerError('protocol', 'agent-thread-action answered with something else');
  }

  /**
   * A Claude session's conversation as the helper's machine holds it: the last messages (oldest
   * first, the shape the SDK's own reader yields) and how many the conversation has in all
   * (`totalExact` false: at least that many, the helper stopped counting). `found` false: the
   * session has no transcript there yet, which is not a failure. Anything else throws a
   * {@link HistoryReadError} naming the reason.
   */
  async claudeHistory(
    cwd: string,
    sessionId: string,
  ): Promise<{ messages: unknown[]; total: number; totalExact: boolean; found: boolean }> {
    let r: Record<string, unknown>;
    try {
      r = this.launchProfile
        ? await this.runProfileCommand('agent-profile-claude-session', {
          profile: this.launchProfile, cwd, sessionId, operation: 'history',
        })
        : await this.run(['agent-history', 'claude', cwd, sessionId]);
    } catch (err) {
      if (isLegacyNoSession(err)) return { messages: [], total: 0, totalExact: true, found: false };
      throw legacyHistoryFailure(err);
    }
    if (typeof r.error === 'string') {
      // A helper that types its failures prints `{"error": code, "reason": text}`.
      if (r.error === 'no-session') return { messages: [], total: 0, totalExact: true, found: false };
      const reason = typeof r.reason === 'string' ? r.reason : r.error;
      throw new HistoryReadError(r.error === 'too-large' ? 'too-large' : 'unreadable', reason);
    }
    if (!Array.isArray(r.messages) || !Number.isInteger(r.total)) throw new BrokerError('protocol', 'agent-history answered with something else');
    // An older helper sends no totalExact: its count is always exact.
    return { messages: r.messages, total: r.total as number, totalExact: r.totalExact !== false, found: true };
  }

  /**
   * The newest messages of a Pi session, read by the helper from the session file Pi reported (`get_state`). The
   * helper checks the path before it opens it (absolute and clean, named for the session, a regular file of its own
   * user, a Pi header with this id and directory). `found` false: Pi has not written the file yet.
   */
  async piHistory(
    cwd: string,
    sessionId: string,
    sessionFile: string,
  ): Promise<{ messages: unknown[]; total: number; totalExact: boolean; found: boolean }> {
    let r: Record<string, unknown>;
    try {
      r = this.launchProfile
        ? await this.runProfileCommand('agent-profile-pi-history', {
          profile: this.launchProfile, cwd, sessionId, sessionFile,
        })
        : await this.run(['agent-history', 'pi', cwd, sessionId, sessionFile]);
    } catch (err) {
      if (isUnknownCommand(err) || (err instanceof BrokerError && err.code === 'refused' && /usage: agent-history claude/.test(err.message))) {
        throw new HistoryReadError('helper-too-old', 'the helper does not know agent-history pi');
      }
      throw err instanceof BrokerError ? new HistoryReadError('unreadable', err.message.replace(/^agent-history: /, '')) : err;
    }
    if (typeof r.error === 'string') {
      if (r.error === 'no-session') return { messages: [], total: 0, totalExact: true, found: false };
      const reason = typeof r.reason === 'string' ? r.reason : r.error;
      throw new HistoryReadError(r.error === 'too-large' ? 'too-large' : 'unreadable', reason);
    }
    if (!Array.isArray(r.messages) || !Number.isInteger(r.total)) throw new BrokerError('protocol', 'agent-history answered with something else');
    return { messages: r.messages, total: r.total as number, totalExact: r.totalExact !== false, found: true };
  }

  /**
   * Titles a Claude session where its transcript is, on the helper's machine (the line the SDK's
   * `renameSession` appends). False: the session has no transcript there yet. A helper too old to
   * know the command is refused with {@link HELPER_TOO_OLD_TO_RENAME}.
   */
  async claudeRename(cwd: string, sessionId: string, title: string): Promise<boolean> {
    // The title is one argument word (quoted whole); the helper strips control characters itself
    // and refuses what is left over-long or empty. A NUL cannot be carried in an argument at all.
    const word = Array.from(title, (ch) => {
      const c = ch.codePointAt(0)!;
      return c < 0x20 || (c >= 0x7f && c <= 0x9f) ? ' ' : ch;
    }).join('');
    let r: Record<string, unknown>;
    try {
      r = this.launchProfile
        ? await this.runProfileCommand('agent-profile-claude-session', {
          profile: this.launchProfile, cwd, sessionId, operation: 'rename', title: word,
        })
        : await this.run(['agent-rename', 'claude', cwd, sessionId, word]);
    } catch (err) {
      if (isUnknownCommand(err)) throw new BrokerError('refused', HELPER_TOO_OLD_TO_RENAME);
      throw err;
    }
    if (r.ok !== true || typeof r.found !== 'boolean') throw new BrokerError('protocol', 'agent-rename answered with something else');
    return r.found;
  }

  /**
   * The text of the host's status-row config file (`found: false` when it has none). The app parses and
   * validates it; the helper only reads. Throws for a helper that does not know the command.
   */
  async harnessConfig(): Promise<{ found: boolean; text: string }> {
    const r = await this.run(['agent-harness-config']);
    if (typeof r.found !== 'boolean' || typeof r.text !== 'string') throw new BrokerError('protocol', 'agent-harness-config answered with something else');
    return { found: r.found, text: r.text };
  }

  /**
   * The files and directories of `dir` (a session's directory) whose path matches `query`, for a `@` mention: the
   * helper searches on the session's host, confined to the resolved directory (no link is listed or followed), and
   * answers paths relative to it. Checked again here; a helper that predates the command is refused with
   * {@link HELPER_TOO_OLD_FOR_FILES}.
   */
  async files(dir: string, query: string): Promise<MentionSearch> {
    let r: Record<string, unknown>;
    try {
      r = await this.run(['agent-files', dir, query]);
    } catch (err) {
      if (isUnknownCommand(err)) throw new BrokerError('refused', HELPER_TOO_OLD_FOR_FILES);
      throw err;
    }
    if (r.ok !== true || !Array.isArray(r.files)) throw new BrokerError('protocol', 'agent-files answered with something else');
    return { files: checkMentionFiles(r.files), truncated: r.truncated === true };
  }

  /**
   * agy: fork `sessionId` of `dir` (a session's directory) on the helper's machine. A short `agy acp` there sends
   * `session/fork` (no mode, no config option, no `_meta`) and the new session's id is answered: a new conversation
   * with the source's whole history, which a new broker then loads. A helper that predates it is refused with
   * {@link HELPER_TOO_OLD_FOR_AGY_FORK}; agy's refusal comes by its code only (its text may name the account).
   */
  async agyFork(dir: string, sessionId: string, beforeWrite?: () => void): Promise<string> {
    if (!isAgySessionId(sessionId)) throw new BrokerError('protocol', 'not an Antigravity session id');
    let r: Record<string, unknown>;
    try {
      r = this.launchProfile
        ? await this.runProfileCommand('agent-profile-agy-fork', { profile: this.launchProfile, cwd: dir, sessionId }, beforeWrite)
        : await this.run(['agent-fork', 'agy', dir, sessionId]);
    } catch (err) {
      if (isUnknownCommand(err)) throw new BrokerError('refused', HELPER_TOO_OLD_FOR_AGY_FORK);
      if (err instanceof BrokerError && err.code === 'refused') throw new BrokerError('refused', err.message.replace(/^agent-fork: /, ''));
      throw err;
    }
    if (r.ok !== true || !isAgySessionId(r.sessionId) || r.sessionId === sessionId) throw new BrokerError('protocol', 'agent-fork answered with something else');
    return r.sessionId;
  }

  /**
   * agy's plan limits on the helper's machine: `agy usage --json` there (outside ACP, no model call), per model group
   * its five-hour and weekly window, figures only (the helper prints nothing else agy printed). A helper whose own banner
   * says it predates the command is refused with {@link HELPER_TOO_OLD_FOR_AGY_USAGE}; a channel that ended without
   * output is not taken for that (it may be a drop) and fails as it came.
   */
  async agyUsage(): Promise<AgyUsageGroup[]> {
    let r: Record<string, unknown>;
    try {
      r = this.launchProfile
        ? await this.runProfileCommand('agent-profile-agy-usage', this.launchProfile)
        : await this.run(['agent-usage', 'agy']);
    } catch (err) {
      // Only the helper's own banner says it is too old: a channel that ended without output may be a drop, which must
      // not turn the limits off for the view's life (the next read, after the bound, tries again).
      if (err instanceof BrokerError && err.code === 'refused' && /remote-helper: /.test(err.message)) {
        throw new BrokerError('refused', HELPER_TOO_OLD_FOR_AGY_USAGE);
      }
      throw err;
    }
    if (r.ok !== true) throw new BrokerError('protocol', 'agent-usage answered with something else');
    return parseAgyUsage(r.groups);
  }

  /** Records the harness's own session id with the helper, so any later attach can resume it. */
  async setSession(id: string, sessionId: string, startedAt?: string): Promise<void> {
    this.checkId(id);
    const r = await this.run(['agent-session', '--profile', this.namespace, '--id', id, '--session', sessionId,
      ...(startedAt === undefined ? [] : ['--started-at', startedAt]),
    ]);
    if (r.ok !== true) throw new BrokerError('protocol', 'agent-session answered with something else');
  }

  /** Removes this profile's brokers whose binary has ended; returns their ids. */
  async collect(): Promise<string[]> {
    const r = await this.run(['agent-collect', '--profile', this.namespace]);
    if (!Array.isArray(r.collected)) throw new BrokerError('protocol', 'agent-collect returned no list');
    return r.collected as string[];
  }

  /** Attaches from a sequence number (0 = from the start of what the ring holds). */
  async attach(id: string, from: number, handlers: AttachHandlers): Promise<BrokerAttach> {
    this.checkId(id);
    if (!Number.isSafeInteger(from) || from < 0) throw new BrokerError('protocol', 'bad sequence number');
    const ch = await this.open(['agent-bridge', '--profile', this.namespace, '--id', id, '--from', String(from)]);
    const parser = new FrameParser();
    const stderr = collect(ch.stderr);
    type State = 'pending' | 'open' | 'dead';
    let state: State = 'pending';
    let detached = false;
    let ready = false; // events wait until the caller has the handle
    let closeNote: { reason?: string } | undefined;
    const held: BrokerEvent[] = [];
    return await new Promise<BrokerAttach>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject_(new BrokerError('timeout', 'the broker did not answer the attach'));
        ch.kill();
      }, this.timeoutMs);
      const reject_ = (err: BrokerError): void => {
        if (state !== 'pending') return;
        state = 'dead';
        clearTimeout(timer);
        reject(err);
      };
      const deliver = (ev: BrokerEvent): void => {
        if (state !== 'open') return;
        if (ready) handlers.onEvent(ev);
        else held.push(ev);
      };
      const end = (reason?: string): void => {
        if (state === 'pending') {
          void stderr().then((m) => reject_(new BrokerError(m.trim() ? 'refused' : 'closed', m.trim() || 'the bridge ended before it answered')));
          return;
        }
        if (state !== 'open') return;
        state = 'dead';
        if (ready) handlers.onClose(reason);
        else closeNote = { reason }; // told once the held events are out
      };
      ch.stdout.on('data', (chunk: Uint8Array) => {
        if (state === 'dead') return;
        let events: BrokerEvent[];
        let broken: string | undefined;
        try {
          events = parser.feed(chunk);
        } catch (e) {
          if (!(e instanceof FrameError)) throw e;
          events = e.events;
          broken = e.message;
        }
        for (const ev of events) {
          if (state === 'pending') {
            // The parser guarantees the first event is the reply.
            if (ev.type !== 'reply') continue;
            if (!ev.reply.ok) {
              reject_(new BrokerError('refused', ev.reply.error ?? 'the broker refused the attach'));
              ch.kill();
              return;
            }
            state = 'open';
            clearTimeout(timer);
            resolve({
              reply: ev.reply,
              send: (line) => {
                if (line.includes('\n')) throw new BrokerError('protocol', 'an input line holds a newline');
                if (state === 'open' && !detached) ch.stdin.write(`${line}\n`);
              },
              close: () => {
                if (detached) return;
                detached = true;
                // End the input and let the bridge finish what it was sent; end it only if it stalls.
                ch.stdin.end();
                setTimeout(() => ch.kill(), CLOSE_GRACE_MS).unref();
              },
            });
            // Whatever came in the same chunk is delivered once the caller holds the handle.
            setImmediate(() => {
              ready = true;
              for (const h of held.splice(0)) handlers.onEvent(h);
              if (closeNote) handlers.onClose(closeNote.reason);
            });
            continue;
          }
          deliver(ev);
        }
        if (broken !== undefined) {
          if (state === 'pending') reject_(new BrokerError('protocol', broken));
          else end(broken);
          ch.kill();
        }
      });
      const finished = (): void => end();
      ch.stdout.once('end', finished);
      ch.stdout.once('close', finished);
      ch.stdout.once('error', finished);
    });
  }

  private checkId(id: string): void {
    if (!BROKER_ID_RE.test(id)) throw new BrokerError('protocol', 'bad session id');
  }

  private async open(argv: readonly string[]): Promise<BrokerChannel> {
    if (this.launchProfile && !SCOPED_COMMANDS.has(argv[0] ?? '')) {
      throw new BrokerError('refused', 'This operation does not support named launch profiles.');
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      if (this.launchProfile) this.assertCurrent?.();
      // A remote channel that never opens must not hang the caller.
      const opened = await Promise.race([
        this.spawn.open(argv),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('the helper channel did not open')), this.timeoutMs);
        }),
      ]);
      try {
        if (this.launchProfile) this.assertCurrent?.();
        return opened;
      } catch (err) {
        opened.kill();
        throw err;
      }
    } catch (e) {
      throw new BrokerError('spawn', (e as Error).message);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Runs one helper subcommand and returns the JSON object it printed. */
  private async run(argv: readonly string[], stdin?: string, beforeWrite?: () => void): Promise<Record<string, unknown>> {
    const ch = await this.open(argv);
    const out = collect(ch.stdout);
    const err = collect(ch.stderr);
    try {
      beforeWrite?.();
    } catch (error) {
      ch.kill();
      throw error;
    }
    if (stdin !== undefined) ch.stdin.write(stdin);
    ch.stdin.end();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((r) => {
      timer = setTimeout(() => r('timeout'), this.timeoutMs);
    });
    const winner = await Promise.race([out().then(() => 'done' as const), timeout]);
    clearTimeout(timer);
    if (winner === 'timeout') {
      ch.kill();
      throw new BrokerError('timeout', `${argv[0]} did not finish`);
    }
    const text = (await out()).trim();
    const last = text.split('\n').filter(Boolean).pop() ?? '';
    let obj: unknown;
    try {
      obj = JSON.parse(last);
    } catch {
      const msg = (await err()).trim();
      if (msg) throw new BrokerError('refused', msg); // the helper said why
      if (text) throw new BrokerError('protocol', `${argv[0]} printed something that is not a result`);
      throw new BrokerError('closed', `${argv[0]} ended without output`); // the channel dropped
    }
    if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) throw new BrokerError('protocol', `${argv[0]} printed no object`);
    return obj as Record<string, unknown>;
  }
}

/**
 * A history read that failed before the helper typed its answer. A helper that predates
 * `agent-history` cannot read history at all. One that predates the typed answer said why on
 * stderr only; its two known texts are fixed in the helpers already deployed, so they are matched
 * here (a no-transcript session answers empty, not as a failure) and every other text is shown as
 * the generic reason.
 */
function isLegacyNoSession(err: unknown): boolean {
  return err instanceof BrokerError && err.code === 'refused' && /^agent-history: no such session: /.test(err.message);
}

function legacyHistoryFailure(err: unknown): unknown {
  if (isUnknownCommand(err)) return new HistoryReadError('helper-too-old', 'the helper does not know agent-history');
  if (!(err instanceof BrokerError)) return err;
  const text = err.message.replace(/^agent-history: /, '');
  return new HistoryReadError(err.code === 'refused' && /too large to replay/.test(text) ? 'too-large' : 'unreadable', text);
}

/** Reads a stream to its end as text (bounded); the returned function resolves with it. */
function collect(stream: NodeJS.ReadableStream): () => Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  const finished = new Promise<string>((resolve) => {
    const end = (): void => resolve(Buffer.concat(parts).toString('utf8'));
    stream.on('data', (c: Buffer | string) => {
      const b = typeof c === 'string' ? Buffer.from(c) : c;
      if (size < MAX_OUTPUT) {
        parts.push(b);
        size += b.length;
      }
    });
    stream.once('end', end);
    stream.once('close', end);
    stream.once('error', end);
  });
  return () => finished;
}
