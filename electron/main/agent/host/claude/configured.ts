/**
 * Claude's own configured effort, fast mode, advisor and auto-compact window, from the settings layers the binary reports (`get_settings`
 * `sources`): read where the binary runs (a remote session's host, `CLAUDE_CONFIG_DIR` honoured by the binary
 * itself), never from a file here, and never written.
 */

/** One settings layer, only the keys used here. */
export interface ClaudeSettingsLayer {
  effortLevel?: unknown;
  modelSettings?: unknown;
  fastMode?: unknown;
  fastModePerSessionOptIn?: unknown;
  /** The advisor model (`/advisor` saves it). */
  advisorModel?: unknown;
  /** The auto-compact window in tokens; per model under `modelSettings` too (`/autocompact` saves there). */
  autoCompactWindow?: unknown;
}

/** Settings layers below the session's flag layer, highest precedence first (managed policy wins). */
const PRECEDENCE = ['policySettings', 'localSettings', 'projectSettings', 'userSettings'] as const;

/** The non-flag layers of a `get_settings` answer, highest precedence first; an unknown source is left out. */
export function configLayersOf(sources: ReadonlyArray<{ source?: unknown; settings?: unknown } | null | undefined>): ClaudeSettingsLayer[] {
  const layers: ClaudeSettingsLayer[] = [];
  for (const name of PRECEDENCE) {
    const s = sources.find((x) => x?.source === name)?.settings;
    if (s && typeof s === 'object' && !Array.isArray(s)) {
      const l = s as Record<string, unknown>;
      layers.push({
        effortLevel: l['effortLevel'],
        modelSettings: l['modelSettings'],
        fastMode: l['fastMode'],
        fastModePerSessionOptIn: l['fastModePerSessionOptIn'],
        advisorModel: l['advisorModel'],
        autoCompactWindow: l['autoCompactWindow'],
      });
    }
  }
  return layers;
}

/**
 * A model name as `modelSettings` keys it: the canonical name also matches its dated, `[1m]`, Bedrock and Vertex
 * spellings (the SDK's `Settings.modelSettings`).
 */
export function canonicalModel(name: string): string {
  return name
    .toLowerCase()
    .replace(/\[1m\]$/, '')
    .replace(/^(?:[a-z]{2,4}\.)?anthropic\./, '')
    .replace(/-v\d+(?::\d+)?$/, '')
    .replace(/[@-]\d{8}$/, '');
}

/**
 * The effort Claude's settings name for this model: a `modelSettings` entry for it (what `/effort` saves), else the
 * top-level `effortLevel`; null when neither is set.
 */
export function configuredEffort(layers: readonly ClaudeSettingsLayer[], model: { id: string; resolved?: string }): string | null {
  const names = new Set([model.id, model.resolved].filter((n): n is string => !!n).map(canonicalModel));
  for (const l of layers) {
    const ms = l.modelSettings;
    if (!ms || typeof ms !== 'object' || Array.isArray(ms)) continue;
    for (const [key, entry] of Object.entries(ms as Record<string, unknown>)) {
      const level = (entry as { effortLevel?: unknown } | null)?.effortLevel;
      if (names.has(canonicalModel(key)) && typeof level === 'string' && level.length > 0) return level;
    }
  }
  for (const l of layers) if (typeof l.effortLevel === 'string' && l.effortLevel.length > 0) return l.effortLevel;
  return null;
}

/** The advisor model Claude's settings name (the highest layer that names one), or null. */
export function configuredAdvisor(layers: readonly ClaudeSettingsLayer[]): string | null {
  for (const l of layers) if (typeof l.advisorModel === 'string' && l.advisorModel.length > 0) return l.advisorModel;
  return null;
}

/**
 * The auto-compact window Claude's settings name for this model, as the binary resolves it: per layer, highest
 * first, a `modelSettings` entry for the model, else the layer's top-level value. `'auto'` (or nothing set) means
 * the window Claude tunes for the model.
 */
export function configuredWindow(layers: readonly ClaudeSettingsLayer[], model: { id: string; resolved?: string }): number | 'auto' {
  const names = new Set([model.id, model.resolved].filter((n): n is string => !!n).map(canonicalModel));
  const valid = (v: unknown): number | 'auto' | null =>
    v === 'auto' ? 'auto' : typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;
  for (const l of layers) {
    const ms = l.modelSettings;
    if (ms && typeof ms === 'object' && !Array.isArray(ms)) {
      for (const [key, entry] of Object.entries(ms as Record<string, unknown>)) {
        const w = valid((entry as { autoCompactWindow?: unknown } | null)?.autoCompactWindow);
        if (names.has(canonicalModel(key)) && w !== null) return w;
      }
    }
    const top = valid(l.autoCompactWindow);
    if (top !== null) return top;
  }
  return 'auto';
}

/** Whether Claude's settings turn fast mode on for new sessions (`fastMode`, unless it is opt-in per session). */
export function configuredFast(layers: readonly ClaudeSettingsLayer[]): boolean {
  if (layers.some((l) => l.fastModePerSessionOptIn === true)) return false;
  const set = layers.find((l) => typeof l.fastMode === 'boolean');
  return set?.fastMode === true;
}
