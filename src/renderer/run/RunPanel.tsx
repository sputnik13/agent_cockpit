import { useEffect, useRef, useState } from 'react';
import { agentCockpit, projectProblemsFilter, selectActiveProject, useProjectsStore, useSessionStore } from '../providerClient';
import { ipcErrorText } from '../providerClient/ipcError';
import { XtermView } from '../terminal/XtermView';
import * as registry from '../terminal/terminalRegistry';
import { useSettingsStore } from '../settings';
import { usePanelFocusOverride } from '../workspace/panelFocusContext';
import { selectActiveView, useTmuxStore } from '../tmux/tmuxStore';
import { PaneXterm, firstPaneId } from '../tmux/PaneXterm';
import {
  RUN_WINDOW,
  acquireControlSession,
  controlBridgeReady,
  createReservedWindow,
  releaseControlSession,
  whenReady,
} from '../tmux/controlSession';
import { Button, DropdownMenu, IconButton, PanelHeaderActions, StateBlock, type MenuEntry } from '../ui';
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
 * persisted run command, plus a persistent tty with Run/Stop controls. The tty
 * backend follows the terminal-backend setting: in `session-per-tab` mode it is
 * a dedicated `run` tmux session via XtermView; in `control-mode` it is the
 * control session's `run-1` window pane.
 */
const RUN_KEY = 'run';

export function RunPanel(): JSX.Element {
  const backend = useSettingsStore((s) => s.settings.terminalBackend);
  const activeId = useProjectsStore((s) => s.activeId);
  const project = useProjectsStore(selectActiveProject);
  const setRunCommand = useProjectsStore((s) => s.setRunCommand);
  const saved = project?.runCommand ?? '';
  const [draft, setDraft] = useState(saved);
  const [resetToken, setResetToken] = useState(0);

  const control = backend === 'control-mode';
  const windowOrder = useTmuxStore((s) => selectActiveView(s).windowOrder);
  const windows = useTmuxStore((s) => selectActiveView(s).windows);
  // The control session the run window lives in failed to open (or ended): say so rather than wait forever.
  const runOpenError = useTmuxStore((s) => selectActiveView(s).openError);
  // While main reattaches a dropped link, an open that failed meanwhile is not a failure yet (as in the terminal).
  const reconnecting = useSessionStore((s) => (activeId ? s.statuses[activeId]?.state === 'reconnecting' : false));
  const runWindowId = control ? windowOrder.find((id) => windows[id]?.name === RUN_WINDOW) ?? null : null;
  const runPaneId = control && runWindowId ? firstPaneId(windows[runWindowId]?.layout ?? null) : null;
  // Per-project guard so the on-demand create fires at most once per project
  // (runWindowId stays null until tmux's %window-add lands in the store).
  const creatingRunFor = useRef<string | null>(null);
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

  // In control mode, share the project's control session with the terminal panel.
  useEffect(() => {
    if (!control || !activeId || !controlBridgeReady()) return;
    acquireControlSession(activeId);
    return () => releaseControlSession();
  }, [control, activeId]);

  // On-demand creation: opening the Run panel while `showRunPanel` is off (so
  // ensureWindows never created `run-1`) creates the window now. Guarded per
  // project so it fires once; reconcile keeps that single survivor afterward.
  useEffect(() => {
    if (!control || !activeId || !controlBridgeReady()) return;
    if (runWindowId || creatingRunFor.current === activeId) return;
    creatingRunFor.current = activeId;
    // Named: the project may no longer be on screen once its session is ready.
    void whenReady(activeId).then(() => createReservedWindow(RUN_WINDOW, activeId));
  }, [control, activeId, runWindowId]);

  if (!activeId) {
    return (
      <NoProjectState detail="Open a project to set and run its command." />
    );
  }

  const persist = (): void => {
    const next = draft.trim();
    if (next !== saved) void setRunCommand(activeId, next.length > 0 ? next : null);
  };

  /** Type into the run terminal; false when there is none to type into yet (control mode before `run-1` exists). */
  const sendToTty = (data: string): boolean => {
    if (control) {
      if (!runPaneId) return false;
      void useTmuxStore.getState().sendInput(activeId, runPaneId, data);
      return true;
    }
    void agentCockpit.terminal.write(RUN_KEY, data, undefined, activeId);
    return true;
  };

  const run = (): void => {
    const cmd = draft.trim();
    if (!cmd) return;
    persist();
    if (sendToTty(`${cmd}\n`)) useRunHistoryStore.getState().recordRun(activeId, cmd);
  };
  const stop = (): void => {
    if (sendToTty('\x03')) useRunHistoryStore.getState().recordStop(activeId); // Ctrl-C
  };
  const reset = (): void => {
    if (control) {
      // Named: `-t %N` is only unique per tmux server, so the reset must reach this project's own.
      if (runPaneId) void useTmuxStore.getState().command(`respawn-pane -k -t ${runPaneId}`, activeId);
    } else {
      void registry.reset(activeId, 'run', RUN_KEY).then(() => setResetToken((n) => n + 1));
    }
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
    { label: 'Clear recent commands', onSelect: () => useRunHistoryStore.getState().clearRecent(activeId) },
  ];
  // Nothing set up yet for this project: say what the panel is for, above the (empty) run terminal. Not while the
  // body itself is a state (the run window starting or failed), which already fills the panel.
  const firstUse = saved === '' && recent.length === 0 && !activity && !(control && !runPaneId);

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
        {control ? (
          runPaneId ? (
            <PaneXterm projectId={activeId} paneId={runPaneId} />
          ) : (
            runOpenError && reconnecting ? (
              <StateBlock kind="loading" title="Reconnecting to the run window…" />
            ) : runOpenError ? (
              <StateBlock
                kind="error"
                title="The run window could not start"
                detail={ipcErrorText(runOpenError)}
                logged
                logsFilter={projectProblemsFilter(activeId)}
                actions={[{ label: 'Retry', primary: true, onAction: () => acquireControlSession(activeId) }]}
              />
            ) : (
              <StateBlock
                kind="loading"
                title="Starting the run window…"
                detail="Run uses its own tmux window, separate from your terminal tabs."
              />
            )
          )
        ) : (
          <XtermView
            projectId={activeId}
            terminalKey={RUN_KEY}
            kind="run"
            visible
            resetToken={resetToken}
          />
        )}
      </div>
    </div>
  );
}
