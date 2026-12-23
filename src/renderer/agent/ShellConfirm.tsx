/**
 * The confirm a typed `!command` needs before it runs (docs/design/agent-pane-controls.md "Shell escape"): once per
 * command. It shows exactly what runs and where, and says the harness runs it without a sandbox, with full access.
 * Cancel is the default (focused, and Escape); Run is the one way to run it. Main refuses a command that does not
 * carry this confirm.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '../ui';
import { AlertIcon } from '../ui/icons';

/** A run the command box draws: its marker and what a screen reader says for one or several. */
const RUNS: Array<{ re: RegExp; mark: string; one: string; many: string }> = [
  { re: / {2,}/y, mark: '·', one: 'space', many: 'spaces' },
  { re: /\t+/y, mark: '→', one: 'tab', many: 'tabs' },
  // Never let through by `checkShellCommand`; drawn all the same should one ever reach the confirm.
  { re: /(?:(?! )\p{Zs})+/uy, mark: '⍽', one: 'unusual space', many: 'unusual spaces' },
];

/**
 * The command as it will run, with nothing hidden: a run of two or more spaces is drawn as one dot per space, a tab
 * as an arrow and any other space character as an open box (dimmed). The marks are hidden from a screen reader, which
 * reads "N spaces" instead (visually hidden text, as a label on a plain span is not read). A command taller than its
 * box scrolls, and the confirm then says there is more below.
 */
function shownCommand(command: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let plain = '';
  for (let at = 0; at < command.length; ) {
    let run: { text: string; mark: string; one: string; many: string } | null = null;
    for (const r of RUNS) {
      r.re.lastIndex = at;
      const m = r.re.exec(command);
      if (m) {
        run = { text: m[0], mark: r.mark, one: r.one, many: r.many };
        break;
      }
    }
    if (!run) {
      plain += command[at];
      at += 1;
      continue;
    }
    if (plain) parts.push(plain);
    plain = '';
    const n = [...run.text].length;
    parts.push(
      <span key={at} data-agent-shell-whitespace>
        <span aria-hidden="true" className="text-dim">
          {run.mark.repeat(n)}
        </span>
        <span className="sr-only">{` ${n} ${n === 1 ? run.one : run.many} `}</span>
      </span>,
    );
    at += run.text.length;
  }
  if (plain) parts.push(plain);
  return parts;
}

export function ShellConfirm({
  command,
  excludeFromContext,
  name,
  host,
  dir,
  busy,
  onRun,
  onCancel,
}: {
  command: string;
  excludeFromContext: boolean;
  /** The harness's name. */
  name: string;
  /** The remote host the session runs on; null for this computer. */
  host: string | null;
  dir: string | null;
  /** A turn started meanwhile: Run waits until it ended. */
  busy: boolean;
  onRun: () => void;
  onCancel: () => void;
}): JSX.Element {
  const titleId = useId();
  const textId = useId();
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    cancelRef.current?.focus();
  }, []);
  // Whether the command box hides part of the command (it scrolls): said under it, so the end is not missed.
  const preRef = useRef<HTMLPreElement | null>(null);
  const [more, setMore] = useState(false);
  useLayoutEffect(() => {
    const pre = preRef.current;
    if (!pre) return;
    const measure = (): void => setMore(pre.scrollHeight > pre.clientHeight + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(pre);
    return () => ro.disconnect();
  }, [command]);
  const where = host ? `on ${host}` : 'on this computer';
  return (
    <div
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={textId}
      className="mb-1.5 flex flex-col gap-2 rounded-lg border border-removed/40 bg-removed/10 px-3 py-2.5 text-[length:calc(var(--mono-size)*0.92)]"
      data-agent-shell-confirm
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }}
    >
      <div id={titleId} className="flex items-center gap-1.5 font-medium text-removed">
        <AlertIcon />
        Run this command {where}?
      </div>
      <pre
        ref={preRef}
        className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-sm border border-edge bg-panel px-2 py-1 font-mono text-fg"
        data-agent-shell-command
      >
        {shownCommand(command)}
      </pre>
      <div className="text-dim" data-agent-shell-length>
        {command.length} {command.length === 1 ? 'character' : 'characters'}, one line; runs of spaces are shown as dots
        {more ? <span data-agent-shell-more>. More of the command is below: scroll it to read it all.</span> : null}
      </div>
      <div id={textId} className="text-dim">
        {name} runs it in <span className="break-all font-mono text-fg">{dir ?? 'the session directory'}</span> without a sandbox,
        with full access to everything your account can reach. No approval or tool level applies to it.{' '}
        {excludeFromContext ? 'Its output is kept out of the conversation.' : 'The model reads the command and its output with your next message.'}
      </div>
      <span className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="danger" disabled={busy} onClick={onRun} data-agent-shell-run>
          Run command
        </Button>
        <Button ref={cancelRef} size="sm" onClick={onCancel}>
          Cancel
        </Button>
        {busy ? <span className="text-dim">{name} is working: run it when the turn has ended.</span> : null}
      </span>
    </div>
  );
}
