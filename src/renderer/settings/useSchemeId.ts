import { useSyncExternalStore } from 'react';
import { getUserSchemesVersion, onUserSchemesChange, resolveSchemeId, type AnySchemeId } from '@shared/schemes';
import { useSettingsStore } from './settingsStore';
import { onSystemAppearanceChange, schemeKeyOf, systemIsDark } from './scheme';

/** Whether the system shows dark, re-rendering when it switches. */
export function useSystemDark(): boolean {
  return useSyncExternalStore(onSystemAppearanceChange, systemIsDark);
}

/** The held user schemes' version, re-rendering when a scheme file loads, changes or goes. */
export function useUserSchemesVersion(): number {
  return useSyncExternalStore(onUserSchemesChange, getUserSchemesVersion);
}

/**
 * The scheme in force in this window, re-rendering when the setting, (with "Match the system" on) the system
 * appearance, or the user schemes change. Surfaces that cannot read CSS variables (the terminals, Mermaid) key on it.
 */
export function useSchemeId(): AnySchemeId {
  const colorScheme = useSettingsStore((s) => s.settings.colorScheme);
  const matchSystemScheme = useSettingsStore((s) => s.settings.matchSystemScheme);
  const lightScheme = useSettingsStore((s) => s.settings.lightScheme);
  const darkScheme = useSettingsStore((s) => s.settings.darkScheme);
  const systemDark = useSystemDark();
  // Read so a stored user scheme id re-resolves once its file loads (and falls back when it goes).
  useUserSchemesVersion();
  return resolveSchemeId({ colorScheme, matchSystemScheme, lightScheme, darkScheme }, systemDark);
}

/** {@link schemeKeyOf} of the scheme in force: what terminals and Mermaid key their re-theme on. */
export function useSchemeKey(): string {
  return schemeKeyOf(useSchemeId());
}
