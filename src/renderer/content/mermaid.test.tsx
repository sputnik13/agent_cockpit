// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { SCHEMES } from '@shared/schemes';
import { useSettingsStore } from '../settings/settingsStore';

// A stand-in mermaid: records each initialize and render, and returns a tiny SVG.
const mermaid = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(async (id: string) => ({ svg: `<svg id="${id}"><text>diagram</text></svg>` })),
  registerLayoutLoaders: vi.fn(),
}));
vi.mock('mermaid', () => ({ default: mermaid }));
vi.mock('@mermaid-js/layout-elk', () => ({ default: [] }));

import { MermaidFrame } from './mermaid';

const priorSettings = useSettingsStore.getState().settings;
const setSettings = (patch: Partial<typeof priorSettings>): void =>
  act(() => {
    useSettingsStore.setState((st) => ({ settings: { ...st.settings, ...patch } }));
  });

afterEach(() => {
  cleanup();
  useSettingsStore.setState({ settings: priorSettings });
  vi.clearAllMocks();
});

const lastThemeVariables = () =>
  (mermaid.initialize.mock.calls.at(-1)![0] as { themeVariables: Record<string, unknown> })
    .themeVariables;

describe('MermaidFrame and the colour scheme', () => {
  it('draws with the scheme in force and again after a scheme change, not after an unrelated setting', async () => {
    setSettings({ colorScheme: 'nord', matchSystemScheme: false });
    render(<MermaidFrame source="graph TD; a-->b" />);
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(1));
    expect(lastThemeVariables().primaryColor).toBe(SCHEMES.nord.ui.elev);

    setSettings({ fontSize: priorSettings.fontSize + 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(mermaid.render).toHaveBeenCalledTimes(1);

    setSettings({ colorScheme: 'github-light' });
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(2));
    expect(lastThemeVariables().primaryColor).toBe(SCHEMES['github-light'].ui.elev);
    expect(lastThemeVariables().darkMode).toBe(false);
  });
});
