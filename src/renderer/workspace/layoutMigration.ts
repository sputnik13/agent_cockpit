import type { DockviewApi } from 'dockview-react';
import { panelOptions } from './presets';
import { PanelIds } from './panelIds';

/** The id of the retired Agents dock panel (docs/design/unified-tabs.md "Persistence and migration"). */
const RETIRED_AGENTS_PANEL = 'agents';

/**
 * A layout saved while the Agents panel existed restores an `agents` panel that no
 * longer has a component (it would render "Unknown panel"), and bumping
 * `LAYOUT_VERSION` would discard every saved layout. So after `fromJSON` the panel is
 * closed, and `terminal` takes its place in that group when the layout has none.
 * Returns true when the layout changed (the caller persists it).
 */
export function migrateRetiredPanels(api: DockviewApi): boolean {
  const agents = api.getPanel(RETIRED_AGENTS_PANEL);
  if (!agents) return false;
  if (!api.getPanel(PanelIds.terminal)) {
    api.addPanel({
      ...panelOptions(PanelIds.terminal),
      position: { referencePanel: agents.id, direction: 'within' },
      inactive: true,
    });
  }
  api.removePanel(agents);
  return true;
}
