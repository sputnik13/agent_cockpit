/**
 * The first-run setup check (docs/design/ui-ux-revamp.md, "First run"): the tools the app
 * starts by name, and whether main finds each on its PATH (the login shell's PATH it imported
 * at startup, plus the fixed fallback directories; electron/main/pathBootstrap.ts). A lookup
 * only: nothing is run, installed or changed.
 */

/** Every tool the check looks for, in the order the welcome lists them. */
export const SETUP_TOOLS = ['git', 'tmux', 'br', 'claude', 'codex', 'pi'] as const;

export type SetupToolName = (typeof SETUP_TOOLS)[number];

export interface SetupToolResult {
  name: SetupToolName;
  /** Where it was found; null when no directory on the PATH holds an executable of that name. */
  path: string | null;
}

export interface SetupCheckResult {
  tools: SetupToolResult[];
  /** How many directories the PATH held when the check ran. */
  pathDirs: number;
}
