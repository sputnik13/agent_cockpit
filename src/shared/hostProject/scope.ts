/**
 * Terminal scopes (docs/ARCHITECTURE.md "Windows on Other Hosts"): the unit main attaches a
 * project to a host with. A scope is `(projectId, hostId)`; its id is a string the terminal and mux IPC, main's
 * session map and the renderer's terminal stores key by.
 *
 * - The HOME scope id of a project IS its project id (string equality): every map keyed by project id keeps its key
 *   for a project with one host, and nothing that existed before step 4 changes.
 * - Any other host's scope id is `projectId NUL hostId`. NUL never occurs in a project id (a UUID) or a host id
 *   (`local` or a UUID; `keys.ts` refuses NUL there), so the parse is exact.
 *
 * A scope id is NEVER persisted and never stands for a project: it must not reach a `projectsStore` lookup, a
 * `localStorage` key (layout, strip order, tab labels) or a store row. {@link TerminalScopeId} is branded so a value
 * minted here is visibly one; {@link scopeProjectId} is the only way back to the project.
 *
 * Pure: no Node or DOM imports (shared by main and the renderer).
 */

declare const terminalScopeBrand: unique symbol;

/** A terminal scope id: a project id (its home scope) or `projectId NUL hostId`. */
export type TerminalScopeId = string & { readonly [terminalScopeBrand]: true };

/** Separates the project id from the host id in a non-home scope id. */
export const SCOPE_SEPARATOR = '\0';

export class ScopeIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScopeIdError';
  }
}

function checkPart(name: string, value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new ScopeIdError(`${name} is empty`);
  if (value.includes(SCOPE_SEPARATOR)) throw new ScopeIdError(`${name} contains NUL`);
  return value;
}

/** The home scope of a project: its project id. */
export function homeScopeId(projectId: string): TerminalScopeId {
  return checkPart('project id', projectId) as TerminalScopeId;
}

/**
 * The scope of `projectId` on `hostId`, given the project's home host: the project id itself when `hostId` is the
 * home host, else `projectId NUL hostId`.
 */
export function terminalScopeId(projectId: string, hostId: string, homeHostId: string | null): TerminalScopeId {
  checkPart('project id', projectId);
  checkPart('host id', hostId);
  if (hostId === homeHostId) return projectId as TerminalScopeId;
  return `${projectId}${SCOPE_SEPARATOR}${hostId}` as TerminalScopeId;
}

/** Whether `id` is a home scope (a plain project id, no separator). */
export function isHomeScopeId(id: string): boolean {
  return typeof id === 'string' && id.length > 0 && !id.includes(SCOPE_SEPARATOR);
}

/**
 * The parts of a scope id: its project and, for a non-home scope, its host (null for a home scope). Null for a string
 * that is not a scope id (empty, an empty part, or more than one separator).
 */
export function parseTerminalScopeId(id: string): { projectId: string; hostId: string | null } | null {
  if (typeof id !== 'string' || id.length === 0) return null;
  const at = id.indexOf(SCOPE_SEPARATOR);
  if (at < 0) return { projectId: id, hostId: null };
  const projectId = id.slice(0, at);
  const hostId = id.slice(at + 1);
  if (projectId.length === 0 || hostId.length === 0 || hostId.includes(SCOPE_SEPARATOR)) return null;
  return { projectId, hostId };
}

/** The project a scope id belongs to (the only way from a scope back to a project). Throws for a non-scope string. */
export function scopeProjectId(id: string): string {
  const parsed = parseTerminalScopeId(id);
  if (!parsed) throw new ScopeIdError('not a terminal scope id');
  return parsed.projectId;
}

/**
 * A scope id as text for a message or a log line: `projectId` for a home scope, `projectId on host hostId` for
 * another. Never contains NUL (a raw NUL in a message is invisible and truncates C strings); any other NUL is shown
 * as `\0`.
 */
export function describeScopeId(id: string): string {
  const parsed = typeof id === 'string' ? parseTerminalScopeId(id) : null;
  if (parsed?.hostId) return `${parsed.projectId} on host ${parsed.hostId}`;
  return String(id).split(SCOPE_SEPARATOR).join('\\0');
}

/** A string read from a boundary (IPC) as a scope id, or null when it is not one. */
export function asTerminalScopeId(id: unknown): TerminalScopeId | null {
  return typeof id === 'string' && parseTerminalScopeId(id) !== null ? (id as TerminalScopeId) : null;
}
