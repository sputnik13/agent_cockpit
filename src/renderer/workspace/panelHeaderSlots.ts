/**
 * The header slot of every mounted Dockview panel, by panel id (docs/design/ui-ux-revamp.md, package 6).
 *
 * `PanelHost` creates one detached element per panel and registers it here; the group header
 * (`GroupHeaderActions`) shows the slot of its group's active panel. A slot can register after the
 * header first renders (Dockview creates the header before the panel's React content mounts), so
 * the header subscribes and re-reads.
 */

const slots = new Map<string, HTMLElement>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of [...listeners]) l();
}

/** Register a panel's header slot. Returns an unregister that only removes this exact slot. */
export function registerPanelHeaderSlot(panelId: string, slot: HTMLElement): () => void {
  slots.set(panelId, slot);
  emit();
  return () => {
    if (slots.get(panelId) !== slot) return;
    slots.delete(panelId);
    emit();
  };
}

export function panelHeaderSlot(panelId: string | undefined | null): HTMLElement | null {
  return panelId ? (slots.get(panelId) ?? null) : null;
}

export function subscribePanelHeaderSlots(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
