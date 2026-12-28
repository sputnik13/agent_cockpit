/**
 * SSH host-key trust: how a presented host key is checked, and the one place a
 * first-use key is recorded.
 *
 * Files are read in OpenSSH's `known_hosts` format:
 *  - the user's `~/.ssh/known_hosts` and `~/.ssh/known_hosts2`, and the system's
 *    `/etc/ssh/ssh_known_hosts` (READ ONLY: nothing here ever writes them, so a
 *    system `@revoked` line applies);
 *  - the app's own file in `userData` (`PINNED_HOSTS_FILE`), which holds the keys
 *    the user accepted in main's own dialog.
 *
 * `checkHostKey` evaluates hashed names (`|1|salt|hash`, HMAC-SHA1), wildcard and
 * negated patterns, the `[host]:port` form, `@revoked` and `@cert-authority`. A key
 * is accepted only on a byte-for-byte match with a recorded plain key. Everything
 * else is a refusal, except a host no line names at all (`unknown`), which the
 * transport may offer to the user (`HostKeyTrust.offer`).
 *
 * What cannot be verified is refused, never accepted: a `@cert-authority` line (the
 * SSH client library negotiates no host certificate), a line for this host whose
 * key or marker cannot be read, a known-hosts file that cannot be read.
 *
 * Trust state is main's only. `HostKeyTrust.offer` is the ONLY writer of the pin
 * file and writes only after its own `confirm` (a native dialog in the app)
 * answered yes. No IPC channel reaches this module.
 *
 * No `ssh2` import (the encapsulation invariant): keys are compared as the SSH wire
 * blobs both sides already are; the transport may pass a canonicalizer.
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { app, BrowserWindow, dialog, Notification } from 'electron';
import { logger } from '../../logger';

/** The app's own known-hosts file, in `userData`. Created on the first accepted key. */
export const PINNED_HOSTS_FILE = 'ssh_known_hosts';

/** The default SSH port: a host on it is named plainly, any other as `[host]:port`. */
const DEFAULT_SSH_PORT = 22;

export type KnownHostsMarker = 'plain' | 'revoked' | 'cert-authority' | 'unreadable';

/** One non-comment line of a known-hosts file. */
export interface KnownHostsEntry {
  file: string;
  /** 1-based line number. */
  line: number;
  marker: KnownHostsMarker;
  /** The host field as written: a comma-separated pattern list, or one hashed name. */
  hosts: string;
  /** The key's type and wire blob; `null` when the line's key cannot be read. */
  keyType: string | null;
  key: Buffer | null;
}

/** The key type an SSH wire public-key blob names (its first string), or null. */
export function keyTypeOf(blob: Uint8Array): string | null {
  const buf = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  if (buf.length < 4) return null;
  const len = buf.readUInt32BE(0);
  if (len === 0 || len > 64 || buf.length < 4 + len) return null;
  const type = buf.subarray(4, 4 + len).toString('latin1');
  return /^[\x21-\x7e]+$/.test(type) ? type : null;
}

/** `SHA256:<base64, unpadded>` of a wire blob: what `ssh-keygen -lf` prints. */
export function fingerprintOf(blob: Uint8Array): string {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function decodeBase64(text: string): Buffer | null {
  if (text.length % 4 !== 0 || !BASE64.test(text)) return null;
  return Buffer.from(text, 'base64');
}

/**
 * Parse a known-hosts file. Blank lines and comments are dropped; every other line
 * becomes an entry, also one that cannot be read (its marker is `unreadable`, or
 * its key is `null`), so a line that names a host is never silently skipped.
 */
export function parseKnownHosts(text: string, file: string): KnownHostsEntry[] {
  const entries: KnownHostsEntry[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const fields = trimmed.split(/[ \t]+/);
    let marker: KnownHostsMarker = 'plain';
    if (fields[0]!.startsWith('@')) {
      const word = fields.shift()!;
      marker = word === '@revoked' ? 'revoked' : word === '@cert-authority' ? 'cert-authority' : 'unreadable';
    }
    const [hosts, typeField, keyField] = fields;
    if (!hosts) continue;
    const blob = typeField && keyField ? decodeBase64(keyField) : null;
    const blobType = blob ? keyTypeOf(blob) : null;
    // The type column must name the type the blob itself carries (as OpenSSH requires).
    const readable = blob !== null && blobType !== null && blobType === typeField;
    entries.push({
      file,
      line: i + 1,
      marker,
      hosts,
      keyType: readable ? blobType : null,
      key: readable ? blob : null,
    });
  }
  return entries;
}

/**
 * OpenSSH's `match_pattern`: `*` is any run of characters, `?` exactly one. Both
 * sides are compared as given (the caller lowercases). Linear backtracking: one
 * saved position per star, so a hostile pattern cannot blow up.
 */
export function matchPattern(text: string, pattern: string): boolean {
  let t = 0;
  let p = 0;
  let starP = -1;
  let starT = 0;
  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === '?' || pattern[p] === text[t])) {
      t += 1;
      p += 1;
    } else if (p < pattern.length && pattern[p] === '*') {
      starP = p;
      starT = t;
      p += 1;
    } else if (starP !== -1) {
      p = starP + 1;
      starT += 1;
      t = starT;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') p += 1;
  return p === pattern.length;
}

/**
 * Does a line's host field name `name`? `true`/`false` when it can be evaluated;
 * `null` when it cannot (a hashed name of an unknown scheme or a broken one), in
 * which case nothing tells which host the line is for.
 *
 * A pattern list matches when at least one pattern matches and no negated
 * (`!pattern`) one does, as in OpenSSH's `match_hostname`.
 */
export function hostFieldMatches(hosts: string, name: string): boolean | null {
  if (hosts.startsWith('|')) {
    const parts = hosts.split('|');
    if (parts.length !== 4 || parts[1] !== '1') return null;
    const salt = decodeBase64(parts[2]!);
    const hash = decodeBase64(parts[3]!);
    if (!salt || !hash || hash.length !== 20) return null;
    const mac = createHmac('sha1', salt).update(name).digest();
    return timingSafeEqual(mac, hash);
  }
  let matched = false;
  for (const raw of hosts.split(',')) {
    if (!raw) continue;
    const negated = raw.startsWith('!');
    const pattern = (negated ? raw.slice(1) : raw).toLowerCase();
    if (!matchPattern(name, pattern)) continue;
    if (negated) return false;
    matched = true;
  }
  return matched;
}

/**
 * The names a host is looked up under. `name` is what OpenSSH records: the
 * lowercased host on the default port, `[host]:port` on any other. `plain` is the
 * host without its port, for a non-default port only: OpenSSH also accepts there a
 * key recorded under the plain name.
 */
export function hostKeyNames(host: string, port: number): { name: string; plain: string | null } {
  const lower = host.toLowerCase();
  return port === DEFAULT_SSH_PORT ? { name: lower, plain: null } : { name: `[${lower}]:${port}`, plain: lower };
}

/** A line that decided, or took part in, a verdict. */
export interface HostKeyLine {
  file: string;
  line: number;
}

export type HostKeyVerdict =
  /** A recorded plain key for this host is the presented key. */
  | { kind: 'ok'; at: HostKeyLine }
  /** No line names this host. The only verdict the user may be asked about. */
  | { kind: 'unknown' }
  /** A key of the presented type is recorded for this host and it is another key. */
  | { kind: 'changed'; at: HostKeyLine }
  /** Keys are recorded for this host, none of the presented type. */
  | { kind: 'other-type'; at: HostKeyLine; knownTypes: string[] }
  /** The presented key is listed `@revoked`. */
  | { kind: 'revoked'; at: HostKeyLine }
  /** This host is named by something that cannot be verified. */
  | { kind: 'unverifiable'; why: 'cert-authority' | 'unreadable-line' | 'unreadable-file' | 'presented-key'; at?: HostKeyLine; detail?: string };

export interface HostKeyCheck {
  host: string;
  port: number;
  /** The presented key: the SSH wire blob. */
  key: Uint8Array;
  /**
   * The canonical form of a wire blob, when the caller has one (the transport's
   * key parser). A second way for two encodings of one key to compare equal; never
   * a way for two keys to.
   */
  canonical?: (blob: Buffer) => Buffer | null;
}

function sameKey(a: Buffer, b: Buffer, canonical: HostKeyCheck['canonical']): boolean {
  if (a.equals(b)) return true;
  if (!canonical) return false;
  const ca = canonical(a);
  const cb = canonical(b);
  return ca !== null && cb !== null && ca.equals(cb);
}

const lineOf = (e: KnownHostsEntry): HostKeyLine => ({ file: e.file, line: e.line });

/**
 * The verdict for a presented key against the entries of every known-hosts file.
 *
 * Order, most decisive first: a `@revoked` hit; a `@revoked` line for this host that
 * cannot be read; a match; a different key of the same type; a certificate authority
 * or an unreadable line for this host; keys of other types only; a match under the
 * plain name (non-default port); no line at all.
 */
export function checkHostKey(entries: readonly KnownHostsEntry[], check: HostKeyCheck): HostKeyVerdict {
  const key = Buffer.from(check.key.buffer, check.key.byteOffset, check.key.byteLength);
  const type = keyTypeOf(key);
  if (!type) return { kind: 'unverifiable', why: 'presented-key' };
  const { name, plain } = hostKeyNames(check.host, check.port);

  let ok: KnownHostsEntry | null = null;
  let okPlain: KnownHostsEntry | null = null;
  let changed: KnownHostsEntry | null = null;
  let revoked: KnownHostsEntry | null = null;
  let badRevocation: KnownHostsEntry | null = null;
  let authority: KnownHostsEntry | null = null;
  let unreadable: KnownHostsEntry | null = null;
  let otherType: KnownHostsEntry | null = null;
  const knownTypes = new Set<string>();

  for (const entry of entries) {
    const onName = hostFieldMatches(entry.hosts, name) === true;
    const onPlain = !onName && plain !== null && hostFieldMatches(entry.hosts, plain) === true;
    if (!onName && !onPlain) continue;
    if (entry.marker === 'revoked') {
      if (!entry.key) badRevocation ??= entry;
      else if (sameKey(entry.key, key, check.canonical)) revoked ??= entry;
      continue;
    }
    if (entry.marker === 'cert-authority') {
      authority ??= entry;
      continue;
    }
    if (onPlain) {
      // Under the plain name only a match counts: another port's key is another server's.
      if (entry.marker === 'plain' && entry.key && sameKey(entry.key, key, check.canonical)) okPlain ??= entry;
      continue;
    }
    if (entry.marker === 'unreadable' || !entry.key || !entry.keyType) {
      unreadable ??= entry;
      continue;
    }
    if (sameKey(entry.key, key, check.canonical)) ok ??= entry;
    else if (entry.keyType === type) changed ??= entry;
    else {
      otherType ??= entry;
      knownTypes.add(entry.keyType);
    }
  }

  if (revoked) return { kind: 'revoked', at: lineOf(revoked) };
  if (badRevocation) return { kind: 'unverifiable', why: 'unreadable-line', at: lineOf(badRevocation) };
  if (ok) return { kind: 'ok', at: lineOf(ok) };
  if (changed) return { kind: 'changed', at: lineOf(changed) };
  if (authority) return { kind: 'unverifiable', why: 'cert-authority', at: lineOf(authority) };
  if (unreadable) return { kind: 'unverifiable', why: 'unreadable-line', at: lineOf(unreadable) };
  if (otherType) return { kind: 'other-type', at: lineOf(otherType), knownTypes: [...knownTypes] };
  if (okPlain) return { kind: 'ok', at: lineOf(okPlain) };
  return { kind: 'unknown' };
}

/** The key types recorded as plain keys for this host (for the client's preference order). */
export function knownKeyTypes(entries: readonly KnownHostsEntry[], host: string, port: number): string[] {
  const { name, plain } = hostKeyNames(host, port);
  const typesFor = (n: string): string[] => [
    ...new Set(
      entries
        .filter((e) => e.marker === 'plain' && e.keyType !== null && hostFieldMatches(e.hosts, n) === true)
        .map((e) => e.keyType!),
    ),
  ];
  const named = typesFor(name);
  return named.length > 0 || plain === null ? named : typesFor(plain);
}

/** A file's entries, or why it could not be read. A missing file is an empty one. */
export function readKnownHostsFile(path: string): { entries: KnownHostsEntry[]; error: string | null } {
  try {
    return { entries: parseKnownHosts(readFileSync(path, 'utf8'), path), error: null };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { entries: [], error: null };
    return { entries: [], error: code ?? (err instanceof Error ? err.message : String(err)) };
  }
}

/**
 * Check a presented key against the user's known-hosts file and the app's own. A
 * file that exists and cannot be read refuses (`unverifiable`): it may hold a
 * revocation.
 */
export function verifyHostKey(check: HostKeyCheck, files: readonly string[]): HostKeyVerdict {
  const entries: KnownHostsEntry[] = [];
  for (const file of files) {
    const read = readKnownHostsFile(file);
    if (read.error !== null) {
      return { kind: 'unverifiable', why: 'unreadable-file', at: { file, line: 0 }, detail: read.error };
    }
    entries.push(...read.entries);
  }
  return checkHostKey(entries, check);
}

/** Why a connect was refused on its host key: a verdict that is not `ok`, or the user's own no. */
export type HostKeyRefusal =
  | Exclude<HostKeyVerdict, { kind: 'ok' }>
  | { kind: 'declined' }
  | { kind: 'not-recorded'; detail: string };

const where = (at: HostKeyLine | undefined): string =>
  at ? (at.line > 0 ? `${at.file} line ${at.line}` : at.file) : 'the known hosts files';

/**
 * The refusal as one sentence for the connection error (and the log line). Names
 * the host, the presented key's type and SHA256 fingerprint, and the file and line
 * that decided. No key material.
 */
export function refusalMessage(refusal: HostKeyRefusal, check: Pick<HostKeyCheck, 'host' | 'port' | 'key'>): string {
  const { name } = hostKeyNames(check.host, check.port);
  const type = keyTypeOf(check.key) ?? 'unreadable';
  const presented = `${type} key ${fingerprintOf(check.key)}`;
  switch (refusal.kind) {
    case 'changed':
      return (
        `the host key of ${name} has CHANGED: it presented ${presented}, which is not the key recorded in ` +
        `${where(refusal.at)}. Someone may be intercepting the connection. If the host's key really changed, ` +
        `replace that line and connect again`
      );
    case 'revoked':
      return `${name} presented ${presented}, which is revoked in ${where(refusal.at)}`;
    case 'other-type':
      return (
        `${name} presented ${presented}, but ${where(refusal.at)} records only ` +
        `${refusal.knownTypes.join(', ')} for it. Connect once with ssh to review the new key, then connect again`
      );
    case 'unverifiable':
      if (refusal.why === 'cert-authority') {
        return (
          `${name} is covered by a certificate authority in ${where(refusal.at)}, which Agent Cockpit cannot ` +
          `verify (it presented ${presented}). Add the host's own key to your known_hosts file to connect`
        );
      }
      if (refusal.why === 'unreadable-file') {
        return `the known hosts file ${where(refusal.at)} cannot be read (${refusal.detail ?? 'unknown error'}), so ${name} cannot be verified`;
      }
      if (refusal.why === 'presented-key') return `${name} presented a host key that cannot be read`;
      return `${where(refusal.at)} names ${name} but cannot be read, so the host cannot be verified (it presented ${presented})`;
    case 'declined':
      return `${name} is not a known host and its key (${presented}) was not accepted`;
    case 'not-recorded':
      return `the key of ${name} (${presented}) could not be recorded: ${refusal.detail}`;
    case 'unknown':
      return `${name} is not a known host (it presented ${presented})`;
  }
}

/** A host name the pin file may hold literally: no pattern, list, hash or marker character. */
const PINNABLE_HOST = /^[a-z0-9:][a-z0-9._:%-]{0,254}$/;

/** An unknown host's key, as the user is asked about it. */
export interface HostKeyQuestion {
  /** The resolved host and port the connection goes to. */
  host: string;
  port: number;
  /** What the project calls the host, when that differs (an `~/.ssh/config` alias). */
  alias?: string;
  keyType: string;
  /** `SHA256:` and the unpadded base64 digest. */
  fingerprint: string;
  /** The file an accepted key is recorded in. */
  pinnedPath: string;
}

export interface HostKeyNotice {
  kind: 'pinned' | 'refused';
  title: string;
  body: string;
}

export interface HostKeyTrustDeps {
  /** The app's own known-hosts file. */
  pinnedPath(): string;
  /** Main's own question to the user. Only `true` records the key. */
  confirm(question: HostKeyQuestion): Promise<boolean>;
  /** A visible notice (best effort; the log line is written whatever this does). */
  notify(notice: HostKeyNotice): void;
}

export type HostKeyOffer = { result: 'pinned' } | { result: 'declined' } | { result: 'not-recorded'; detail: string };

/** A refusal's notice is not repeated for the same host and reason within this long. */
const REFUSAL_NOTICE_QUIET_MS = 60_000;

/**
 * The app's trust in SSH host keys beyond the user's own known_hosts file: the pin
 * file, the question that fills it, and the notices.
 */
export class HostKeyTrust {
  private readonly asking = new Map<string, Promise<HostKeyOffer>>();
  private readonly noticed = new Map<string, number>();

  constructor(
    private readonly deps: HostKeyTrustDeps,
    private readonly now: () => number = Date.now,
  ) {}

  /** The app's own known-hosts file. */
  pinnedPath(): string {
    return this.deps.pinnedPath();
  }

  /**
   * Ask the user about an unknown host's key and, only on their yes, record it.
   * Concurrent offers of the same key for the same host share one question. A
   * dismissed dialog, a failed dialog and a failed write all leave nothing recorded.
   */
  offer(host: string, port: number, key: Uint8Array, alias?: string): Promise<HostKeyOffer> {
    const blob = Buffer.from(key);
    const { name } = hostKeyNames(host, port);
    const id = `${name}\n${fingerprintOf(blob)}`;
    const running = this.asking.get(id);
    if (running) return running;
    const asked = this.ask(host, port, blob, alias).finally(() => {
      this.asking.delete(id);
    });
    this.asking.set(id, asked);
    return asked;
  }

  private async ask(host: string, port: number, key: Buffer, alias: string | undefined): Promise<HostKeyOffer> {
    const keyType = keyTypeOf(key);
    const lower = host.toLowerCase();
    if (!keyType) return { result: 'not-recorded', detail: 'the key cannot be read' };
    if (!PINNABLE_HOST.test(lower) || !Number.isInteger(port) || port < 1 || port > 65535) {
      return { result: 'not-recorded', detail: 'the host name cannot be written to a known hosts file' };
    }
    let pinnedPath: string;
    try {
      pinnedPath = this.deps.pinnedPath();
    } catch (err) {
      return { result: 'not-recorded', detail: err instanceof Error ? err.message : String(err) };
    }
    // A key already recorded (another offer settled first, another process wrote it, or the file
    // changed while this one waited) is neither asked about nor written a second time.
    if (isPinned(pinnedPath, lower, port, key)) return { result: 'pinned' };
    const fingerprint = fingerprintOf(key);
    const question: HostKeyQuestion = { host: lower, port, keyType, fingerprint, pinnedPath };
    if (alias && alias.toLowerCase() !== lower) question.alias = alias;
    let accepted = false;
    try {
      accepted = (await this.deps.confirm(question)) === true;
    } catch (err) {
      logger.warn(
        `ssh host key: the question for ${hostKeyNames(lower, port).name} could not be shown: ` +
          `${err instanceof Error ? err.message : String(err)}`,
        'remote-connect',
      );
    }
    if (!accepted) return { result: 'declined' };

    const { name } = hostKeyNames(lower, port);
    // The user may have taken minutes: look again so a line is never recorded twice.
    if (isPinned(pinnedPath, lower, port, key)) return { result: 'pinned' };
    try {
      appendPin(pinnedPath, `${name} ${keyType} ${key.toString('base64')}`);
    } catch (err) {
      return { result: 'not-recorded', detail: err instanceof Error ? err.message : String(err) };
    }
    logger.info(
      `ssh host key: ${name} trusted on first use by the user, ${keyType} ${fingerprint} recorded in ${pinnedPath}`,
      'remote-connect',
    );
    this.notifyQuietly({
      kind: 'pinned',
      title: 'SSH host key saved',
      body: `${name} is now trusted (${keyType} ${fingerprint}).`,
    });
    return { result: 'pinned' };
  }

  /** A refused connect: one log line, and a notice unless the user just said no themselves. */
  refused(refusal: HostKeyRefusal, check: Pick<HostKeyCheck, 'host' | 'port' | 'key'>): string {
    const message = refusalMessage(refusal, check);
    logger.warn(`ssh host key refused (${refusal.kind}): ${message}`, 'remote-connect');
    if (refusal.kind === 'declined') return message;
    const { name } = hostKeyNames(check.host, check.port);
    const id = `${name}\n${refusal.kind}`;
    const last = this.noticed.get(id);
    const at = this.now();
    if (last === undefined || at - last >= REFUSAL_NOTICE_QUIET_MS) {
      this.noticed.set(id, at);
      this.notifyQuietly({ kind: 'refused', title: `SSH connection to ${name} refused`, body: message });
    }
    return message;
  }

  private notifyQuietly(notice: HostKeyNotice): void {
    try {
      this.deps.notify(notice);
    } catch {
      // A notice that cannot be shown changes nothing: the log line is written.
    }
  }
}

/** True when the app's own file already records exactly this key for the host (a missing or unreadable file: false). */
function isPinned(path: string, host: string, port: number, key: Buffer): boolean {
  const read = readKnownHostsFile(path);
  if (read.error !== null) return false;
  return checkHostKey(read.entries, { host, port, key }).kind === 'ok';
}

/**
 * Add one line to the app's known-hosts file: the whole file is written to a
 * temporary name beside it and renamed into place, so a reader never sees half a
 * line. The directory and the file are created when missing.
 */
function appendPin(path: string, entry: string): void {
  let current = '';
  try {
    current = readFileSync(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw err;
  }
  if (current && !current.endsWith('\n')) current += '\n';
  const next = `${current}${entry} agent-cockpit-first-use-${new Date().toISOString()}\n`;
  mkdirSync(dirname(path), { recursive: true });
  const incoming = `${path}.incoming-${randomUUID()}`;
  try {
    const fd = openSync(incoming, 'wx', 0o600);
    try {
      writeSync(fd, next);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(incoming, path);
  } catch (err) {
    rmSync(incoming, { force: true });
    throw err;
  }
}

/** A string for a native dialog: control and invisible format characters removed, one line, clipped. */
const dialogText = (v: string, max = 200): string =>
  v
    // eslint-disable-next-line no-control-regex -- control characters are what is removed
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** The text of main's first-use dialog. Pure, so the wording is tested. */
export function unknownHostPrompt(q: HostKeyQuestion): { message: string; detail: string } {
  const target = q.port === DEFAULT_SSH_PORT ? q.host : `${q.host} port ${q.port}`;
  const shown = q.alias ? `${dialogText(q.alias)} (${target})` : target;
  return {
    message: `Trust the SSH host ${shown}?`,
    detail:
      `This host is not in your known_hosts file, so its identity cannot be checked.\n\n` +
      `Its ${q.keyType} key fingerprint is:\n${q.fingerprint}\n\n` +
      `Compare it with the fingerprint you were given for this host (on the host: ssh-keygen -lf on its ` +
      `host key file). If they differ, cancel: someone may be intercepting the connection.\n\n` +
      `Trusting it records the key in Agent Cockpit's own file (${q.pinnedPath}). ` +
      `Your ~/.ssh/known_hosts is not changed.`,
  };
}

/** Main's own first-use question: Cancel is the default and the dismiss answer. */
async function confirmUnknownHostDialog(question: HostKeyQuestion): Promise<boolean> {
  const options: Electron.MessageBoxOptions = {
    type: 'warning',
    buttons: ['Cancel', 'Trust This Host'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    ...unknownHostPrompt(question),
  };
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const answer = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  return answer.response === 1;
}

/**
 * Notifications still on screen. Electron may collect a `Notification` nothing
 * references (its `click`/`close` events then never fire and the banner can vanish),
 * so each one is held until the system reports it done; the oldest are dropped past
 * a bound because not every platform reports a close.
 */
const heldNotifications: Notification[] = [];
const MAX_HELD_NOTIFICATIONS = 16;

/** How many notices are held (tests). */
export function heldNotificationCount(): number {
  return heldNotifications.length;
}

function showHostKeyNotice(notice: HostKeyNotice): void {
  if (!Notification.isSupported()) return;
  const note = new Notification({ title: notice.title, body: notice.body.slice(0, 300) });
  const release = (): void => {
    const at = heldNotifications.indexOf(note);
    if (at >= 0) heldNotifications.splice(at, 1);
  };
  note.on('close', release);
  note.on('click', release);
  note.on('failed', release);
  heldNotifications.push(note);
  if (heldNotifications.length > MAX_HELD_NOTIFICATIONS) heldNotifications.shift();
  note.show();
}

let appTrust: HostKeyTrust | null = null;

/** The app's one trust object: the pin file in `userData`, main's native dialog, an OS notification. */
export function appHostKeyTrust(): HostKeyTrust {
  appTrust ??= new HostKeyTrust({
    pinnedPath: () => join(app.getPath('userData'), PINNED_HOSTS_FILE),
    confirm: confirmUnknownHostDialog,
    notify: showHostKeyNotice,
  });
  return appTrust;
}
