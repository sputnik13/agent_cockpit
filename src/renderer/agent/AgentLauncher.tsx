import { useEffect, useState } from 'react';
import {
  HARNESS_IDS,
  HARNESS_LABELS,
  isConsentRequired,
  unknownHarness,
  type AgentAvailability,
  type AgentSessionInfo,
  type HarnessId,
} from '@shared/agent/types';
import { AGY_LIST_CAVEAT, AGY_NO_SESSION_ACTIONS, offersArchivedList, type AgentSessionAction } from '@shared/agent/sessionActions';
import { harnessHasTerminalView } from '@shared/agent/terminalCommand';
import { agentCockpit, useProjectsStore } from '../providerClient';
import { Button, Dialog } from '../ui';
import { useShownWorktree } from '../worktree/worktreeStore';
import { ConsentDisclosure } from './ConsentDisclosure';
import { DirectoryTree } from './DirectoryTree';
import { EarlierSessionActions } from './EarlierSessionActions';

/** A session touched this recently may still be open in a terminal. */
const RECENT_MS = 5 * 60_000;

/**
 * Whether the launcher lists a harness's earlier sessions: every harness does. Pi's list is read from its session
 * files by the helper, and Antigravity's by a short `agy acp` the helper runs (`session/list`); both only for a
 * directory already approved for that harness (see {@link listNeedsConsent}).
 */
function offersSessionList(harness: HarnessId): boolean {
  switch (harness) {
    case 'claude':
    case 'codex':
    case 'pi':
    case 'agy':
      return true;
    default:
      return unknownHarness(harness);
  }
}

/** Whether a harness's earlier sessions are read only for a directory approved for it (main refuses otherwise). */
function listNeedsConsent(harness: HarnessId): boolean {
  return harness === 'pi' || harness === 'agy';
}

function ago(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 90) return 'just now';
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

/**
 * The explicit entry point for a harness session: a labelled button and a dialog
 * that picks the harness, the working directory and optionally an earlier session.
 * Rendered only for a LOCAL project. Main starts the session host detached; the
 * new session's agent id is handed to `onCreated` (a new Agents tab).
 */
export function AgentLauncher({
  projectId,
  onCreated,
  shownSessions = {},
  onShow,
  controlled,
  initialDirectory,
  onOpenInTerminal,
}: {
  /**
   * The session picker's terminal path: run the chosen session (or a new one) as the harness TUI in a terminal tab
   * instead of the native view. Given only where the terminal backend can run a harness window.
   */
  onOpenInTerminal?: (harness: HarnessId, cwd: string, sessionId: string | null, title: string) => Promise<void>;
  /** Directory the dialog opens on (the launching tab's); default: the active worktree or project root. */
  initialDirectory?: string | null;
  projectId: string;
  /** Dialog-only: the caller (the strip's `+` menu) opens it, so no trigger button renders. */
  controlled?: { open: boolean; onOpenChange: (open: boolean) => void };
  /** A session was started: its agent id, the tab title and the harness. */
  onCreated: (agentId: string, title: string, harness: HarnessId, cwd: string) => void;
  /** Harness session id -> id of the strip tab that holds it (a native agent tab or a terminal running the harness). */
  shownSessions?: Readonly<Record<string, string>>;
  /** Activate the tab (a `shownSessions` value) that already holds a listed session. */
  onShow?: (tabId: string) => void;
}): JSX.Element | null {
  const project = useProjectsStore((s) => s.projects?.find((p) => p.id === projectId));
  // What the project's panels show (step 4, P4.3): the directory a new agent starts in by default.
  const activeWorktree = useShownWorktree(projectId).activeWorktree;
  const [openState, setOpenState] = useState(false);
  const open = controlled ? controlled.open : openState;
  const setOpen = controlled ? controlled.onOpenChange : setOpenState;
  const [dir, setDir] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [harness, setHarness] = useState<HarnessId>('claude');
  const [availability, setAvailability] = useState<AgentAvailability | null>(null);
  const usable = availability?.[harness].available === true;
  /** The prior sessions of the harness for the directory; null while loading or when the listing failed. */
  const [sessions, setSessions] = useState<AgentSessionInfo[] | null>(null);
  const [resume, setResume] = useState<string | null>(null);
  /** The list shows the archived sessions (where one is unarchived) instead of the others. */
  const [showArchived, setShowArchived] = useState(false);
  /** Bumped after an archive, unarchive or delete: the list is read again. */
  const [listVersion, setListVersion] = useState(0);
  const [listError, setListError] = useState<string | null>(null);
  const [acting, setActing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setAvailability(null);
    agentCockpit.agent.availability(projectId).then(
      (found) => {
        if (!live) return;
        setAvailability(found);
        setHarness((cur) => (found[cur].available ? cur : (HARNESS_IDS.find((id) => found[id].available) ?? cur)));
      },
      (err: unknown) => {
        if (live) setError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      live = false;
    };
  }, [open, projectId]);

  const remote = project?.connection.kind === 'remote';
  const archivedView = showArchived && offersArchivedList(harness, remote);

  /**
   * Main's answer, stored WITH the (harness, directory) it was asked about. `consented` is derived
   * by comparing them to the current choice at render and at Start, so an answer for an earlier
   * harness/directory is never read as the current one, not even for the frame before the next ask.
   */
  const [checked, setChecked] = useState<{ harness: HarnessId; dir: string; consented: boolean } | null>(null);
  const consentFor = (h: HarnessId, d: string): boolean | null =>
    checked && checked.harness === h && checked.dir === d ? checked.consented : null;
  const consented = consentFor(harness, dir.trim());
  /** Pi's sessions are read from its own files, so they are listed only for a directory already approved for Pi. */
  const listAllowed = !listNeedsConsent(harness) || consented === true;

  // Prior sessions (any origin) for the chosen directory; typing waits a moment before it asks.
  useEffect(() => {
    setResume(null);
    setSessions(null);
    setListError(null);
    const chosen = dir.trim();
    if (!open || !usable || !chosen || !chosen.startsWith('/') || !offersSessionList(harness) || !listAllowed) return;
    let live = true;
    const timer = setTimeout(() => {
      (archivedView
        ? agentCockpit.agent.listSessions(projectId, harness, chosen, { archived: true })
        : agentCockpit.agent.listSessions(projectId, harness, chosen)
      ).then(
        (found) => {
          if (live) setSessions(found);
        },
        (err: unknown) => {
          if (!live) return;
          setSessions([]);
          // An older host's helper cannot list the archived sessions (or agy's): say so rather than show an empty list.
          if (archivedView || harness === 'agy') setListError(err instanceof Error ? err.message : String(err));
        },
      );
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [open, usable, projectId, harness, dir, listAllowed, archivedView, listVersion]);

  /** Why main offers no action on any row (what holds sessions could not be read); the same on every row. */
  const actionsUnavailable = (sessions ?? []).find((s) => s.actionsUnavailable)?.actionsUnavailable ?? null;

  /** Archive or unarchive at once; a delete is confirmed by main in its own dialog that names the session. */
  const act = (session: AgentSessionInfo, action: AgentSessionAction): void => {
    const chosen = dir.trim();
    if (acting || !chosen) return;
    setActing(true);
    setActionError(null);
    agentCockpit.agent
      .sessionAction({
        projectId,
        harness,
        cwd: chosen,
        sessionId: session.id,
        action,
        archived: session.archived === true,
      })
      .then((r) => {
        if (!r.cancelled) setListVersion((n) => n + 1);
      })
      .catch((err: unknown) => setActionError(err instanceof Error ? err.message : String(err)))
      .finally(() => setActing(false));
  };

  useEffect(() => {
    const chosen = dir.trim();
    if (!open || !chosen) return;
    let live = true;
    const timer = setTimeout(() => {
      agentCockpit.agent.consentCheck(harness, chosen, projectId).then(
        (r) => {
          if (live) setChecked({ harness, dir: chosen, consented: r.consented });
        },
        () => {
          if (live) setChecked({ harness, dir: chosen, consented: false });
        },
      );
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [open, harness, dir, projectId]);

  // The directory the project is rooted at, on whichever host it runs.
  const rootPath = project ? (project.connection.kind === 'local' ? project.connection.rootPath : project.connection.remotePath) : null;
  const defaultDir = initialDirectory || (activeWorktree ?? rootPath ?? '');
  useEffect(() => {
    if (open) {
      setDir(defaultDir);
      setError(null);
      setActionError(null);
      setShowArchived(false);
    }
  }, [open, defaultDir]);

  if (!rootPath) return null;

  const start = (): void => {
    const chosen = dir.trim();
    if (!chosen || busy || acting || !usable) return;
    setBusy(true);
    setError(null);
    const earlier = resume ? sessions?.find((s) => s.id === resume) : undefined;
    const title = earlier?.title ?? HARNESS_LABELS[harness];
    // The disclosure was on screen for an unapproved directory: pressing Start records the approval.
    (consentFor(harness, chosen) === true ? Promise.resolve() : agentCockpit.agent.consentRecord(harness, chosen, projectId).then(() => undefined))
      .then(() =>
        agentCockpit.agent.start({
          projectId,
          cwd: chosen,
          harness,
          ...(resume ? { resume } : {}),
          title,
        }),
      )
      .then((agentId) => {
        setOpen(false);
        onCreated(agentId, title, harness, chosen);
      })
      .catch((err: unknown) => {
        if (isConsentRequired(err)) setChecked({ harness, dir: chosen, consented: false });
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => setBusy(false));
  };

  /** The terminal path of the same choice: approval is recorded as for Start, then main gates the window again. */
  const openInTerminal = (): void => {
    const chosen = dir.trim();
    // Its button is disabled while busy or while an earlier-session action runs.
    if (!chosen || busy || !usable || !onOpenInTerminal) return;
    setBusy(true);
    setError(null);
    const earlier = resume ? sessions?.find((s) => s.id === resume) : undefined;
    const title = earlier?.title ?? HARNESS_LABELS[harness];
    (consentFor(harness, chosen) === true ? Promise.resolve() : agentCockpit.agent.consentRecord(harness, chosen, projectId).then(() => undefined))
      .then(() => onOpenInTerminal(harness, chosen, resume, title))
      .then(() => setOpen(false))
      .catch((err: unknown) => {
        if (isConsentRequired(err)) setChecked({ harness, dir: chosen, consented: false });
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => setBusy(false));
  };

  return (
    <>
      {controlled ? null : (
        <Button
          size="sm"
          variant="ghost"
          title="Start an experimental agent session in a new tab"
          onClick={() => setOpen(true)}
        >
          Agent (experimental)
        </Button>
      )}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) setOpen(next);
        }}
        title="Agent (experimental)"
        description={
          <>
            Starts the chosen agent in a new tab, in the directory below, normally with your existing login, and can
            continue an earlier session.
          </>
        }
        footer={
          <>
            <Button variant="default" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            {onOpenInTerminal && harnessHasTerminalView(harness) ? (
              <Button
                variant="default"
                disabled={busy || acting || !dir.trim() || !usable || (resume !== null && !!shownSessions[resume])}
                title={
                  resume !== null && shownSessions[resume]
                    ? 'This session is open in a tab: show it, or use that tab’s own view switch'
                    : 'Run the harness’s own terminal UI in a terminal tab'
                }
                onClick={openInTerminal}
              >
                Open in terminal
              </Button>
            ) : null}
            <Button
              variant="primary"
              disabled={busy || acting || !dir.trim() || !usable || (resume !== null && !!shownSessions[resume])}
              title={resume !== null && shownSessions[resume] ? 'This session is already open in a tab: show it instead' : undefined}
              onClick={start}
            >
              {busy ? 'Starting…' : resume ? 'Resume' : 'Start'}
            </Button>
          </>
        }
      >
        <fieldset className="mb-2 text-xs">
          <legend className="text-dim">Agent</legend>
          {HARNESS_IDS.map((id) => {
            const found = availability?.[id];
            return (
              <label key={id} className="mr-3 inline-flex items-center gap-1">
                <input
                  type="radio"
                  name="agent-harness"
                  checked={harness === id}
                  disabled={!found?.available}
                  onChange={() => setHarness(id)}
                />
                {HARNESS_LABELS[id]}
                {found && !found.available ? <span className="text-dim">({found.reason ?? 'not available'})</span> : null}
              </label>
            );
          })}
          {!availability && !error ? <span className="text-dim">checking…</span> : null}
        </fieldset>
        <label className="block text-xs text-dim" htmlFor="agent-dir">
          Directory
        </label>
        <div className="mt-1 flex gap-2">
          <input
            id="agent-dir"
            value={dir}
            spellCheck={false}
            onChange={(e) => setDir(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') start();
            }}
            className="min-w-0 flex-1 rounded border border-control-edge bg-bg px-2 py-1 font-mono text-xs text-fg outline-none focus-ring"
          />
        </div>
        <DirectoryTree projectId={projectId} value={dir} onChange={setDir} />
        {offersSessionList(harness) ? (
          <fieldset className="mt-3 text-xs" data-agent-sessions>
            <legend className="text-dim">Session</legend>
            <div className="flex items-center gap-1">
              <label className="flex flex-1 items-center gap-1">
                <input type="radio" name="agent-session" checked={resume === null} onChange={() => setResume(null)} />
                New session
              </label>
              {offersArchivedList(harness, remote) && listAllowed ? (
                <Button size="sm" variant="ghost" aria-pressed={showArchived} onClick={() => setShowArchived((v) => !v)}>
                  {showArchived ? 'Show sessions' : 'Show archived'}
                </Button>
              ) : null}
            </div>
            {!listAllowed && consented === false && dir.trim() ? (
              <div className="mt-1 text-dim">
                Earlier {HARNESS_LABELS[harness]} sessions are listed once this directory is approved for {HARNESS_LABELS[harness]}.
              </div>
            ) : null}
            {harness === 'agy' && listAllowed ? (
              <div className="mt-1 text-dim" data-agy-list-notes>
                {AGY_LIST_CAVEAT} {AGY_NO_SESSION_ACTIONS}
              </div>
            ) : null}
            {sessions === null && usable && listAllowed ? <div className="mt-1 text-dim">Looking for earlier sessions…</div> : null}
            {sessions?.length === 0 && !listError ? (
              <div className="mt-1 text-dim">{archivedView ? 'No archived sessions in this directory.' : 'No earlier sessions in this directory.'}</div>
            ) : null}
            {listError ? <div className="mt-1 text-removed">{listError}</div> : null}
            {actionsUnavailable ? (
              <div className="mt-1 text-warn" data-agent-actions-unavailable>
                Archive and Delete are unavailable: {actionsUnavailable}
              </div>
            ) : null}
            <div className="mt-1 max-h-40 overflow-auto">
              {(sessions ?? []).map((s) => (
                <label key={s.id} className="flex items-baseline gap-1 py-0.5" data-agent-session={s.id}>
                  {archivedView ? (
                    // An archived session is unarchived before it is resumed.
                    <span className="w-[13px] shrink-0" />
                  ) : (
                    <input
                      type="radio"
                      name="agent-session"
                      checked={resume === s.id}
                      onChange={() => setResume(s.id)}
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate" title={s.title}>
                    {s.title}
                  </span>
                  {s.fromCockpit ? <span className="rounded border border-edge px-1 text-dim">cockpit</span> : null}
                  {shownSessions[s.id] && onShow ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      title="This session is open in a tab: show it"
                      onClick={(e) => {
                        e.preventDefault();
                        setOpen(false);
                        onShow(shownSessions[s.id]!);
                      }}
                    >
                      Show
                    </Button>
                  ) : null}
                  {s.branch ? <span className="font-mono text-dim">{s.branch}</span> : null}
                  <span className="shrink-0 text-dim">{ago(s.updatedAt, Date.now())}</span>
                  <EarlierSessionActions
                    session={s}
                    held={!!shownSessions[s.id]}
                    busy={acting || busy}
                    onAct={act}
                  />
                </label>
              ))}
            </div>
            {actionError ? <div className="mt-1 text-removed">{actionError}</div> : null}
            {resume !== null && (sessions ?? []).some((s) => s.id === resume && Date.now() - s.updatedAt < RECENT_MS) ? (
              <div className="mt-1 text-warn">
                This session was active a moment ago. If it is still open in a terminal, both would write to the same
                conversation.
              </div>
            ) : null}
          </fieldset>
        ) : null}
        {consented !== true && dir.trim() ? (
          <div className="mt-3">
            <ConsentDisclosure harness={harness} />
          </div>
        ) : null}
        {error ? <div className="mt-2 text-xs text-removed">{error}</div> : null}
      </Dialog>
    </>
  );
}
