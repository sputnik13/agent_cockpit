/**
 * The two hand-off choosers, bound to the project's registered {@link HandoffHost}
 * (docs/design/unified-tabs.md "Hand-offs"):
 *
 * - {@link TypeInTerminalChooser}: opened from an agent's command approval; lists the live terminal tabs
 *   and "New terminal";
 * - {@link AskAgentChooser}: opened from a terminal selection; lists the agent tabs and the new-session choices.
 */
import { useEffect, useMemo, useState } from 'react';
import { HARNESS_LABELS, type HarnessId } from '@shared/agent/types';
import { FOCUS_TERMINAL_EVENT } from '../terminal/terminalRegistry';
import { HandoffChooser, type ChooserOption } from './HandoffChooser';
import {
  NO_HOST_MESSAGE,
  checkCommandForTyping,
  formatQuotedSelection,
  handoffHost,
  type AskAgentRequest,
  type HandoffAgentTab,
  type HandoffHost,
  type HandoffResult,
  type HandoffTerminalTab,
} from './handoff';

const NEW_TERMINAL = '__new-terminal__';
const NEW_PREFIX = '__new:';

const unavailable: HandoffResult = { ok: false, reason: 'unavailable', message: NO_HOST_MESSAGE };

/**
 * A snapshot of the host's lists that re-reads whenever the host says they may have changed. `agentId` is the agent
 * a command comes from: the terminal tabs listed are the ones on that agent's host.
 */
function useHostLists(
  projectId: string,
  agentId?: string,
): {
  host: HandoffHost | null;
  terminals: HandoffTerminalTab[];
  /** Why some terminal tabs are not listed (they run on another of the project's hosts); null when all are. */
  terminalNote: string | null;
  agents: HandoffAgentTab[];
  canStartAgent: boolean;
} {
  const host = handoffHost(projectId);
  const [version, setVersion] = useState(0);
  useEffect(() => host?.subscribe(() => setVersion((n) => n + 1)), [host]);
  return useMemo(
    () => {
      const source = agentId ? { agentId } : undefined;
      return {
        host,
        terminals: host?.terminalTabs(source) ?? [],
        terminalNote: host?.terminalHostNote(source) ?? null,
        agents: host?.agentTabs() ?? [],
        canStartAgent: host?.canStartAgent() ?? false,
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `version` is the host's change counter
    [host, version, agentId],
  );
}

export function TypeInTerminalChooser({
  projectId,
  agentId,
  command,
  open,
  onOpenChange,
}: {
  projectId: string;
  /** The agent whose request this is: its working directory is shown and is where "New terminal" opens. */
  agentId?: string;
  command: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): JSX.Element {
  const { host, terminals, terminalNote } = useHostLists(projectId, agentId);
  const agentDir = (agentId ? host?.agentDirectory(agentId) : null) ?? null;
  const options: ChooserOption[] = [
    ...terminals.map((t) => ({ id: t.id, label: t.label, ...(t.active ? { hint: 'showing now' } : {}) })),
    {
      id: NEW_TERMINAL,
      label: 'New terminal',
      hint: agentDir
        ? `Opens a terminal tab in ${agentDir}`
        : "Opens a terminal tab in the directory of the tab you are on (the agent's directory is not known)",
    },
  ];
  const shown = command.length > 300 ? `${command.slice(0, 299)}…` : command;
  return (
    <HandoffChooser
      open={open}
      onOpenChange={onOpenChange}
      title="Type in terminal tab"
      description="The command is typed at the prompt of the tab you choose. It is not run: press Enter there yourself."
      listLabel="Terminal tabs"
      finishedFocus
      intro={
        <>
          <div className="break-all rounded border border-edge bg-bg px-2 py-1 font-mono text-fg" data-handoff-command>
            {shown}
          </div>
          {agentId ? (
            <div data-handoff-directory>
              {agentDir
                ? `The agent runs commands in ${agentDir}. A terminal that is already open may be somewhere else.`
                : "The agent's working directory is not known, so check where the tab you choose is before running this."}
            </div>
          ) : null}
          {terminalNote ? <div data-handoff-host-note>{terminalNote}</div> : null}
          <div>
            If that tab is running a program (an editor, a REPL, another agent), the text arrives as keystrokes
            typed into it, not at a shell prompt. The agent&apos;s request stays waiting for your answer.
          </div>
        </>
      }
      options={options}
      onChoose={async (id) => {
        if (!host) return unavailable;
        // Checked again at the moment of sending, whatever the card checked when it opened.
        const checked = checkCommandForTyping(command);
        if (!checked.ok) return { ok: false, reason: 'refused', message: checked.message };
        return host.typeInTerminal(id === NEW_TERMINAL ? 'new' : { tabId: id }, checked.text, agentId ? { agentId } : undefined);
      }}
    />
  );
}

export function AskAgentChooser({
  request,
  onClose,
}: {
  request: AskAgentRequest;
  onClose: () => void;
}): JSX.Element {
  const { host, agents, canStartAgent } = useHostLists(request.projectId);
  const quote = useMemo(() => formatQuotedSelection(request.text, request.sourceLabel), [request]);
  const options: ChooserOption[] = quote.ok
    ? [
        ...agents.map((a) => ({
          id: a.agentId,
          label: a.label,
          ...(a.harness ? { hint: HARNESS_LABELS[a.harness] } : {}),
        })),
        ...(canStartAgent
          ? (['claude', 'codex'] as const).map((h) => ({
              id: `${NEW_PREFIX}${h}`,
              label: `New ${HARNESS_LABELS[h]} session`,
              hint: 'Opens a tab in this directory; asks first if the directory is new to it',
            }))
          : []),
      ]
    : [];
  return (
    <HandoffChooser
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="Ask an agent"
      description="The selected text is added to the message box of the tab you choose, as a quote. Nothing is sent: you write the question and send it."
      listLabel="Agent tabs"
      finishedFocus
      fallbackFocus={() => window.dispatchEvent(new Event(FOCUS_TERMINAL_EVENT))}
      intro={
        quote.ok ? (
          <div data-handoff-size>
            {quote.truncated
              ? `The selection is ${quote.total.toLocaleString('en-US')} characters; only the first ${quote.kept.toLocaleString('en-US')} are attached, and the quote says so.`
              : `${quote.total.toLocaleString('en-US')} characters from "${request.sourceLabel}".`}
          </div>
        ) : (
          <div role="alert" className="text-removed">
            {quote.message}
          </div>
        )
      }
      options={options}
      emptyText={quote.ok ? 'There is no agent tab in this project yet, and none can be started here.' : ''}
      onChoose={async (id) => {
        if (!host) return unavailable;
        // Built again from the request at the moment of choosing.
        const q = formatQuotedSelection(request.text, request.sourceLabel);
        if (!q.ok) return { ok: false, reason: 'refused', message: q.message };
        return host.attachToAgent(
          id.startsWith(NEW_PREFIX) ? { newHarness: id.slice(NEW_PREFIX.length) as HarnessId } : { agentId: id },
          q.block,
        );
      }}
    />
  );
}
