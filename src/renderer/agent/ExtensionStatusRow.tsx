/**
 * What the harness's extensions report about themselves (Pi's `setTitle`, `setStatus`, `setWidget`), at the top of the
 * composer card under the goal: one line with the title and the status entries, then each widget's lines. Plain text
 * only: the adapter removed escapes and control characters and bounded every string, and nothing here is rendered as
 * markup. The full text is the tooltip. Nothing renders when no extension reported anything (or an older host).
 */
import { useId } from 'react';
import type { AgentExtensionStatus } from '@shared/agent/types';

export function ExtensionStatusRow({ status }: { status: AgentExtensionStatus | null | undefined }): JSX.Element | null {
  const headingId = useId();
  if (!status || (!status.title && status.statuses.length === 0 && status.widgets.length === 0)) return null;
  const line = status.statuses.map((s) => s.text).join(' · ');
  const full = [status.title, ...status.statuses.map((s) => `${s.key}: ${s.text}`), ...status.widgets.flatMap((w) => w.lines)]
    .filter(Boolean)
    .join('\n');
  return (
    <section
      aria-labelledby={headingId}
      className="min-w-0 border-b border-edge px-3 py-1.5 text-[length:calc(var(--mono-size)*0.92)]"
      title={full}
      data-agent-extensions
    >
      <div className="flex min-w-0 items-center gap-2">
        <h3 id={headingId} className="shrink-0 text-[length:calc(var(--mono-size)*0.85)] font-medium text-dim">
          Extensions
        </h3>
        {status.title ? (
          <span className="min-w-0 shrink truncate text-fg" data-agent-extensions-title>
            {status.title}
          </span>
        ) : null}
        {line ? (
          <span className="min-w-0 flex-1 truncate text-dim" data-agent-extensions-status>
            {line}
          </span>
        ) : null}
      </div>
      {status.widgets.length > 0 ? (
        <ul className="mt-1 max-h-[6lh] min-w-0 overflow-y-auto text-dim" aria-label="Extension widgets">
          {status.widgets.flatMap((w) =>
            w.lines.map((l, i) => (
              <li key={`${w.key}:${i}`} className="truncate" data-agent-extensions-widget={w.key}>
                {l}
              </li>
            )),
          )}
        </ul>
      ) : null}
    </section>
  );
}
