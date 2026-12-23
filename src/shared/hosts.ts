/**
 * First-class hosts (docs/ARCHITECTURE.md "Hosts (first-class, derived from projects)"): a host is
 * derived from the projects that use it, by the same identity the shared SSH pool
 * keys on (`hostLinkKey`: resolved user, host, port and identity file). Projects
 * stay 1:1 with a host; a host has a stable id, a display name, a short code and an
 * identity hue. A host can also be added without a project, and its address edited
 * (package H5); one added by mistake can be removed while nothing uses it. Shared by main (derivation, validation) and the renderer (Hosts
 * dialog, chips).
 */
import type { ConnectionState } from './providers/types';

/** The built-in host: this computer. Never stored. */
export const LOCAL_HOST_ID = 'local';

/** The local host's short code (docs/design/ui-host-project-model.md "Host chip"). */
export const LOCAL_SHORT_CODE = 'loc';

/** A host's display name when the user has not named it: what the user typed for this computer. */
export const LOCAL_HOST_NAME = 'This computer';

/** The longest display name a rename accepts. */
export const HOST_NAME_MAX = 64;

/** One of the four host identity hues (`--color-host-1` to `--color-host-4`). */
export type HostHue = 1 | 2 | 3 | 4;

/** A remote host's address as typed: user, host name or SSH alias, port, and an optional identity file. */
export interface HostAddress {
  user: string;
  host: string;
  port: number;
  /** An explicit identity file; absent means the SSH agent, `~/.ssh/config` or the default keys. */
  identityPath?: string;
}

/** The longest user, host and identity-file text an address accepts. */
export const HOST_ADDRESS_FIELD_MAX = { user: 256, host: 255, identityPath: 4096 } as const;

/** A host as the renderer sees it (`hosts:list`). */
export interface HostInfo {
  /** `local`, or a UUID kept in the app store per host identity. */
  hostId: string;
  kind: 'local' | 'remote';
  /** The display name: the user's name for it, else the SSH alias or host name as typed. */
  name: string;
  /** Whether `name` is the user's own (a rename); false when it is the default. */
  named: boolean;
  /** Up to three characters, unique among the listed hosts; `loc` for this computer. */
  shortCode: string;
  /** Identity hue, assigned in the order hosts were first seen; null for this computer (neutral). */
  hue: HostHue | null;
  /**
   * `user@host:port` as typed in the host's first project (or, for a host added without a project, as
   * added); null for this computer.
   */
  address: string | null;
  /** The same address as fields (what the Edit address form starts from); null for this computer. */
  addressFields: HostAddress | null;
  /** The resolved target `user@hostname:port` (after `~/.ssh/config`); null for this computer. */
  target: string | null;
  /** The identity file the connection uses, when one is set or configured. */
  identityFile: string | null;
  /** The host's own connection state (its `HostConnection`); always `connected` for this computer. */
  state: ConnectionState;
  /** The reason of the last failure or loss, when there is one. */
  detail: string | null;
  /** When the host entered `state` in this app run; null when not known (never connected). */
  since: string | null;
  /** The projects on the host, in project order. */
  projectIds: string[];
  /**
   * The projects with windows on the host that is not their home (step 4, P4.5), oldest window first. Absent when
   * there is none. Never a project's own host: that is `projectIds`.
   */
  windowProjectIds?: string[];
  /**
   * What else names the host by its id (the step-4 tables): window records, panel pins and review-note locations.
   * Null for this computer. A host with any of these, or with a project, cannot be removed.
   */
  uses: HostUses | null;
  /**
   * Whether the host was added in the Hosts dialog (it has a stored address). Only such a host can be removed: one
   * listed only through its projects leaves the list with its last project.
   */
  added: boolean;
}

/** The records that name a host by id besides its projects (window records, panel pins, note locations). */
export interface HostUses {
  /** Window records of a project that exists. */
  windows: number;
  /** Window records whose project was removed: nothing in the app clears them yet, so they keep the host. */
  orphanWindows: number;
  pins: number;
  notes: number;
}

function count(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

/** Whether the Hosts dialog offers Remove for a host: only a remote host added in the dialog (it has a stored address). */
export function hostRemovable(host: Pick<HostInfo, 'kind' | 'added'>): boolean {
  return host.kind === 'remote' && host.added;
}

/**
 * Why a host cannot be removed from the Hosts dialog, or null when it can: only a remote host with no project, no
 * window record, no panel pin and no note location, that is not connected, can be (a host added by mistake). Main
 * checks this again, and again inside the removal's transaction; the dialog uses it to explain a disabled Remove.
 */
export function hostRemoveBlock(
  host: Pick<HostInfo, 'kind' | 'projectIds' | 'uses' | 'state'>,
): string | null {
  if (host.kind !== 'remote' || host.uses === null) return 'this computer is always listed';
  const reasons: string[] = [];
  if (host.projectIds.length > 0) reasons.push(`${count(host.projectIds.length, 'project uses', 'projects use')} it`);
  const { windows, orphanWindows, pins, notes } = host.uses;
  if (windows > 0) reasons.push(`${count(windows, 'window remembers', 'windows remember')} it`);
  if (orphanWindows > 0) {
    reasons.push(
      `${count(orphanWindows, 'window record from a removed project names', 'window records from removed projects name')} it; they cannot be cleared yet`,
    );
  }
  if (pins > 0) reasons.push(`${count(pins, 'panel is', 'panels are')} pinned to it`);
  if (notes > 0) reasons.push(`${count(notes, 'note is', 'notes are')} kept on it`);
  if (reasons.length === 0 && (host.state === 'connected' || host.state === 'connecting' || host.state === 'reconnecting')) {
    reasons.push('it is connected');
  }
  return reasons.length > 0 ? reasons.join('; ') : null;
}

/**
 * What an address edit will do (`hosts:preview-edit`), shown before the user confirms. `token` names exactly this
 * preview: `hosts:edit` applies only with the token of the current state, so a change in between asks again.
 */
export interface HostEditPreview {
  hostId: string;
  /** The host's address now and after the edit (`user@host:port`). */
  from: string;
  to: string;
  /**
   * `same-host`: the new address resolves to the same account and machine (the host keeps its identity);
   * `new-identity`: it resolves elsewhere and the host takes the new identity (same id, name and hue);
   * `joins-host`: it resolves to another host the app knows, which the projects join.
   */
  outcome: 'same-host' | 'new-identity' | 'joins-host';
  /** For `joins-host`: the host the projects join. */
  joins: { hostId: string; name: string } | null;
  /** Every project of the host, with its address before and after. */
  projects: Array<{ projectId: string; from: string; to: string }>;
  /** The projects that are open now: they are disconnected before anything is written. */
  disconnects: string[];
  token: string;
}

/** What an applied address edit did. */
export interface HostEditResult {
  /** The host the projects are on now (for `joins-host`, the joined one). */
  host: HostInfo;
  /** Projects whose connection was rewritten. */
  projectIds: string[];
  /** Projects that were disconnected first. */
  disconnected: string[];
}

/** `user@host:port`. */
export function formatHostAddress(address: Pick<HostAddress, 'user' | 'host' | 'port'>): string {
  return `${address.user}@${address.host}:${address.port}`;
}

/** Whitespace, control characters (C0, DEL, C1) and Unicode format characters (zero-width, bidi, tags, BOM). */
const HIDDEN_CHAR = /[\s\p{Cc}\p{Cf}]/u;
/** An identity file may contain spaces, but no control or format character. */
const BAD_PATH_CHAR = /[\p{Cc}\p{Cf}]/u;
/**
 * A host name or SSH alias, and a user name: ASCII letters, digits, `.`, `-` and `_`, not starting with `.` or `-`
 * (a leading dash would read as an ssh option). So no `@`, `:`, `/`, brackets, and no non-ASCII look-alike. An IPv6
 * literal or another form goes through an alias in `~/.ssh/config`. A user may end with `$` (machine accounts).
 */
const HOST_TEXT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const USER_TEXT = /^[A-Za-z0-9_][A-Za-z0-9._-]*\$?$/;

function addressText(value: unknown, field: 'user' | 'host', current: string | undefined): string {
  if (typeof value !== 'string') throw new Error(`invalid ${field}`);
  const text = value.trim();
  if (text.length === 0) throw new Error(`a ${field} is required`);
  // A value the host already has is kept as it is: these rules are for what the user types new, and a host made
  // by an older build or a project's own dialog (which checks less) must stay editable in its other fields.
  if (current !== undefined && text === current) return text;
  if (text.length > HOST_ADDRESS_FIELD_MAX[field]) {
    throw new Error(`a ${field} is at most ${HOST_ADDRESS_FIELD_MAX[field]} characters`);
  }
  if (HIDDEN_CHAR.test(text)) throw new Error(`a ${field} has no spaces, control or invisible characters`);
  if (text.startsWith('-')) throw new Error(`a ${field} cannot start with "-"`);
  if (field === 'host' && !HOST_TEXT.test(text)) {
    throw new Error(
      'a host is a host name or SSH alias of ASCII letters, digits, ".", "-" and "_" (use an alias in ~/.ssh/config for an IPv6 address)',
    );
  }
  if (field === 'user' && !USER_TEXT.test(text)) {
    throw new Error('a user is ASCII letters, digits, ".", "-" and "_" (no "@", ":" or "/")');
  }
  return text;
}

/**
 * A host address from untrusted input (the renderer): trimmed and checked; the port is a whole number from 1 to
 * 65535; an empty or absent identity file means none. `withIdentity: false` ignores any identity file (an address
 * edit changes only user, host and port; each project keeps its own identity file). `current` is the address the
 * host has now: a field left as it is passes unchecked (only new input meets the rules above).
 */
export function normalizeHostAddress(
  raw: unknown,
  opts: { withIdentity: boolean; current?: Pick<HostAddress, 'user' | 'host'> | null },
): HostAddress {
  if (typeof raw !== 'object' || raw === null) throw new Error('invalid address');
  const r = raw as Record<string, unknown>;
  const user = addressText(r.user, 'user', opts.current?.user);
  const host = addressText(r.host, 'host', opts.current?.host);
  const port = r.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('a port is a whole number from 1 to 65535');
  }
  const address: HostAddress = { user, host, port };
  if (opts.withIdentity && r.identityPath !== undefined && r.identityPath !== null) {
    if (typeof r.identityPath !== 'string') throw new Error('invalid identity file');
    const path = r.identityPath.trim();
    if (path.length > HOST_ADDRESS_FIELD_MAX.identityPath) {
      throw new Error(`an identity file is at most ${HOST_ADDRESS_FIELD_MAX.identityPath} characters`);
    }
    if (BAD_PATH_CHAR.test(path)) throw new Error('an identity file has no control or invisible characters');
    if (path.length > 0) address.identityPath = path;
  }
  return address;
}

/** What a host-wide Connect or Disconnect did, per project. */
export interface HostActionResult {
  /** Projects the action was applied to. */
  projectIds: string[];
  /** Projects it failed for, with the reason. */
  failures: Array<{ projectId: string; message: string }>;
}

/** The hue of the `index`-th remote host (0-based, in first-seen order): four hues, repeating. */
export function hueAt(index: number): HostHue {
  return ((((index % 4) + 4) % 4) + 1) as HostHue;
}

/** The letters and digits of a name, lower-cased. */
function alnum(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * A short code for `name`, unique against `taken` (which it does not modify): the
 * first three letters or digits, else the first two plus a digit 2 to 9, else the
 * first letter plus two digits. `loc` is reserved for this computer. Never empty.
 */
export function suggestShortCode(name: string, taken: ReadonlySet<string>): string {
  const base = alnum(name) || 'h';
  const free = (code: string): boolean => code !== LOCAL_SHORT_CODE && !taken.has(code);
  const three = base.slice(0, 3);
  if (free(three)) return three;
  const two = base.slice(0, 2);
  for (let d = 2; d <= 9; d += 1) if (free(`${two}${d}`)) return `${two}${d}`;
  const one = base.slice(0, 1);
  for (let n = 10; n <= 99; n += 1) if (free(`${one}${n}`)) return `${one}${n}`;
  return `${one}${taken.size}`.slice(0, 3);
}

/** Short codes for names in order, each unique against the ones before it (and `loc`). */
export function assignShortCodes(names: readonly string[]): string[] {
  const taken = new Set<string>([LOCAL_SHORT_CODE]);
  return names.map((name) => {
    const code = suggestShortCode(name, taken);
    taken.add(code);
    return code;
  });
}

/** A display name as stored: trimmed and bounded; empty means "use the default". */
export function normalizeHostName(name: unknown): string | null {
  if (typeof name !== 'string') throw new Error('invalid host name');
  const trimmed = name.replace(/\s+/g, ' ').trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > HOST_NAME_MAX) throw new Error(`a host name is at most ${HOST_NAME_MAX} characters`);
  return trimmed;
}
