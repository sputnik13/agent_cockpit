import { useEffect, useState } from 'react';
import { useProjectsStore, useSessionStore, selectActiveProject, selectStatus } from '../providerClient';
import type { ConnectionState } from '@shared/providers/types';
import { Button, openLogs, StatusDot } from '../ui';
import { AlertIcon, ErrorIcon } from '../ui/icons';
import { ProjectHostChip, useHostsStore } from '../hosts';
import { selectNeedCount, useInboxStore } from '../agent/inboxStore';
import { JUMP_CUE_MS, useJumpCueStore } from '../attention/jumpCueStore';
import { jumpToNextNeedingYou } from '../workspace/attentionJump';
import { isMacPlatform, jumpAriaShortcut, jumpShortcutLabel } from '../workspace/tabShortcuts';
import { useOpenCueStore } from '../workspace/openCueStore';
import { PanelIds } from '../workspace/panelIds';
import { useWorkspaceControlsStore } from '../workspace/workspaceControlsStore';
import { problemsText, useProblemsStore } from './problemsStore';
import { useWelcomeStore } from './welcomeStore';

const STATE_TONE: Record<ConnectionState, 'neutral' | 'accent' | 'added' | 'removed' | 'warn'> = {
  disconnected: 'neutral',
  connecting: 'warn',
  connected: 'added',
  reconnecting: 'warn',
  failed: 'removed',
};

/**
 * The clickable connection-state control for remote projects. Clicking when
 * connected shows an inline confirm→disconnect affordance (mirrors the
 * ManageProjectRow pattern). Clicking when disconnected/failed triggers
 * reconnect immediately. In-flight states (connecting/reconnecting) are
 * shown as non-interactive/pulsing.
 */
function ConnectionToggle({
  state,
  onDisconnect,
  onReconnect,
}: {
  state: ConnectionState;
  onDisconnect: () => void;
  onReconnect: () => void;
}): JSX.Element {
  const [confirming, setConfirming] = useState(false);
  const inFlight = state === 'connecting' || state === 'reconnecting';

  if (inFlight) {
    // Non-interactive while connecting/reconnecting — just render the label.
    return <span className="text-dim">{state}</span>;
  }

  if (state === 'connected') {
    if (confirming) {
      return (
        <>
          <span className="text-dim">Disconnect?</span>
          <Button
            size="sm"
            className="focus-ring-inset"
            variant="danger"
            onClick={() => {
              setConfirming(false);
              onDisconnect();
            }}
          >
            Confirm
          </Button>
          <Button size="sm" className="focus-ring-inset" onClick={() => setConfirming(false)}>
            Cancel
          </Button>
        </>
      );
    }
    return (
      <button
        type="button"
        className="cursor-pointer rounded-sm underline-offset-2 outline-none hover:underline focus-ring"
        title="Click to disconnect"
        onClick={() => setConfirming(true)}
      >
        {state}
      </button>
    );
  }

  // disconnected or failed — click reconnects immediately (no confirm needed).
  return (
    <button
      type="button"
      className="cursor-pointer rounded-sm underline-offset-2 outline-none hover:underline focus-ring"
      title="Click to reconnect"
      onClick={onReconnect}
    >
      {state}
    </button>
  );
}

/**
 * The live region for a terminal's `cockpit open` that was recorded but whose Content
 * panel was deliberately not shown (see openCueStore). The region is always mounted, so
 * a screen reader announces the text when it appears; the "Show" action is the user's
 * explicit request to bring Content up, so it MAY take focus (it activates the panel).
 */
function OpenCue({ activeId }: { activeId: string | null }): JSX.Element {
  const cue = useOpenCueStore((s) => s.cue);
  const shown = cue !== null && cue.projectId === activeId ? cue : null;
  return (
    <span role="status" className="flex min-w-0 items-center gap-1.5">
      {shown && (
        <>
          <span className="truncate text-fg" title={`${shown.path}: ${shown.reason}`}>
            Opened {shown.name} in Content (hidden)
          </span>
          <Button
            size="sm"
            className="focus-ring-inset"
            variant="ghost"
            aria-label={`Show ${shown.name} in Content`}
            onClick={() => {
              useWorkspaceControlsStore.getState().openPanel(PanelIds.content);
              useOpenCueStore.getState().clear();
            }}
          >
            Show
          </Button>
        </>
      )}
    </span>
  );
}

/**
 * How many windows need the user (a pending approval or question): "N need you (M in this project)", counted by
 * main's attention ledger across every project, with the jump command. The region is always mounted so a screen
 * reader announces the count when it appears or changes; the button is the pointer route to the same command as the
 * shortcut and activates nothing outside the terminal/agent group.
 */
export function needYouText(total: number, here: number | null): string {
  const head = `${total} ${total === 1 ? 'needs' : 'need'} you`;
  return here === null ? head : `${head} (${here} in this project)`;
}

function AttentionCount({ projectId }: { projectId: string | null }): JSX.Element {
  const total = useInboxStore(selectNeedCount(null));
  const here = useInboxStore((s) => (projectId ? selectNeedCount(projectId)(s) : 0));
  const mac = isMacPlatform();
  return (
    <span aria-live="polite" aria-atomic="true" data-attention-count={total} className="flex items-center">
      {total > 0 ? (
        <Button
          size="sm"
          className="focus-ring-inset"
          variant="ghost"
          aria-keyshortcuts={jumpAriaShortcut(mac)}
          title={`Jump to the next window that needs you (${jumpShortcutLabel(mac)})`}
          onClick={() => void jumpToNextNeedingYou()}
        >
          <span aria-hidden="true" className="mr-1 inline-block h-2 w-2 rounded-full bg-warn" />
          {needYouText(total, projectId ? here : null)}
        </Button>
      ) : null}
    </span>
  );
}

/**
 * Where the last jump went ("Went to <window> in <project>"), in its own polite live region (not a second
 * `role="status"`: the open cue owns that); it clears itself after
 * {@link JUMP_CUE_MS} so a stale line does not linger.
 */
function JumpCue(): JSX.Element {
  const text = useJumpCueStore((s) => s.text);
  const seq = useJumpCueStore((s) => s.seq);
  useEffect(() => {
    if (!text) return;
    const t = setTimeout(() => useJumpCueStore.getState().clear(), JUMP_CUE_MS);
    return () => clearTimeout(t);
  }, [text, seq]);
  return (
    <span aria-live="polite" aria-atomic="true" className="min-w-0 truncate text-fg" data-jump-cue>
      {text ?? ''}
    </span>
  );
}

/**
 * The problems indicator (docs/design/ui-ux-revamp.md, "Top bar, project tabs and status bar"): how many
 * warnings and errors were logged since this window opened, each with its icon and word; a click opens Logs
 * showing only those two levels. Nothing is shown while there are none. Not a live region: a burst of
 * warnings is not read out one by one.
 */
export function ProblemsIndicator(): JSX.Element | null {
  const warnings = useProblemsStore((s) => s.warnings);
  const errors = useProblemsStore((s) => s.errors);
  if (warnings === 0 && errors === 0) return null;
  return (
    <Button
      size="sm"
      variant="ghost"
      className="focus-ring-inset"
      data-problems={`${warnings}:${errors}`}
      aria-label={`${problemsText(warnings, errors)} since this window opened. Open Logs filtered to warnings and errors`}
      title="Open Logs filtered to warnings and errors"
      onClick={() => openLogs({ levels: ['warn', 'error'] })}
    >
      {warnings > 0 ? (
        <span className="flex items-center gap-[4px] text-warn">
          <AlertIcon size={12} />
          {`${warnings} ${warnings === 1 ? 'warning' : 'warnings'}`}
        </span>
      ) : null}
      {errors > 0 ? (
        <span className="flex items-center gap-[4px] text-removed">
          <ErrorIcon size={12} />
          {`${errors} ${errors === 1 ? 'error' : 'errors'}`}
        </span>
      ) : null}
    </Button>
  );
}

/** While there is no project, what the setup check found ("Setup check: 4 of 6 tools found"). */
function SetupSummary(): JSX.Element | null {
  const setup = useWelcomeStore((s) => s.setup);
  const hasProjects = useProjectsStore((s) => s.projects.length > 0);
  if (!setup || hasProjects) return null;
  const found = setup.tools.filter((t) => t.path !== null).length;
  return <span data-setup-summary>{`Setup check: ${found} of ${setup.tools.length} tools found`}</span>;
}

/** Bottom status bar: active project + live connection state + recovery; the problems count on the right. */
export function StatusRegion(): JSX.Element {
  const active = useProjectsStore(selectActiveProject);
  const disconnect = useProjectsStore((s) => s.disconnect);
  const reconnect = useProjectsStore((s) => s.reconnect);
  const status = useSessionStore(selectStatus(active?.id ?? null));
  const state: ConnectionState = status?.state ?? 'disconnected';

  return (
    <div
      data-active-project={active?.id ?? ''}
      className="flex min-h-[26px] shrink-0 items-center gap-2 border-t border-edge bg-panel px-2 text-[11px] text-dim"
    >
      {active ? (
        <>
          <StatusDot
            tone={STATE_TONE[state]}
            pulse={state === 'connecting' || state === 'reconnecting'}
          />
          <span className="text-fg">{active.label}</span>
          {/* The project's host; a click opens the Hosts dialog (docs/design/ui-host-project-model.md). */}
          <ProjectHostChip projectId={active.id} onClick={() => useHostsStore.getState().setDialogOpen(true)} />
          {active.kind === 'remote' ? (
            <ConnectionToggle
              state={state}
              onDisconnect={() => {
                // Disconnect errors are best-effort; state propagates via evtStatus.
                void disconnect(active.id).catch(() => {});
              }}
              onReconnect={() => {
                // Reconnect errors surface via evtStatus (state=failed + detail).
                void reconnect(active.id).catch(() => {});
              }}
            />
          ) : (
            <span>{state}</span>
          )}
          {status?.detail && <span className="truncate">· {status.detail}</span>}
        </>
      ) : (
        <span>No active project</span>
      )}
      <OpenCue activeId={active?.id ?? null} />
      <AttentionCount projectId={active?.id ?? null} />
      <JumpCue />
      <span className="flex-1" />
      <SetupSummary />
      <ProblemsIndicator />
    </div>
  );
}
