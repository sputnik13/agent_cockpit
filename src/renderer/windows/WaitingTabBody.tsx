/**
 * The body of a terminal tab that waited for its host, once the host is connected
 * (docs/design/unified-tabs.md "A tab that waits for its host"). While the host is not connected the tab shows the
 * offline card like every other tab on that host; this is what follows:
 *
 * - `opening`: main was asked for the terminal ("Opening a terminal in <folder> on <host>…").
 * - `ended`: main refused it (the folder is missing or cannot be read on that host). The tab says the reason as
 *   text and stays until the user closes it; nothing was created on the host.
 */
import { StateBlock } from '../ui';

export function WaitingTabBody({
  phase,
  message,
  hostName,
  directory,
  onClose,
}: {
  phase: 'opening' | 'ended';
  message?: string;
  hostName: string;
  directory: string;
  onClose: () => void;
}): JSX.Element {
  if (phase === 'opening') {
    return (
      <div className="h-full w-full bg-bg" data-waiting-tab="opening">
        <StateBlock kind="loading" title={`Opening a terminal in ${directory} on ${hostName}…`} />
      </div>
    );
  }
  return (
    <div className="h-full w-full bg-bg" data-waiting-tab="ended">
      <StateBlock
        kind="error"
        title={`The terminal was not opened on ${hostName}`}
        detail={message ?? `${directory} could not be used on ${hostName}.`}
        actions={[{ label: 'Close tab', primary: true, onAction: onClose }]}
      />
    </div>
  );
}
