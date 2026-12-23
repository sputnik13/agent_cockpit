export const PanelIds = {
  terminal: 'terminal',
  content: 'content',
  changes: 'changes',
  beads: 'beads',
  taskDetail: 'taskDetail',
  run: 'run',
  notes: 'notes',
  explorer: 'explorer',
  attention: 'attention',
} as const;

export type PanelId = (typeof PanelIds)[keyof typeof PanelIds];

export const PANEL_TITLES: Record<PanelId, string> = {
  terminal: 'Terminal',
  content: 'Content',
  changes: 'Changes',
  beads: 'Workgraph',
  taskDetail: 'Task',
  run: 'Run',
  notes: 'Notes',
  explorer: 'Explorer',
  attention: 'Attention',
};

/**
 * The panels of the All projects area (docs/design/ui-global-area.md, "How a panel gets its area"). A panel is in
 * exactly one of the two registries and its id is distinct from every project panel id: the keyboard-focus seam
 * (`panelFocus.ts`) and the header-slot registry are keyed by panel id across the whole window, so the area's
 * Attention panel must not share the id of the project panel of the same name.
 */
export const GlobalPanelIds = {
  attention: 'all-attention',
  hosts: 'all-hosts',
} as const;

export type GlobalPanelId = (typeof GlobalPanelIds)[keyof typeof GlobalPanelIds];

export const GLOBAL_PANEL_TITLES: Record<GlobalPanelId, string> = {
  'all-attention': 'Attention',
  'all-hosts': 'Hosts',
};

/** Any panel the keyboard-focus seam can route to: a project panel or an All projects panel. */
export type AnyPanelId = PanelId | GlobalPanelId;

export const isGlobalPanelId = (id: string): id is GlobalPanelId =>
  (Object.values(GlobalPanelIds) as string[]).includes(id);
