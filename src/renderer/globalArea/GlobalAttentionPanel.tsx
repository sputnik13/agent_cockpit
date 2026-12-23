/**
 * The attention inbox as a panel of the All projects area (docs/design/ui-global-area.md, "Project-aware content").
 * The same list as the popover and the project panel; its rows of the project on screen are marked "here", and
 * nothing about the list changes on a project switch (no reorder, filter or scroll). Like the project panel it marks
 * problems and finished items seen when focus enters it, not when it mounts.
 *
 * Moving the keyboard into the panel (the chord, the Attention button while the list is docked, Dock) lands on the
 * first row, as opening the popover does.
 */
import { useRef } from 'react';
import { InboxList } from '../attention/InboxList';
import { Panel } from '../ui';
import { markInboxSeen } from '../agent/inboxStore';
import { usePanelFocusOverride } from '../workspace/panelFocusContext';

export function GlobalAttentionPanel(): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  usePanelFocusOverride(() => {
    const root = rootRef.current;
    if (!root || root.contains(document.activeElement)) return;
    (root.querySelector<HTMLElement>('[data-inbox-row]') ?? root).focus({ preventScroll: true });
  });
  return (
    <div ref={rootRef} tabIndex={-1} className="h-full min-h-0 outline-none">
      <Panel data-attention-panel="all-projects" onFocusCapture={() => markInboxSeen()}>
        <InboxList surface="panel" markHere />
      </Panel>
    </div>
  );
}
