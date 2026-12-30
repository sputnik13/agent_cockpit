/**
 * The body of a terminal tab on another host whose window its host no longer lists (`endedWindow.ts`): while that is
 * being checked, and once it is known. It stands in for the attachment's body, which would show another window.
 */
import { StateBlock } from '../ui';

export function EndedWindowBody({
  phase,
  hostName,
  onClose,
}: {
  phase: 'checking' | 'ended';
  hostName: string;
  onClose: () => void;
}): JSX.Element {
  return (
    <div className="h-full w-full bg-bg" data-ended-window={phase}>
      {phase === 'checking' ? (
        <StateBlock kind="loading" title={`Checking this terminal on ${hostName}…`} />
      ) : (
        <StateBlock
          kind="empty"
          title="This terminal has ended"
          detail={`Its window is no longer on ${hostName}.`}
          actions={[{ label: 'Close tab', primary: true, onAction: onClose }]}
        />
      )}
    </div>
  );
}
