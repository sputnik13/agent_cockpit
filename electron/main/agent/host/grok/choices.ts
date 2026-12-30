/**
 * Where a grok session's model pick is kept: app memory by grok session id (`userData/grok-session-choices.json`),
 * never grok's own config. The same store and file form as agy's (`../agy/choices.ts`), in a file of its own.
 */
import { fileAgyChoices, memoryAgyChoices, type AgyChoiceStore } from '../agy/choices';

let where: (() => string) | null = null;
let shared: AgyChoiceStore | null = null;

/** Main names the profile's file once, at startup (`electron/main/agent/index.ts`); until then choices are kept in memory. */
export function configureGrokChoices(path: () => string): void {
  where = path;
  shared = null;
}

/** The store every grok adapter of this app shares. */
export function grokChoices(): AgyChoiceStore {
  shared ??= where ? fileAgyChoices(where) : memoryAgyChoices();
  return shared;
}
