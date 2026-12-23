import { useProjectsStore } from '../providerClient';
import { Button, DropdownMenu, type MenuEntry } from '../ui';
import { ChevronDownIcon, PanelsIcon } from '../ui/icons';
import { useWorkspaceControlsStore } from '../workspace/workspaceControlsStore';
import { GLOBAL_PANEL_TITLES, GlobalPanelIds, PANEL_TITLES, PanelIds, type GlobalPanelId, type PanelId } from '../workspace/panelIds';
import { COLUMN_RATIOS, DEFAULT_COLUMN_RATIO, PRESET_LABELS, ratioLabel, type PresetName } from '../workspace/presets';
import { globalAreaAriaShortcut, globalAreaShortcutLabel, isMacPlatform } from '../workspace/tabShortcuts';
import { resetGlobalArea, toggleGlobalArea, toggleGlobalPanel, useGlobalAreaStore } from '../globalArea/globalAreaStore';

const PRESET_KEY: Record<PresetName, string> = { edit: 'E', review: 'R' };

/** The All projects area's part of the Layout menu (docs/design/ui-global-area.md). */
export interface AreaMenuState {
  shown: boolean;
  /** The panels the area's arrangement holds. */
  openPanels: readonly GlobalPanelId[];
  toggleArea: () => void;
  togglePanel: (id: GlobalPanelId) => void;
  resetArea: () => void;
}

/**
 * The Layout menu's entries (docs/design/ui-ux-revamp.md, "Top bar"): the view presets as a checked group with
 * their existing shortcuts (⌘E / ⌘R, Ctrl elsewhere), the panels of this project as check items (checked = in this
 * view's layout; choosing a checked one closes it, an unchecked one opens it), resetting this view's layout to a
 * column ratio, and the All projects area's section (docs/design/ui-global-area.md "Top bar, toggle and Layout
 * menu"): show the area, its panels, reset it.
 *
 * The project Attention panel is no longer offered as a project panel: it is listed only while the loaded layout
 * holds it, so it can still be closed (the All projects area is its home now). With no project open the project
 * entries are disabled and the area's section stays enabled.
 */
export function layoutMenuEntries(opts: {
  view: PresetName;
  openPanels: readonly PanelId[];
  mac: boolean;
  /** False while no project layout is loaded (no project open): its entries are disabled. */
  projectAvailable?: boolean;
  choosePreset: (name: PresetName) => void;
  openPanel: (id: PanelId) => void;
  closePanel: (id: PanelId) => void;
  resetTo: (ratio: (typeof COLUMN_RATIOS)[number]) => void;
  area?: AreaMenuState;
}): MenuEntry[] {
  const { view, openPanels, mac, area } = opts;
  const projectAvailable = opts.projectAvailable ?? true;
  const why = projectAvailable ? {} : { disabled: true, title: 'Open a project to change its layout' };
  const presets: MenuEntry[] = (Object.keys(PRESET_LABELS) as PresetName[]).map((name) => ({
    label: PRESET_LABELS[name],
    checked: view === name,
    shortcut: mac ? `⌘${PRESET_KEY[name]}` : `Ctrl+${PRESET_KEY[name]}`,
    ariaShortcut: `${mac ? 'Meta' : 'Control'}+${PRESET_KEY[name]}`,
    onSelect: () => opts.choosePreset(name),
    ...why,
  }));
  const panels: MenuEntry[] = (Object.values(PanelIds) as PanelId[])
    .filter((id) => id !== PanelIds.attention || openPanels.includes(id))
    .map((id) => {
      const open = openPanels.includes(id);
      return {
        label: PANEL_TITLES[id],
        checked: open,
        onSelect: () => (open ? opts.closePanel(id) : opts.openPanel(id)),
        ...why,
      };
    });
  const resets: MenuEntry[] = COLUMN_RATIOS.map((ratio) => ({
    label: `Columns ${ratioLabel(ratio)}${ratio === DEFAULT_COLUMN_RATIO ? ' (default)' : ''}`,
    onSelect: () => opts.resetTo(ratio),
    ...why,
  }));
  const areaEntries: MenuEntry[] = area
    ? [
        { type: 'separator' },
        { type: 'label', label: 'All projects area' },
        {
          label: 'Show the area',
          checked: area.shown,
          shortcut: globalAreaShortcutLabel(mac),
          ariaShortcut: globalAreaAriaShortcut(mac),
          onSelect: area.toggleArea,
        },
        ...(Object.values(GlobalPanelIds) as GlobalPanelId[]).map((id) => ({
          label: GLOBAL_PANEL_TITLES[id],
          checked: area.openPanels.includes(id),
          onSelect: () => area.togglePanel(id),
        })),
        { label: 'Reset the area', onSelect: area.resetArea },
      ]
    : [];
  return [
    { type: 'label', label: 'View' },
    ...presets,
    { type: 'separator' },
    { type: 'label', label: 'Panels of this project' },
    ...panels,
    { type: 'separator' },
    { type: 'label', label: "Reset this view's layout" },
    ...resets,
    ...areaEntries,
  ];
}

/**
 * The top bar's Layout menu button: "Layout: <view>". It stays enabled with no project open, for the All projects
 * area's section; the project entries are disabled then (a workbench stays mounted with no project open, but the
 * layout is per project). Under about 1200px the words are kept for screen readers only and the icon stays.
 */
export function LayoutMenu(): JSX.Element {
  const hasProject = useProjectsStore((s) => s.activeId != null);
  const view = useWorkspaceControlsStore((s) => s.view);
  const available = useWorkspaceControlsStore((s) => s.available) && hasProject;
  const openPanels = useWorkspaceControlsStore((s) => s.openPanels);
  const areaShown = useGlobalAreaStore((s) => s.shown);
  const areaPanels = useGlobalAreaStore((s) => s.openPanels);
  const mac = isMacPlatform();
  const items = layoutMenuEntries({
    view,
    openPanels,
    mac,
    projectAvailable: available,
    // Read at selection time: the workbench republishes its handlers on mount.
    choosePreset: (name) => useWorkspaceControlsStore.getState().choosePreset(name),
    openPanel: (id) => useWorkspaceControlsStore.getState().openPanel(id),
    closePanel: (id) => useWorkspaceControlsStore.getState().closePanel(id),
    resetTo: (ratio) => useWorkspaceControlsStore.getState().resetTo(ratio),
    area: {
      shown: areaShown,
      openPanels: areaPanels,
      // From the menu (pointer or keyboard) the area shows without taking the keyboard.
      toggleArea: () => toggleGlobalArea(),
      togglePanel: (id) => toggleGlobalPanel(id),
      resetArea: () => resetGlobalArea(),
    },
  });
  return (
    <DropdownMenu
      label="Layout"
      trigger={
        <Button
          size="sm"
          className="app-no-drag"
          data-layout-menu
          title={`Views, panels and the All projects area (${mac ? '⌘E / ⌘R' : 'Ctrl+E / Ctrl+R'})`}
        >
          <PanelsIcon />
          <span className="max-[1199px]:sr-only">{`Layout: ${PRESET_LABELS[view]}`}</span>
          <ChevronDownIcon size={12} />
        </Button>
      }
      items={items}
    />
  );
}
