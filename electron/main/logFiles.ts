/**
 * Reading the rotating log file back (docs/design/ui-ux-revamp.md, "Logs
 * redesign", History: "Load earlier entries from the log file").
 *
 * The file sink (logFileSink.ts) appends one JSON entry per line to `main.log`
 * and rotates to `main.log.1` .. `main.log.N`. The in-memory buffer is the newest
 * part of that file, so the view asks for what is older than its oldest entry.
 * Reads are bounded: at most `MAX_READ_LIMIT` entries per call, and at most the
 * last `MAX_FILE_BYTES` of each file. Lines from older builds (no source) are
 * read through `parseLogLine`, which derives the source from their context.
 */
import { open as openFile, stat as statFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseLogLine, type LogEntry, type LogsReadEarlierRequest, type LogsReadEarlierResult } from '@shared/logs';

export const MAX_READ_LIMIT = 20_000;
/** A file larger than this (a rotation bound raised by hand) is read from its tail. */
export const MAX_FILE_BYTES = 16 * 1024 * 1024;

export interface LogFileLocation {
  dir: string;
  fileName: string;
  maxFiles: number;
}

let location: LogFileLocation | null = null;

/** Called once the file sink is running (electron/main/index.ts). */
export function setLogFileLocation(loc: LogFileLocation | null): void {
  location = loc;
}

/** The file being written now, or null before the sink starts. */
export function activeLogFilePath(): string | null {
  return location ? join(location.dir, location.fileName) : null;
}

/** Newest first: main.log, main.log.1, ... */
export function logFilePaths(loc: LogFileLocation): string[] {
  const base = join(loc.dir, loc.fileName);
  return [base, ...Array.from({ length: Math.max(0, loc.maxFiles) }, (_, i) => `${base}.${i + 1}`)];
}

/** Reads a file's text, or its tail when it is larger than `maxBytes`; null when it does not exist. */
export type ReadTail = (path: string, maxBytes: number) => Promise<{ text: string; truncated: boolean } | null>;

export const readTail: ReadTail = async (path, maxBytes) => {
  let size: number;
  try {
    size = (await statFile(path)).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const start = Math.max(0, size - maxBytes);
  const handle = await openFile(path, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    await handle.read(buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    // A tail starts mid-line: drop the partial first line.
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    return { text, truncated: start > 0 };
  } finally {
    await handle.close();
  }
};

/**
 * Entries older than `req.before`, oldest first, at most `req.limit`. A file that
 * cannot be read (other than missing) rejects: the view shows "log file unreadable".
 */
export async function readEarlierEntries(
  req: LogsReadEarlierRequest,
  loc: LogFileLocation | null = location,
  read: ReadTail = readTail,
): Promise<LogsReadEarlierResult> {
  if (!loc) throw new Error('the log file is not set up');
  const limit = Math.max(1, Math.min(MAX_READ_LIMIT, Math.floor(req.limit) || 1));
  const before = req.before;
  let toSkip = before ? Math.max(0, Math.floor(before.skip)) : 0;
  // Walking backwards: until the boundary is passed, skip what the view already holds.
  let passed = !before;
  const out: LogEntry[] = [];
  for (const path of logFilePaths(loc)) {
    const file = await read(path, MAX_FILE_BYTES);
    if (!file) return { entries: out.reverse(), reachedStart: true };
    const lines = file.text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const entry = parseLogLine(lines[i]!);
      if (!entry) continue;
      if (!passed) {
        if (entry.ts > before!.ts) continue;
        if (entry.ts === before!.ts && toSkip > 0) {
          toSkip--;
          continue;
        }
        passed = true;
      }
      out.push(entry);
      if (out.length >= limit) {
        // Anything left before this line, in this file or (when this one was read whole) an older one?
        const more =
          lines.slice(0, i).some((l) => parseLogLine(l) !== null) || (!file.truncated && (await hasOlderFile(loc, path, read)));
        return { entries: out.reverse(), reachedStart: !more };
      }
    }
    // Only the tail of this file was read: history before the cut is not reachable, so it ends here.
    if (file.truncated) return { entries: out.reverse(), reachedStart: true };
  }
  return { entries: out.reverse(), reachedStart: true };
}

async function hasOlderFile(loc: LogFileLocation, current: string, read: ReadTail): Promise<boolean> {
  const paths = logFilePaths(loc);
  for (const path of paths.slice(paths.indexOf(current) + 1)) {
    const file = await read(path, MAX_FILE_BYTES);
    if (!file) return false;
    if (file.text.split('\n').some((l) => parseLogLine(l) !== null)) return true;
  }
  return false;
}
