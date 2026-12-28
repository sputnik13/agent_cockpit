/**
 * The user's answer to the Claude Agent SDK download, per SDK version: `userData/claude-sdk-consent.json`, a file of
 * its own (no older build reads or writes it). Written only by main after its own dialog was answered; a write merges
 * into a fresh read and keeps what it does not know (atomic: per-write temp file, then rename; 0600). A file that
 * cannot be read counts as no answer, so the user is asked again: never as an agreement.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type SdkChoice = 'accepted' | 'declined';

export interface SdkConsentStore {
  choice(version: string): SdkChoice | null;
  record(version: string, choice: SdkChoice): void;
}

interface ConsentFile {
  versions?: Record<string, { choice?: unknown; at?: unknown } | undefined>;
  [other: string]: unknown;
}

function read(path: string): ConsentFile | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as ConsentFile) : null;
  } catch {
    return null;
  }
}

export function fileSdkConsent(path: () => string, now: () => Date = () => new Date()): SdkConsentStore {
  return {
    choice(version) {
      const c = read(path())?.versions?.[version]?.choice;
      return c === 'accepted' || c === 'declined' ? c : null;
    },
    record(version, choice) {
      const file = path();
      const current = read(file) ?? {};
      const versions = current.versions && typeof current.versions === 'object' && !Array.isArray(current.versions) ? current.versions : {};
      const next: ConsentFile = { ...current, versions: { ...versions, [version]: { choice, at: now().toISOString() } } };
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.${randomUUID()}.tmp`;
      try {
        writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
        renameSync(tmp, file);
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
    },
  };
}
