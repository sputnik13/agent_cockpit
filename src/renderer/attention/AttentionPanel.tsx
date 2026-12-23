/**
 * The attention inbox as a dock panel (Panels ▾ › Attention, or the popover's "Dock"; mockup
 * design/mockups/host-project-model/02b-inbox-docked.html). The same list as the popover; a jump keeps the panel
 * open. A Dockview tab that is not shown stays mounted, so being mounted is not being looked at: the panel marks
 * problems and finished items seen when focus enters it, not when it mounts.
 */
import { InboxList } from './InboxList';
import { Panel } from '../ui';
import { markInboxSeen } from '../agent/inboxStore';

export function AttentionPanel(): JSX.Element {
  return (
    <Panel data-attention-panel onFocusCapture={() => markInboxSeen()}>
      <InboxList surface="panel" />
    </Panel>
  );
}
