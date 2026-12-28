import { useEffect, useState } from 'react';
import { useProjectsStore } from '../providerClient';
import type { ProjectInfo } from '@shared/ipc/channels';
import type { ConnectionState, ConnectionStatus } from '@shared/providers/types';
import { ipcErrorText } from '../providerClient/ipcError';
import { isBusy, isDown, isUp, presenceStateWord, type Presence } from '../presence/presence';
import { useProjectPresences, usePresenceStatus } from '../presence/usePresences';
import { PresenceHostChip, useHostName } from '../presence/PresenceHostChip';
import { useActiveTabPlaceStore } from '../presence/activeTabPlaceStore';
import { folderForPresence, reconnectPresence } from '../presence/reconnect';
import { useActiveProjectId, useNavigationStore } from '../workspace/navigationStore';
import { Button, openLogs, StatusDot } from '../ui';
import { AlertIcon, ErrorIcon } from '../ui/icons';
import { useHostsStore } from '../hosts';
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
 * One presence's state and its action (docs/design/ui-host-project-model.md "Host down (partial state)"): the state
 * in words, then Reconnect while the presence is down, or Disconnect (after a confirm) where this project can drop
 * its own connection. Nothing is offered while it connects. The same control for the active tab's host and for
 * every row of the host list; each acts only on the presence it was given.
 */
function PresenceAction({
  hostName,
  status,
  onReconnect,
  onDisconnect,
}: {
  hostName: string;
  status: ConnectionStatus | null;
  /** Connect this presence; resolves to a sentence when main refused it. */
  onReconnect: () => Promise<string | null>;
  /** Absent: this presence is not disconnected from here (the Hosts dialog disconnects a host). */
  onDisconnect?: () => void;
}): JSX.Element {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const state = status?.state ?? null;
  // A refusal is about the status it was given for: any change of the presence replaces it.
  useEffect(() => {
    setProblem(null);
    setConfirming(false);
  }, [state]);
  const word = <span data-presence-state={state ?? 'none'}>{presenceStateWord(status)}</span>;
  if (busy || isBusy(status)) return <span className="text-dim">{busy && !isBusy(status) ? 'connecting' : presenceStateWord(status)}</span>;
  if (isUp(status)) {
    if (!onDisconnect) return word;
    if (confirming) {
      return (
        <>
          <span className="text-dim">Disconnect {hostName}?</span>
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
      <>
        {word}
        <Button size="sm" variant="ghost" className="focus-ring-inset" aria-label={`Disconnect ${hostName}`} onClick={() => setConfirming(true)}>
          Disconnect
        </Button>
      </>
    );
  }
  return (
    <>
      {word}
      <Button
        size="sm"
        variant="ghost"
        className="focus-ring-inset"
        aria-label={`Reconnect ${hostName}`}
        onClick={() => {
          setBusy(true);
          setProblem(null);
          void onReconnect()
            .then((message) => setProblem(message))
            .catch((e: unknown) => setProblem(ipcErrorText(e)))
            .finally(() => setBusy(false));
        }}
      >
        Reconnect
      </Button>
      {problem ? (
        <span role="alert" className="min-w-0 truncate text-removed" title={problem}>
          {problem}
        </span>
      ) : null}
    </>
  );
}

/**
 * The left of the status bar: "project · tab · host chip folder" for the project's SHOWN tab, then that tab's
 * presence with its action. The tab, its host and its folder are one value the project's own workspace published
 * (`activeTabPlaceStore`), read by this project id; with no tab it is the project's own folder. The status is the
 * presence store's entry for exactly this project and host.
 */
function ActiveTabStatus({ project }: { project: ProjectInfo }): JSX.Element {
  const projectId = project.id;
  const home = useNavigationStore((s) => s.scopes[projectId]?.home ?? null);
  const place = useActiveTabPlaceStore((s) => s.byProject[projectId] ?? null);
  const hostId = place?.hostId ?? home?.hostId ?? null;
  const directory = place ? place.directory : (home?.root ?? null);
  const projectFolder = hostId !== null && hostId === home?.hostId;
  const status = usePresenceStatus(projectId, hostId);
  const hostName = useHostName(hostId);
  const state = status?.state ?? null;
  return (
    <>
      <StatusDot tone={state ? STATE_TONE[state] : 'neutral'} pulse={isBusy(status)} />
      <span className="text-fg">{project.label}</span>
      {place?.label ? (
        <>
          <span aria-hidden="true">·</span>
          <span className="max-w-[160px] truncate text-fg" data-status-tab>
            {place.label}
          </span>
        </>
      ) : null}
      {hostId ? (
        <>
          <span aria-hidden="true">·</span>
          {/* The shown tab's host with this project's own connection to it; a click opens the Hosts dialog. */}
          <PresenceHostChip
            hostId={hostId}
            status={status}
            projectFolder={projectFolder}
            onClick={() => useHostsStore.getState().setDialogOpen(true)}
          />
          {directory ? (
            <span className="max-w-[280px] truncate font-mono" title={`${hostName}: ${directory}`} data-status-folder>
              {directory}
            </span>
          ) : null}
          <PresenceAction
            hostName={hostName}
            status={status}
            onReconnect={() =>
              reconnectPresence(projectId, hostId, directory ?? folderForPresence(projectId, hostId)).then((r) => r?.message ?? null)
            }
            {...(projectFolder && project.kind === 'remote'
              ? {
                  onDisconnect: () => {
                    // Best-effort; the outcome arrives as the presence's status.
                    void useProjectsStore.getState().disconnect(projectId).catch(() => {});
                  },
                }
              : {})}
          />
        </>
      ) : null}
      {status?.detail && <span className="truncate">· {status.detail}</span>}
    </>
  );
}

/**
 * The host list beside it: every host the project uses, each with the state of THIS project's presence there and
 * Reconnect while it is down. Shown once the project is on two or more hosts (one host is the line beside it). A
 * row acts on its own presence only.
 */
function ProjectHostList({ projectId }: { projectId: string }): JSX.Element | null {
  const presences = useProjectPresences(projectId);
  if (presences.length < 2) return null;
  return (
    <span role="group" aria-label="Hosts this project uses" data-host-list className="flex min-w-0 items-center gap-2">
      <Button size="sm" variant="ghost" className="focus-ring-inset" onClick={() => useHostsStore.getState().setDialogOpen(true)}>
        Hosts
      </Button>
      {presences.map((p) => (
        <HostListRow key={p.hostId} presence={p} />
      ))}
    </span>
  );
}

function HostListRow({ presence }: { presence: Presence }): JSX.Element {
  const hostName = useHostName(presence.hostId);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const state = presence.status?.state ?? null;
  useEffect(() => setProblem(null), [state]);
  const down = presence.projectFolder && presence.status === null ? false : isDown(presence.status);
  return (
    <span className="flex items-center gap-1" data-host-row={presence.hostId} data-host-row-state={state ?? 'none'}>
      <PresenceHostChip
        hostId={presence.hostId}
        status={presence.status}
        projectFolder={presence.projectFolder}
        onClick={() => useHostsStore.getState().setDialogOpen(true)}
      />
      {down ? (
        <Button
          size="sm"
          variant="ghost"
          className="focus-ring-inset"
          disabled={busy}
          aria-label={`Reconnect ${hostName}`}
          title={problem ?? undefined}
          onClick={() => {
            setBusy(true);
            setProblem(null);
            void reconnectPresence(presence.projectId, presence.hostId, folderForPresence(presence.projectId, presence.hostId))
              .then((r) => setProblem(r?.message ?? null))
              .catch((e: unknown) => setProblem(ipcErrorText(e)))
              .finally(() => setBusy(false));
          }}
        >
          {busy ? 'Connecting…' : 'Reconnect'}
        </Button>
      ) : null}
      {problem ? (
        <span role="alert" className="sr-only">
          {hostName}: {problem}
        </span>
      ) : null}
    </span>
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

/**
 * Bottom status bar: the shown project's active tab (its host, folder and connection), the hosts the project uses,
 * and the problems count on the right. Which project is shown is the navigation value; every status in the bar is
 * read by that project id and a host id, never as "the active project's status".
 */
export function StatusRegion(): JSX.Element {
  const activeId = useActiveProjectId();
  const active = useProjectsStore((s) => (activeId ? (s.projects.find((p) => p.id === activeId) ?? null) : null));

  return (
    <div
      data-active-project={active?.id ?? ''}
      className="flex min-h-[26px] shrink-0 items-center gap-2 border-t border-edge bg-panel px-2 text-[11px] text-dim"
    >
      {active ? <ActiveTabStatus project={active} /> : <span>No active project</span>}
      <OpenCue activeId={active?.id ?? null} />
      <AttentionCount projectId={active?.id ?? null} />
      <JumpCue />
      <span className="flex-1" />
      {active ? <ProjectHostList projectId={active.id} /> : null}
      <SetupSummary />
      <ProblemsIndicator />
    </div>
  );
}
