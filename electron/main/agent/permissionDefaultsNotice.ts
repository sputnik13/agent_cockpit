/**
 * The one-time notice of the conversion `permissionDefaultsMigration.ts` made: a profile whose stored Ask default
 * became Auto is told so once, in the window (which harnesses, the backup's name and folder, where to change it).
 * docs/DESIGN.md "Agent permission defaults (persisted data)".
 *
 * - **Only after a conversion that changed something.** What happened is read from the conversion's own marker
 *   (`MODEL_META_KEYS.agentPermissionsAutoDefault`): only `outcome: 'converted'` with at least one harness this build
 *   knows gives a notice. A fresh profile, one with nothing to convert and one whose settings file could not be read
 *   give none, and write nothing.
 * - **Shown once, in one run of the app.** Its own marker (`MODEL_META_KEYS.agentPermissionsAutoDefaultNotice`, the
 *   database, never `config.json`: an older build's settings save would drop it and the notice would come back) is
 *   written BEFORE the notice is first handed to a window. After that it is held in memory until dismissed, so a
 *   window that reloads in the same run still shows it; a later run never does.
 * - **Never blocks, never repeats.** A marker that cannot be written means the notice is NOT shown (handing it out
 *   unmarked would show it again at every start for as long as the write fails): its content goes to the log as a
 *   WARN instead. Nothing here throws, and nothing runs at startup: the first read is the window's own request.
 *
 * No log line carries a path: the backup is named by its file name, the folder only in the notice itself.
 */
import type { ConvertedHarness, PermissionDefaultsNotice } from '@shared/agent/permissions';

const CONVERTED: readonly ConvertedHarness[] = ['claude', 'codex', 'agy'];

/** A plain file name (the marker stores the backup's `basename`): anything else is not shown as one. */
const isFileName = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 255 && !/[/\\]/.test(v);

export interface DefaultsNoticeDeps {
  /** The conversion's marker as stored (JSON), or null when the conversion has not run. */
  conversion(): string | null;
  /** The notice's own marker. */
  shown: { get(): string | null; set(value: string): void };
  /** The folder the settings file, and so its backup, is in. */
  folder(): string;
  log(level: 'info' | 'warn', message: string): void;
  now?: () => Date;
}

export interface DefaultsNotice {
  /** The notice to show now, or null. Never throws. */
  take(): PermissionDefaultsNotice | null;
  /** The user dismissed it: not handed out again. */
  dismiss(): void;
}

/** What the conversion's marker says was converted, or null when it converted nothing (or cannot be read). */
export function convertedOf(marker: string | null): { converted: ConvertedHarness[]; backup: string | null } | null {
  if (marker === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(marker);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o['outcome'] !== 'converted' || !Array.isArray(o['converted'])) return null;
  const named = o['converted'] as unknown[];
  const converted = CONVERTED.filter((h) => named.includes(h));
  if (converted.length === 0) return null;
  const backup = o['backup'];
  return { converted, backup: isFileName(backup) ? backup : null };
}

export function createPermissionDefaultsNotice(deps: DefaultsNoticeDeps): DefaultsNotice {
  /** Undefined until the first `take` decided; then the notice while it is not dismissed, else null. */
  let pending: PermissionDefaultsNotice | null | undefined;
  const decide = (): PermissionDefaultsNotice | null => {
    try {
      if (deps.shown.get() !== null) return null;
      const found = convertedOf(deps.conversion());
      if (!found) return null;
      const notice: PermissionDefaultsNotice = { ...found, folder: deps.folder() };
      try {
        deps.shown.set(JSON.stringify({ at: (deps.now?.() ?? new Date()).toISOString() }));
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        deps.log(
          'warn',
          `agent permission defaults: the one-time notice could not be recorded as shown (${why}), so it is not shown. ` +
            `New sessions start at Auto: the stored Ask default was converted for ${found.converted.join(', ')}` +
            `${found.backup ? `; the settings file as it was is kept as ${found.backup} beside it` : ''}. Change it in Preferences.`,
        );
        return null;
      }
      return notice;
    } catch (error) {
      deps.log('warn', `agent permission defaults: the one-time notice was not read (${error instanceof Error ? error.message : String(error)})`);
      return null;
    }
  };
  return {
    take: () => {
      if (pending === undefined) pending = decide();
      return pending;
    },
    dismiss: () => {
      pending = null;
    },
  };
}
