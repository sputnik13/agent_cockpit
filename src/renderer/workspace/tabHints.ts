/**
 * The folder hint of a strip tab (docs/design/unified-tabs.md "Tab names and the folder hint"): shown only where
 * it tells two tabs apart. Tabs "read alike" when they are of the same kind, carry the same name and run on the
 * same host; among such tabs the hint is shown when they are in two or more folders, and it is the shortest tail of
 * each folder that no other folder of the group shares. A tab alone under its name, tabs that all run in one folder,
 * and a tab whose folder is not known get no hint, so the hint goes when the tab it told apart closes.
 */

export interface HintedTab {
  id: string;
  type: 'terminal' | 'agent';
  label: string;
  /** The host the tab runs on; tabs on different hosts are told apart by their host chips. */
  hostId: string;
  /** The folder it runs in; null when unknown. */
  directory: string | null;
}

const segments = (directory: string): string[] => directory.split('/').filter(Boolean);

/** The last `depth` names of a folder (`/` for the root). */
function tail(directory: string, depth: number): string {
  const parts = segments(directory);
  return parts.length === 0 ? '/' : parts.slice(-depth).join('/');
}

export function tabHints(tabs: readonly HintedTab[]): Map<string, string> {
  const groups = new Map<string, HintedTab[]>();
  for (const tab of tabs) {
    const key = `${tab.type}\n${tab.hostId}\n${tab.label}`;
    groups.set(key, [...(groups.get(key) ?? []), tab]);
  }
  const hints = new Map<string, string>();
  for (const group of groups.values()) {
    const folders = [...new Set(group.flatMap((t) => (t.directory ? [t.directory.replace(/\/+$/, '') || '/'] : [])))];
    if (group.length < 2 || folders.length < 2) continue;
    const deepest = Math.max(...folders.map((f) => segments(f).length), 1);
    const short = new Map<string, string>();
    for (const folder of folders) {
      // The shortest tail no other folder of the group has; the whole path when even that is shared.
      let hint = folder;
      for (let depth = 1; depth <= deepest; depth += 1) {
        const mine = tail(folder, depth);
        if (!folders.some((other) => other !== folder && tail(other, depth) === mine)) {
          hint = mine;
          break;
        }
      }
      short.set(folder, hint);
    }
    for (const tab of group) {
      const hint = tab.directory ? short.get(tab.directory.replace(/\/+$/, '') || '/') : undefined;
      if (hint) hints.set(tab.id, hint);
    }
  }
  return hints;
}
