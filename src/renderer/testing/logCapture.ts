import type { RendererLogInput } from '@shared/logs';

/**
 * Capture what the renderer writes to the app log (`logDiagnostic` sends each
 * entry to main through `window.api.logs.append`). Installs the bridge method on
 * the current `window.api`, keeping whatever else a test put there.
 */
export function captureRendererLogs(): { entries: RendererLogInput[]; messages: () => string[] } {
  const entries: RendererLogInput[] = [];
  const w = window as unknown as { api?: Record<string, unknown> };
  const api = (w.api ??= {});
  api['logs'] = {
    ...((api['logs'] as object | undefined) ?? {}),
    append: (entry: RendererLogInput) => {
      entries.push(entry);
      return Promise.resolve();
    },
  };
  return { entries, messages: () => entries.map((e) => e.message) };
}
