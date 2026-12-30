/**
 * The Send now messages the harness holds and has not read yet (`AgentView.sendNow`, where the session
 * reports `capabilities.withdrawSendNow`), each with Withdraw. Nothing renders when there are none. A
 * line leaves when the harness says it read or dropped the message. The text is the user's, shown as
 * plain text.
 */
import { useId, useState } from 'react';
import type { AgentQueuedMessage } from '@shared/agent/types';
import { Button } from '../ui';
import { ipcErrorText } from '../providerClient/ipcError';

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

export function SentNowMessages({
  items,
  onWithdraw,
}: {
  items: readonly AgentQueuedMessage[];
  /** Rejects with why it was refused (the harness read it already, say). */
  onWithdraw: (id: string) => Promise<void>;
}): JSX.Element | null {
  const headingId = useId();
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set());
  const [refusal, setRefusal] = useState<string | null>(null);
  if (items.length === 0 && !refusal) return null;
  const withdraw = (id: string): void => {
    setRefusal(null);
    setAsked((have) => new Set(have).add(id));
    void onWithdraw(id)
      .catch((err: unknown) => setRefusal(ipcErrorText(err)))
      .finally(() =>
        setAsked((have) => {
          const next = new Set(have);
          next.delete(id);
          return next;
        }),
      );
  };
  return (
    <section aria-labelledby={headingId} className="border-b border-edge px-2 py-1.5 text-[length:calc(var(--mono-size)*0.92)]" data-agent-sent-now>
      <h3 id={headingId} className="px-1 text-[length:calc(var(--mono-size)*0.85)] font-medium text-dim">
        Sent now, not read yet
      </h3>
      <ul className="flex max-h-24 flex-col overflow-y-auto">
        {items.map((item) => (
          <li key={item.id} className="flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 hover:bg-elev" data-agent-sent-now-item={item.id}>
            <span className="min-w-0 flex-1 truncate text-fg" title={item.text}>
              {oneLine(item.text)}
            </span>
            <Button size="sm" variant="ghost" aria-label={`Withdraw ${oneLine(item.text)}`} disabled={asked.has(item.id)} onClick={() => withdraw(item.id)}>
              Withdraw
            </Button>
          </li>
        ))}
      </ul>
      {refusal ? (
        <div role="alert" className="break-words px-1 text-removed">
          {refusal}
        </div>
      ) : null}
    </section>
  );
}
