/**
 * The session's background work, at the top of the composer card, where the session can stop it
 * (`capabilities.stopBackground`): one line per background command with its Stop, the count of
 * background subagents (each has its own Stop in the Subagents area), and Stop all. Nothing renders
 * when nothing runs in the background. A row leaves only when the harness reports its end; a stop
 * asked for changes nothing here. Titles are the harness's text, shown as plain text.
 */
import { useId, useState } from 'react';
import { Button } from '../ui';
import { ipcErrorText } from '../providerClient/ipcError';

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
const STOP_ALL = 'stop-all';

export function BackgroundRow({
  commands,
  subagents,
  onStop,
  onStopAll,
}: {
  /** The running background commands (their transcript row's item id and title). */
  commands: ReadonlyArray<{ id: string; title: string }>;
  /** How many background subagents run. */
  subagents: number;
  /** Rejects with why it was refused. */
  onStop: (itemId: string) => Promise<void>;
  onStopAll: () => Promise<void>;
}): JSX.Element | null {
  const headingId = useId();
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set());
  const [refusal, setRefusal] = useState<string | null>(null);
  if (commands.length === 0 && subagents === 0) return null;
  const ask = (key: string, run: () => Promise<void>): void => {
    setRefusal(null);
    setAsked((have) => new Set(have).add(key));
    void run()
      .catch((err: unknown) => setRefusal(ipcErrorText(err)))
      .finally(() =>
        setAsked((have) => {
          const next = new Set(have);
          next.delete(key);
          return next;
        }),
      );
  };
  const counts = [
    commands.length > 0 ? `${commands.length} command${commands.length === 1 ? '' : 's'}` : null,
    subagents > 0 ? `${subagents} subagent${subagents === 1 ? '' : 's'}` : null,
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <section aria-labelledby={headingId} className="border-b border-edge px-2 py-1.5 text-[length:calc(var(--mono-size)*0.92)]" data-agent-background>
      <div className="flex min-w-0 items-center gap-2 px-1">
        <h3 id={headingId} className="min-w-0 flex-1 truncate text-[length:calc(var(--mono-size)*0.85)] font-medium text-dim">
          In the background: {counts}
        </h3>
        <Button
          size="sm"
          variant="ghost"
          title="Stops the running turn, every subagent and every background command"
          disabled={asked.has(STOP_ALL)}
          onClick={() => ask(STOP_ALL, onStopAll)}
        >
          Stop all
        </Button>
      </div>
      {commands.length > 0 ? (
        <ul className="mt-0.5 flex max-h-24 flex-col overflow-y-auto">
          {commands.map((c) => (
            <li key={c.id} className="flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 hover:bg-elev" data-agent-background-command={c.id}>
              <span className="min-w-0 flex-1 truncate text-fg" title={c.title}>
                {oneLine(c.title)}
              </span>
              <Button size="sm" variant="ghost" aria-label={`Stop background command ${oneLine(c.title)}`} disabled={asked.has(c.id)} onClick={() => ask(c.id, () => onStop(c.id))}>
                Stop
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {refusal ? (
        <div role="alert" className="break-words px-1 text-removed">
          {refusal}
        </div>
      ) : null}
    </section>
  );
}
