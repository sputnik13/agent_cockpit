/**
 * A harness runs in its own process group, so that MCP servers and hooks (its
 * grandchildren) end with it. A descendant that makes its own group escapes.
 */
import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { HarnessId } from '@shared/agent/types';

export const spawnGroup = (command: string, args: readonly string[], options: SpawnOptions): ChildProcess =>
  spawn(command, args, { ...options, detached: true });

export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    /* already gone */
  }
}

async function waitFor(done: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (!done()) {
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
  return true;
}

export interface StopTimes {
  /** After stdin is closed, before SIGTERM. */
  eofMs: number;
  /** After SIGTERM, before SIGKILL. */
  termMs: number;
}

/** How long a group gets to disappear after SIGKILL. */
const KILLED_WAIT_MS = 2000;

/** How long each harness gets to end itself. */
export const STOP_TIMES: Record<HarnessId, StopTimes> = {
  claude: { eofMs: 2000, termMs: 2000 },
  codex: { eofMs: 1500, termMs: 1500 },
  // Pi runs only under a broker, which stops it (SIGTERM, then SIGKILL); this is the shutdown it documents.
  pi: { eofMs: 1500, termMs: 2000 },
  // agy runs only under a broker, which stops it (cancel the open prompts, then SIGTERM, then SIGKILL; P1).
  agy: { eofMs: 2000, termMs: 2000 },
};

/** The longest a stop of any harness may take. */
export const stopBudgetMs = (): number =>
  Math.max(...Object.values(STOP_TIMES).map((t) => t.eofMs + t.termMs + KILLED_WAIT_MS));

/** SIGTERM the group, then SIGKILL what is left; resolves when it is gone. */
export async function killGroup(pgid: number, termMs: number): Promise<void> {
  if (!groupAlive(pgid)) return;
  signalGroup(pgid, 'SIGTERM');
  if (await waitFor(() => !groupAlive(pgid), termMs)) return;
  signalGroup(pgid, 'SIGKILL');
  await waitFor(() => !groupAlive(pgid), KILLED_WAIT_MS);
}

/** The stop order: close stdin, then SIGTERM the group, then SIGKILL it. */
export async function stopGroup(child: ChildProcess, times: StopTimes): Promise<void> {
  const exited = (): boolean => child.exitCode !== null || child.signalCode !== null;
  child.stdin?.end();
  const pid = child.pid;
  if (pid === undefined) return;
  await waitFor(exited, times.eofMs);
  await killGroup(pid, times.termMs);
}

/** When a process started, to tell it from a later one with the same pid; null when there is none. */
export function processStartTime(pid: number): string | null {
  try {
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 5000,
      // UTC: the value is compared between processes that may differ in time zone.
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    }).trim() || null;
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The environment variable that marks the processes of one harness start. */
export const HARNESS_MARKER_ENV = 'AGENT_COCKPIT_HARNESS';

function groupMembers(pgid: number): number[] {
  const table = execFileSync('ps', ['-A', '-o', 'pid=,pgid='], { encoding: 'utf8', timeout: 5000 });
  return table
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([, group]) => group === pgid)
    .map(([pid]) => pid!);
}

/**
 * Whether a process carries the marker. False when its environment cannot be read:
 * macOS hides that of its own binaries (`/bin/sh`, `/bin/sleep`).
 */
function marked(pid: number, marker: string): boolean {
  const entry = `${HARNESS_MARKER_ENV}=${marker}`;
  try {
    if (process.platform === 'linux') return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(entry);
    return execFileSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 8_000_000,
    }).includes(entry);
  } catch {
    return false;
  }
}

export interface RecordedGroup {
  pgid: number;
  started?: string;
  marker?: string;
}

/**
 * Kill what is left of a harness group an earlier host recorded, never anything
 * that cannot be shown to be it. A live leader with the recorded start time is the
 * harness. Without a leader only members carrying the start's marker are killed.
 * True when processes stay behind that could not be identified.
 */
export async function killRecordedGroup(group: RecordedGroup, termMs: number): Promise<boolean> {
  const { pgid, started, marker } = group;
  // 0 and 1 would signal our own group or everything.
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  if (!groupAlive(pgid)) return false;
  if (pidAlive(pgid)) {
    // Another start time: the pid, and so the group, is somebody else's.
    if (started !== undefined && processStartTime(pgid) === started) await killGroup(pgid, termMs);
    return false;
  }
  const ours = (): number[] => (marker ? groupMembers(pgid).filter((pid) => marked(pid, marker)) : []);
  const signal = (name: NodeJS.Signals): void => {
    // Identified again before every signal: a pid may have been reused.
    for (const pid of ours()) {
      try {
        process.kill(pid, name);
      } catch {
        /* already gone */
      }
    }
  };
  signal('SIGTERM');
  if (!(await waitFor(() => ours().length === 0, termMs))) {
    signal('SIGKILL');
    await waitFor(() => ours().length === 0, KILLED_WAIT_MS);
  }
  // The dead are reaped by init shortly.
  await waitFor(() => !groupAlive(pgid), 250);
  return groupAlive(pgid);
}
