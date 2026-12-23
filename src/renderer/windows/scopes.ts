/**
 * Renderer helpers for terminal scopes (step 4, P4.5; `@shared/hostProject/scope`). A scope id addresses ONLY terminal
 * and mux calls and the renderer's terminal stores (`terminalsStore`, `muxTopologyStore`, `terminalRegistry`,
 * `terminalEpochStore`, the mux tab-action registry). Everything that means a project (a `projectsStore` lookup, a
 * log scope, the unified strip's registries, a `localStorage` key) takes {@link projectOfScope} of it first.
 *
 * The home scope id IS the project id, so every helper here is the identity for a project with one host.
 */
import { isHomeScopeId, parseTerminalScopeId } from '@shared/hostProject/scope';

/** The project a terminal scope id belongs to; the id itself for a home scope (or a string that is not a scope id). */
export function projectOfScope(id: string): string {
  return parseTerminalScopeId(id)?.projectId ?? id;
}

/** Whether `id` is an attachment of a project to a host other than its home. */
export function isOffHomeScope(id: string | null | undefined): id is string {
  return typeof id === 'string' && id.length > 0 && !isHomeScopeId(id) && parseTerminalScopeId(id) !== null;
}
