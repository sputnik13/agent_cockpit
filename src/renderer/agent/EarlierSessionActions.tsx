import type { AgentSessionInfo } from '@shared/agent/types';
import type { AgentSessionAction } from '@shared/agent/sessionActions';
import { Button } from '../ui';

/**
 * The archive/unarchive and delete buttons of one row of the launcher's resume list
 * (docs/design/agent-pane-controls.md "Earlier sessions: archive, delete and Pi's list"). Only the actions main
 * listed for the session are drawn (an older helper lists none, so nothing is drawn), and none for a session the
 * project's strip shows. Delete asks nothing here: main asks in its own dialog that names the session.
 */
export function EarlierSessionActions({
  session,
  held,
  busy,
  onAct,
}: {
  session: AgentSessionInfo;
  /** The project's strip shows this session (main refuses too, for any holder it knows). */
  held: boolean;
  busy: boolean;
  onAct: (session: AgentSessionInfo, action: AgentSessionAction) => void;
}): JSX.Element | null {
  const actions = session.actions ?? [];
  if (held || actions.length === 0) return null;
  const button = (action: AgentSessionAction, label: string, title: string): JSX.Element => (
    <Button
      size="sm"
      variant="ghost"
      disabled={busy}
      title={title}
      onClick={(e) => {
        // The row is a label: a click on a button must not also choose the session to resume.
        e.preventDefault();
        e.stopPropagation();
        onAct(session, action);
      }}
    >
      {label}
    </Button>
  );
  return (
    <>
      {actions.includes('archive')
        ? button('archive', 'Archive', 'Hide this session from the list; it can be unarchived from Show archived')
        : null}
      {actions.includes('unarchive') ? button('unarchive', 'Unarchive', 'Put this session back in the list') : null}
      {actions.includes('delete') ? button('delete', 'Delete…', 'Delete this session permanently (asks first)') : null}
    </>
  );
}
