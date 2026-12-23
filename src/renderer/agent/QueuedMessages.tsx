/**
 * The messages waiting for the current turn to end, at the top of the composer card: one
 * clipped line each, in the order they will be sent, with Edit (take it back into the message
 * box) and Cancel. The list is the session's own (`AgentView.queue`); nothing renders when it is
 * empty, or when the session does not report one. Queued text is the user's, shown as plain text.
 */
import { useId } from 'react';
import type { AgentQueuedMessage } from '@shared/agent/types';
import { imagesPhrase } from '@shared/agent/images';
import { Button } from '../ui';
import { ImageIcon } from '../ui/icons';

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

export function QueuedMessages({
  items,
  busy,
  disabled = false,
  onEdit,
  onCancel,
  onSendNow,
  keys,
}: {
  items: AgentQueuedMessage[];
  /** Ids whose Edit or Cancel is in flight. */
  busy: ReadonlySet<string>;
  /** Shown but not actionable (the session is not attached). */
  disabled?: boolean;
  onEdit: (item: AgentQueuedMessage) => void;
  onCancel: (item: AgentQueuedMessage) => void;
  /** Interrupt the running turn and send this message next. */
  onSendNow?: (item: AgentQueuedMessage) => void;
  /**
   * The message box's keys for the queue, named in the line under the heading: `sendAll` (Enter in an empty box, or
   * this key with text: every queued message into the running turn; named only with `onSendNow`, and null while no
   * turn runs, when Enter would not act) and `edit` (in an empty box: the newest comes back).
   */
  keys?: { sendAll: string | null; edit: string };
}): JSX.Element | null {
  const headingId = useId();
  if (items.length === 0) return null;
  const all = items.length === 1 ? 'it' : `all ${items.length}`;
  const explain = [
    'Sent together as one message when the current turn ends (a / or ! command goes on its own).',
    onSendNow ? 'Send now adds one to the running turn without interrupting it.' : null,
    onSendNow && keys?.sendAll ? `Enter in an empty message box sends ${all} now, up to a command (${keys.sendAll} with text: after it).` : null,
    'Edit takes a message back; sending it again puts it last.',
    keys ? `${keys.edit} in an empty message box edits the newest.` : null,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <section aria-labelledby={headingId} className="border-b border-edge px-2 pb-1.5 pt-2 text-[length:calc(var(--mono-size)*0.92)]" data-agent-queue>
      <div className="flex min-w-0 items-baseline gap-2 px-1">
        <h3 id={headingId} className="shrink-0 text-[length:calc(var(--mono-size)*0.85)] font-medium text-dim">
          Queued ({items.length})
        </h3>
        <span className="min-w-0 truncate text-[length:calc(var(--mono-size)*0.85)] text-dim" title={explain} data-agent-queue-keys>
          {explain}
        </span>
      </div>
      <ol className="mt-1 flex max-h-32 flex-col overflow-y-auto">
        {items.map((item, i) => {
          const off = disabled || busy.has(item.id);
          const newest = i === items.length - 1;
          return (
            <li key={item.id} className="flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 hover:bg-elev" data-agent-queued={item.id}>
              <span className="w-4 shrink-0 text-right tabular-nums text-muted" aria-hidden>
                {i + 1}
              </span>
              <span className="min-w-0 flex-1 truncate text-fg" title={item.text}>
                {oneLine(item.text)}
              </span>
              {item.images ? (
                <span className="inline-flex shrink-0 items-center gap-0.5 text-dim" title={`With ${imagesPhrase(item.images)}`} data-agent-queued-images>
                  <ImageIcon size={12} />
                  <span className="tabular-nums">{item.images}</span>
                  <span className="sr-only">{item.images === 1 ? 'image' : 'images'}</span>
                </span>
              ) : null}
              {onSendNow ? (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Send queued message ${i + 1} now`}
                  title="Add it to the running turn without interrupting it"
                  disabled={off}
                  onClick={() => onSendNow(item)}
                >
                  Send now
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Edit queued message ${i + 1}`}
                title={`Take it back into the message box; sending it again puts it at the end of the queue${
                  newest && keys ? ` (${keys.edit} in an empty message box)` : ''
                }`}
                {...(newest && keys ? { 'aria-keyshortcuts': 'ArrowUp' } : {})}
                disabled={off}
                onClick={() => onEdit(item)}
              >
                Edit
              </Button>
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Cancel queued message ${i + 1}`}
                title="Remove it from the queue without sending it"
                disabled={off}
                onClick={() => onCancel(item)}
              >
                Cancel
              </Button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
