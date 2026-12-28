import { useEffect, useRef, useState } from 'react';
import { agentCockpit, selectActiveProject, useProjectsStore } from '../providerClient';
import { XtermView } from '../terminal/XtermView';
import * as registry from '../terminal/terminalRegistry';
import { usePanelFocusOverride } from '../workspace/panelFocusContext';
import { Button, DropdownMenu, IconButton, PanelHeaderActions, StateBlock, showToast, type MenuEntry } from '../ui';
import { ipcErrorText } from '../providerClient/ipcError';
import { NoProjectState } from '../workspace/panelStates';
import { ChevronDownIcon, RefreshIcon, StopIcon } from '../ui/icons';
import { selectRecent, useRunHistoryStore, type RunActivity } from './runHistoryStore';

/** `HH:MM:SS` in the user's locale. */
const clock = (ms: number): string =>
  new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/**
 * The state line: what Run and Stop last did and when. It never claims the command is running or finished: Run
 * types into a shell and no backend reports a command's end or exit code, so the terminal below is the record.
 */
function RunStateLine({ activity }: { activity: RunActivity }): JSX.Element {
  return (
    <div
      role="status"
      className="flex min-h-[24px] shrink-0 items-center gap-[6px] border-b border-edge bg-bg px-[8px] text-[11px] text-dim"
    >
      <span className="shrink-0">Ran</span>
      <code className="min-w-0 truncate font-mono text-fg" title={activity.command}>
        {activity.command}
      </code>
      <span className="shrink-0">at {clock(activity.ranAt)}</span>
      {activity.stoppedAt != null ? (
        <span className="shrink-0">· Stop (Ctrl-C) sent at {clock(activity.stoppedAt)}</span>
      ) : null}
    </div>
  );
}

/**
 * Per-project Run surface: an editable command bound to the active project's
 * persisted run command, plus a persistent tty with Run/Stop controls: a
 * dedicated terminal with key `run` (an `XtermView` of kind `run`), separate
 * from the project's terminal tabs.
 */
const RUN_KEY = 'run';

export function RunPanel(): JSX.Element {
  const activeId = useProjectsStore((s) => s.activeId);
  const project = useProjectsStore(selectActiveProject);
  const setRunCommand = useProjectsStore((s) => s.setRunCommand);
  const saved = project?.runCommand ?? '';
  const [draft, setDraft] = useState(saved);
  const [resetToken, setResetToken] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);
  const recent = useRunHistoryStore(selectRecent(activeId));
  const activity = useRunHistoryStore((s) => (activeId ? s.activity[activeId] : undefined));

  // Activating the Run panel focuses the command input (no-ops before a project
  // is selected, when the input is not rendered).
  usePanelFocusOverride(() => inputRef.current?.focus());

  // Read the project's saved recent commands the first time the panel shows it.
  useEffect(() => {
    if (activeId) useRunHistoryStore.getState().ensureRecent(activeId);
  }, [activeId]);

  // Rebind the field when the active project (or its saved command) changes.
  useEffect(() => {
    setDraft(saved);
  }, [activeId, saved]);

  if (!activeId) {
    return (
      <NoProjectState detail="Open a project to set and run its command." />
    );
  }

  const persist = (): void => {
    const next = draft.trim();
    if (next !== saved) void setRunCommand(activeId, next.length > 0 ? next : null);
  };

  /** Type into the run terminal (named: the write reaches this project's own run terminal). */
  const sendToTty = async (data: string): Promise<boolean> => {
    try {
      await agentCockpit.terminal.write(RUN_KEY, data, undefined, activeId);
      return true;
    } catch (err) {
      showToast({ tone: 'error', message: 'Could not send to the run terminal', detail: ipcErrorText(err) });
      return false;
    }
  };

  // The state line records an action only once the write was accepted.
  const run = (): void => {
    const cmd = draft.trim();
    if (!cmd) return;
    persist();
    void sendToTty(`${cmd}\n`).then((ok) => {
      if (ok) useRunHistoryStore.getState().recordRun(activeId, cmd);
    });
  };
  const stop = (): void => {
    void sendToTty('\x03').then((ok) => {
      // Ctrl-C
      if (ok) useRunHistoryStore.getState().recordStop(activeId);
    });
  };
  const reset = (): void => {
    void registry.reset(activeId, 'run', RUN_KEY).then(() => setResetToken((n) => n + 1));
  };

  const field =
    'h-[28px] min-w-0 flex-1 rounded border border-control-edge bg-bg px-[8px] font-mono text-[13px] text-fg outline-none placeholder:font-sans placeholder:text-dim focus-ring';

  const recentItems: MenuEntry[] = [
    { type: 'label', label: 'Recent commands' },
    ...recent.map((cmd) => ({
      label: cmd,
      onSelect: () => {
        setDraft(cmd);
        // After the menu has closed: while open, its focus trap would pull focus back.
        window.setTimeout(() => inputRef.current?.focus(), 0);
      },
    })),
    { type: 'separator' },
    {
      label: 'Clear recent commands',
      onSelect: () => {
        useRunHistoryStore.getState().clearRecent(activeId);
        // The menu (and its item) is gone: put the keyboard back on the command field, after the menu has closed.
        window.setTimeout(() => inputRef.current?.focus(), 0);
      },
    },
  ];
  // Nothing set up yet for this project: say what the panel is for, above the (empty) run terminal.
  const firstUse = saved === '' && recent.length === 0 && !activity;

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      {/* The panel's action sits in the group header (docs/design/ui-ux-revamp.md, "Panel groups"); the
          command bar under it is the panel's own. */}
      <PanelHeaderActions label="Run actions">
        <IconButton label="Restart the run terminal" size="sm" onClick={reset}>
          <RefreshIcon />
        </IconButton>
      </PanelHeaderActions>
      <div className="flex shrink-0 items-center gap-[8px] border-b border-edge bg-panel px-[8px] py-[4px]">
        <label htmlFor="run-command" className="shrink-0 text-[12px] text-dim">
          Command
        </label>
        <input
          ref={inputRef}
          id="run-command"
          className={field}
          placeholder="e.g. npm run dev"
          value={draft}
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={persist}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              run();
            }
          }}
        />
        {recent.length > 0 ? (
          <DropdownMenu
            label="Recent commands"
            items={recentItems}
            trigger={
              <IconButton label="Recent commands" size="md" variant="default">
                <ChevronDownIcon />
              </IconButton>
            }
          />
        ) : null}
        <Button variant="primary" disabled={!draft.trim()} onClick={run}>
          Run
        </Button>
        <Button variant="danger" onClick={stop} title="Send Ctrl-C to the run terminal">
          <StopIcon />
          Stop
        </Button>
      </div>
      {activity ? <RunStateLine activity={activity} /> : null}
      {firstUse ? (
        <div className="shrink-0 border-b border-edge">
          <StateBlock
            kind="empty"
            title="Run a command and keep its output here"
            detail="Tests, builds, a dev server. It runs in its own terminal, separate from your terminal tabs; the command is saved with the project."
          />
        </div>
      ) : null}
      <div className="relative min-h-0 flex-1">
        <XtermView projectId={activeId} terminalKey={RUN_KEY} kind="run" visible resetToken={resetToken} />
      </div>
    </div>
  );
}
