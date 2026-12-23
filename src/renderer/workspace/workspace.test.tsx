// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

import { Workspace, agentCockpitDockviewTheme } from './Workspace';

// dockview-core observes element sizing via ResizeObserver, which jsdom does
// not implement. Provide a no-op stub so the host can mount in the test env.
beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;
  }
});

afterEach(() => {
  cleanup();
});

describe('Workspace', () => {
  it('mounts a themed Dockview container without throwing', () => {
    const onReady = vi.fn();

    const { container } = render(<Workspace components={{}} onReady={onReady} />);

    const themed = container.querySelector(`.${agentCockpitDockviewTheme.className}`);
    expect(themed).not.toBeNull();
    expect(themed).toHaveClass('agent-cockpit-workspace');
  });

  it('forwards an extra className onto the host root', () => {
    render(<Workspace components={{}} onReady={vi.fn()} className="extra-host" />);

    const themed = document.querySelector(`.${agentCockpitDockviewTheme.className}`);
    expect(themed).toHaveClass('extra-host');
  });
});

// ---- the Agents panel is gone from the presets ----

import { mountDockview } from '../testing/dockviewHarness';
import { applyPreset } from './presets';
import { PANEL_TITLES, PanelIds } from './panelIds';

describe('the retired Agents panel', () => {
  it.each(['edit', 'review'] as const)('the %s preset does not contain it', async (preset) => {
    const api = await mountDockview((a) => {
      a.layout(1500, 900);
      applyPreset(a, preset);
    });
    expect(api.getPanel('agents')).toBeUndefined();
    expect(api.getPanel(PanelIds.terminal)).toBeDefined();
  });

  it('is not a panel id, so the Panels menu (built from the ids) has no Agents entry', () => {
    expect(Object.values(PanelIds)).not.toContain('agents');
    expect(Object.values(PANEL_TITLES)).not.toContain('Agents');
  });
});
