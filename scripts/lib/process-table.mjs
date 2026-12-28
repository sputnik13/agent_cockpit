// One process-table reader for the scripts that supervise, guard and reap
// processes. `ps` always runs in the C locale: `lstart` is locale-formatted
// (and space-padded), and only the C form parses and compares.
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export const PS_COLUMNS = 'pid=,ppid=,pgid=,stat=,lstart=,command=';
export const C_LOCALE_ENV = { LC_ALL: 'C', LANG: 'C' };

/** A start time as one space-separated string: padding differs between callers. */
export function normalizeStarted(started) {
  return String(started ?? '')
    .trim()
    .replace(/\s+/g, ' ');
}

/** Parse `ps -axo pid=,ppid=,pgid=,stat=,lstart=,command=` output printed in the C locale. */
export function parseProcessTable(text) {
  return String(text)
    .split('\n')
    .map((line) => {
      const match = line
        .trim()
        .match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/);
      return match
        ? {
            pid: Number(match[1]),
            ppid: Number(match[2]),
            pgid: Number(match[3]),
            state: match[4],
            started: normalizeStarted(match[5]),
            command: match[6],
          }
        : null;
    })
    .filter(Boolean);
}

export function processTable() {
  return parseProcessTable(
    execFileSync('ps', ['-axo', PS_COLUMNS], {
      encoding: 'utf8',
      maxBuffer: 16 << 20,
      env: { ...process.env, ...C_LOCALE_ENV },
    }),
  );
}

export function isAppOrMuxExecutable(entry) {
  return (
    /(?:^|[/\s])cockpit-mux(?:-[^/\s]+)?(?:\s|$)/.test(entry.command) ||
    entry.command.includes('Agent Cockpit.app/Contents/MacOS/Agent Cockpit')
  );
}

export async function waitFor(predicate, timeoutMs, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(intervalMs);
  }
  return predicate();
}
