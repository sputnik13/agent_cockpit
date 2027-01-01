/**
 * The New agent dialog (⇧⌘T, "New agent…"; docs/design/unified-tabs.md "Creating a tab",
 * docs/design/agent-pane-controls.md "Start options"): the one way to start an agent session with a choice. Fields:
 * the harness (the one used last is preselected; Alt+1..5 choose), the host and folder (the shared Host and Folder
 * controls; the active tab's folder by default), the session (new, or an earlier one of that folder, each with its
 * archive and delete), and the model, approval and effort the session starts with. Every field has a default, so ↵
 * starts and Esc cancels and starts nothing.
 *
 * What is decided where:
 * - Main decides everything that matters. The start names its project, host, folder and options; main refuses a
 *   host it does not list or the project is not connected to, an approval the harness does not offer, a dangerous approval that was not
 *   confirmed, and a model or effort the harness has not reported, then checks the folder's approval for its real
 *   path (`consentedRoot`) before anything starts. The folder check shown under the field only enables Start.
 * - A folder with no approval for the harness shows the approval text; Start records the approval through main
 *   (`agent:consent-record`), then starts. Nothing here writes an approval itself.
 * - Model, approval and effort apply to the started session only. Nothing is stored but the harness used last
 *   (this window's `localStorage`, under a versioned key), and nothing is written to a harness's own configuration.
 * - Grok has both: Start opens its native pane (always at Ask), "Open in terminal" runs Grok's own terminal UI in a
 *   terminal tab. A conversation is in one of the two at a time: main refuses the other while one holds it, and no
 *   switch between them is offered.
 * - A host that is not connected is never read: Start and "Open in terminal" hand the caller a tab that waits for it
 *   (`onWait`, `onWaitInTerminal`), which connects that presence and then asks main as a start from here would.
 */
import { claudeSdkStateText, withoutSdkCode } from '@shared/agent/claudeSdk';
import { ClaudeSdkAction } from './ClaudeSdkAction';
import { useEffect, useId, useRef, useState } from 'react';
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
import { harnessHasTerminalView, harnessSwitchesViews } from '@shared/agent/terminalCommand';
import { CURSOR_AGENT_NO_LIST } from '@shared/agent/grok';
import {
  NO_START_CHOICES,
  approvalChoicesFor,
  defaultApprovalLabel,
  defaultApprovalOf,
  resumeKeepsApproval,
  type AgentStartChoices,
  type AgentStartRequest,
} from '@shared/agent/startOptions';
import { LOCAL_HOST_ID, LOCAL_HOST_NAME } from '@shared/hosts';
import { LAUNCH_PROFILE_CHANGED, namedProfileAccountReady, supportsNamedLaunchProfile, type LaunchProfileRegistry, type LaunchProfileSelection } from '@shared/agent/launchProfiles';
import { agentCockpit, usePresenceStore, useProjectsStore, useSessionStore } from '../providerClient';
import { Button, Dialog, Select, cn, showToast } from '../ui';
import { useShownWorktree } from '../worktree/worktreeStore';
import { ConsentDisclosure } from './ConsentDisclosure';
import { EarlierSessionActions } from './EarlierSessionActions';
import { LaunchProfileSignIn } from './LaunchProfileSignIn';
import { ipcErrorText } from '../providerClient/ipcError';
import { useSettingsStore } from '../settings';
import { useHostsStore } from '../hosts/hostsStore';
import { useNavigationStore } from '../workspace/navigationStore';
import { altDigitLabel, altDigitTypesPlainText, harnessOfAltDigit, isMacPlatform } from '../workspace/tabShortcuts';
import { HostFolderControl, folderUsable, useFolderCheck, type HostChoice, type HostFolder } from '../folders/HostFolderControl';
import { agentPresenceKey } from './agentPresence';
import { trimFolder } from '../folders/folderPath';

/** A session touched this recently may still be open in a terminal. */
const RECENT_MS = 5 * 60_000;

/**
 * Where the dialog remembers the harness used last (this window's `localStorage`; versioned, so a later shape gets
 * a new key). Written merged onto a fresh read, keeping fields this build does not know.
 */
export const AGENT_DIALOG_STORAGE_KEY = 'agent-cockpit:agent-dialog:v1';

function storedDialog(): Record<string, unknown> {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(AGENT_DIALOG_STORAGE_KEY) ?? 'null');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The harness the dialog last started, or null (nothing stored, unreadable, or an id this build does not know). */
export function lastUsedHarness(): HarnessId | null {
  const harness = storedDialog()['harness'];
  return typeof harness === 'string' && (HARNESS_IDS as readonly string[]).includes(harness) ? (harness as HarnessId) : null;
}

function rememberHarness(harness: HarnessId): void {
  try {
    window.localStorage.setItem(AGENT_DIALOG_STORAGE_KEY, JSON.stringify({ ...storedDialog(), harness }));
  } catch {
    // Storage that cannot be written only costs the preselection.
  }
}

/** The Select value that stands for "the default" (never a real model, effort or approval id). */
const DEFAULT_CHOICE = 'cockpit:default';
/** The Approval value of an earlier Claude or Codex session that stands for "the level it last had" (never an approval id). */
const SESSION_APPROVAL = 'cockpit:session';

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
    case 'grok':
      return true;
    default:
      return unknownHarness(harness);
  }
}

/** Whether a harness's earlier sessions are read only for a directory approved for it (main refuses otherwise). */
function listNeedsConsent(harness: HarnessId): boolean {
  return harness === 'pi' || harness === 'agy' || harness === 'grok';
}

const NO_FOLDERS: readonly HostFolder[] = Object.freeze([]);

export const GROK_TERMINAL_LINE =
  "Open in terminal runs Grok's own terminal UI instead: model, approvals and effort are set inside it, and the cockpit passes only the folder and the session to continue. A conversation open in one of the two is not opened in the other.";
/** What the Approval cell says for grok: the one level its native session runs at. */
export const GROK_APPROVAL_LINE = 'Ask (Grok asks before it edits or runs a command)';
/**
 * Said under it, as the pane's own Permissions note does: Ask is what the cockpit sets, not a promise about grok's
 * own rules. (Under the options and not in the cell, which is a third of the dialog wide.)
 */
export const GROK_APPROVAL_NOTE =
  "Grok's own permission rules on the host can allow an action before it asks. The session is stopped if an open tab sees one run.";

/** A control the user types text into (the folder field, a filter): never a radio, a checkbox or a button. */
function isTextEntry(target: EventTarget): boolean {
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLInputElement) return !['radio', 'checkbox', 'button', 'submit', 'reset'].includes(target.type);
  return target instanceof HTMLElement && target.isContentEditable === true;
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
 * The New agent dialog (see the file comment). Main starts the session host detached; the new session's agent id
 * is handed to `onCreated` (a new agent tab).
 */
export function AgentLauncher({
  projectId,
  onCreated,
  shownSessions = {},
  onShow,
  controlled,
  initialDirectory,
  onOpenInTerminal,
  onOpenInTerminalOnHost,
  tabFolder = null,
  projectFolders = NO_FOLDERS,
  hosts,
  initialHost = null,
  initialHarness = null,
  onWait,
  onWaitInTerminal,
}: {
  /**
   * The hosts a session can start on: the listed hosts, each with its state (the project folder's host is one of
   * them). Absent: only the project folder's host is offered.
   */
  hosts?: readonly HostChoice[];
  /** The host the dialog opens on (the active tab's); default: the project folder's. */
  initialHost?: string | null;
  /** The harness the dialog opens on ("New <harness> in…"); default: the one used last. */
  initialHarness?: HarnessId | null;
  /**
   * Start on a host that is not connected: the caller opens a tab that waits for it (the folder is checked and the
   * approval asked in that tab once the host is connected). Absent: a host that is down is asked like any other
   * (the start fails with main's reason).
   */
  onWait?: (harness: HarnessId, hostId: string, cwd: string) => void;
  /**
   * "Open in terminal" on a host that is not connected: the caller opens a tab that waits for it in the same way
   * (connects that presence only; then the folder check, the approval in the tab, and main's harness gate), which
   * then opens the harness's own terminal UI in a terminal tab there. Absent: the button is shown disabled, with why.
   */
  onWaitInTerminal?: (harness: HarnessId, hostId: string, cwd: string) => void;
  /** The active tab's host and folder (the first quick pick), or null. */
  tabFolder?: HostFolder | null;
  /** The folders the project uses, on any host (quick picks). */
  projectFolders?: readonly HostFolder[];
  /**
   * The session picker's terminal path: run the chosen session (or a new one) as the harness TUI in a terminal tab
   * instead of the native view. Given only where the project folder's terminal backend can run a harness window.
   */
  onOpenInTerminal?: (harness: HarnessId, cwd: string, sessionId: string | null, title: string) => Promise<void>;
  /** The same on another connected host than the project folder's (main checks that host at the create). */
  onOpenInTerminalOnHost?: (harness: HarnessId, hostId: string, cwd: string, sessionId: string | null, title: string) => Promise<void>;
  /** Directory the dialog opens on (the launching tab's); default: the active worktree or project root. */
  initialDirectory?: string | null;
  projectId: string;
  /** Dialog-only: the caller (the strip's `+` menu) opens it, so no trigger button renders. */
  controlled?: { open: boolean; onOpenChange: (open: boolean) => void };
  /**
   * A session was started: its agent id, the tab title, the harness, its folder, and the host it runs on when that
   * is not the project folder's.
   */
  onCreated: (agentId: string, title: string, harness: HarnessId, cwd: string, hostId?: string) => void;
  /** Harness session id -> id of the strip tab that holds it (a native agent tab or a terminal running the harness). */
  shownSessions?: Readonly<Record<string, string>>;
  /** Activate the tab (a `shownSessions` value) that already holds a listed session. */
  onShow?: (tabId: string) => void;
}): JSX.Element | null {
  const project = useProjectsStore((s) => s.projects?.find((p) => p.id === projectId));
  // What the project's panels show: the directory a new agent starts in by default.
  const activeWorktree = useShownWorktree(projectId).activeWorktree;
  const [openState, setOpenState] = useState(false);
  const open = controlled ? controlled.open : openState;
  const setOpen = controlled ? controlled.onOpenChange : setOpenState;
  const [dir, setDir] = useState('');
  /** The folder as typed, without a trailing slash (what is checked, listed and started in); '' while empty. */
  const folder = dir.trim() === '' ? '' : trimFolder(dir);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [harness, setHarnessState] = useState<HarnessId>(() => lastUsedHarness() ?? 'claude');
  /**
   * The approval chosen for the session; null: none chosen (a new session: the Preferences default; an earlier Claude
   * or Codex session: the level main recorded for it).
   */
  const [approval, setApproval] = useState<string | null>(null);
  /** The user confirmed the chosen approval, which is dangerous and not the default. */
  const [approvalConfirmed, setApprovalConfirmed] = useState(false);
  /** The model and effort chosen; null: the harness's own. */
  const [model, setModel] = useState<string | null>(null);
  const [effort, setEffort] = useState<string | null>(null);
  /** What the harness reported on this host in this run, stored WITH the harness it was asked about. */
  const [reported, setReported] = useState<{ harness: HarnessId; choices: AgentStartChoices; namespace?: string } | null>(null);
  /** A different harness starts from its own defaults: nothing chosen for the last one carries over. */
  const setHarness = (next: HarnessId | ((cur: HarnessId) => HarnessId)): void => {
    setHarnessState((cur) => {
      const chosen = typeof next === 'function' ? next(cur) : next;
      if (chosen !== cur) {
        setApproval(null);
        setApprovalConfirmed(false);
        setModel(null);
        setEffort(null);
      }
      return chosen;
    });
  };
  const [availability, setAvailability] = useState<AgentAvailability | null>(null);
  /** Bumped once the Claude Agent SDK was installed from here: the availability is read again. */
  const [sdkInstalls, setSdkInstalls] = useState(0);
  const usableOnHost = availability?.[harness]?.available === true;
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
  /** ↵ or Start pressed while the folder was still being checked: the start runs once the check allows it. */
  const [queued, setQueued] = useState(false);

  // ---- Host ----
  // A session runs on the project folder's host or on any other listed host the project is connected to. The host
  // chosen is named on every question the dialog asks main; main checks it against its own list and the project's
  // presence there (docs/ARCHITECTURE.md "Agents on Any Host").
  const homeHostId = useNavigationStore((st) => st.scopes[projectId]?.home?.hostId ?? null);
  const knownHostId = homeHostId ?? (project?.connection.kind === 'local' ? LOCAL_HOST_ID : null);
  const [hostSel, setHostSel] = useState<string | null>(null);
  // A project whose host main has not told yet: the start names no host (main uses the project folder's) and the
  // folder is checked at the start.
  const hostKey = (hosts && hostSel !== null && hosts.some((h) => h.hostId === hostSel) ? hostSel : null) ?? knownHostId ?? '';
  /** The chosen host when it is not the project folder's (what every call names); undefined on the project folder's. */
  const away = hostKey !== '' && knownHostId !== null && hostKey !== knownHostId ? hostKey : undefined;
  const hostName = useHostsStore((st) => st.hosts.find((h) => h.hostId === knownHostId)?.name ?? null);
  const homeState = useSessionStore((st) => st.statuses[projectId]?.state ?? null);
  const awayState = usePresenceStore((st) => (away ? (st.statuses[agentPresenceKey(projectId, away)]?.state ?? null) : null));
  const hostChoices: readonly HostChoice[] = hosts ?? [
    {
      hostId: hostKey,
      name: hostName ?? (knownHostId === LOCAL_HOST_ID ? LOCAL_HOST_NAME : project?.connection.kind === 'remote' ? project.connection.host : 'The project folder’s host'),
      state: homeState,
    },
  ];
  const chosenHostName = hostChoices.find((h) => h.hostId === hostKey)?.name ?? 'that host';
  /**
   * The chosen host is not connected and the caller takes a waiting tab: nothing can be read from it, so the dialog
   * offers the harness, the host and a typed folder, and Start opens a tab that waits. (The project folder's host
   * before main reported anything is being opened, not down.)
   */
  const waits = !!onWait && (away ? awayState !== 'connected' : homeState !== null && homeState !== 'connected');
  /**
   * The host's only grok is the older Cursor agent (main's executable rule): it runs only in a terminal tab, so Start
   * is unavailable with this sentence, no earlier session is listed and no native option is offered.
   */
  const terminalOnly = waits ? null : (availability?.[harness]?.terminalOnly ?? null);

  const profilesAvailable = typeof agentCockpit.agent.launchProfiles === 'function';
  const [registry, setRegistry] = useState<LaunchProfileRegistry | null>(null);
  const [profileOverride, setProfileOverride] = useState<string>();
  const [profileCheck, setProfileCheck] = useState<{ host: string; override?: string; selection: LaunchProfileSelection } | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [profileRefresh, setProfileRefresh] = useState(0);
  useEffect(() => {
    setProfileOverride(undefined);
  }, [open, projectId]);
  useEffect(() => {
    if (!open || !profilesAvailable) return;
    let current = true;
    setRegistry(null);
    setProfileCheck(null);
    setProfileError(null);
    agentCockpit.agent.launchProfiles().then(
      (result) => { if (current) setRegistry(result); },
      (err: unknown) => { if (current) setProfileError(ipcErrorText(err)); },
    );
    return () => { current = false; };
  }, [open, projectId, profilesAvailable, profileRefresh]);
  const hasProfiles = (registry?.profiles.length ?? 0) > 0;
  useEffect(() => {
    if (!open || !hasProfiles) return;
    let current = true;
    setProfileCheck(null);
    setProfileError(null);
    agentCockpit.agent.previewLaunchProfile(projectId, away, profileOverride).then(
      (expected) => {
        if (current) setProfileCheck({ host: hostKey, override: profileOverride, selection: { override: profileOverride, expected } });
      },
      (err: unknown) => { if (current && !waits) setProfileError(ipcErrorText(err)); },
    );
    return () => { current = false; };
  }, [open, projectId, hasProfiles, waits, hostKey, away, profileOverride, profileRefresh]);
  const selection = profileCheck?.host === hostKey && profileCheck.override === profileOverride ? profileCheck.selection : undefined;
  const expectedProfile = selection?.expected;
  const named = expectedProfile != null;
  const profileHarness = supportsNamedLaunchProfile(harness) ? harness : null;
  const profileAccountReady = expectedProfile ? namedProfileAccountReady(expectedProfile, harness) : undefined;
  const usable = waits || (named ? profileAccountReady === true : usableOnHost);
  const namespace = expectedProfile?.namespace;
  const profileBlocked = profilesAvailable && (registry === null || (hasProfiles && (!selection || (named && !profileHarness))));
  // The ordinary tab map can contain the same harness ID from another launch home.
  const ordinaryTabs = named ? {} : shownSessions;

  useEffect(() => {
    if (!open) return;
    let live = true;
    setAvailability(null);
    if (waits) return;
    (away ? agentCockpit.agent.availability(projectId, away) : agentCockpit.agent.availability(projectId)).then(
      (found) => {
        if (!live) return;
        setAvailability(found);
        if (!found.grok?.pending) return;
        // A remote host's grok is asked for on its own, so it never holds up the others.
        const answered = (grok: AgentAvailability['grok']): void => {
          if (!live) return;
          setAvailability({ ...found, grok });
        };
        agentCockpit.agent.availability(projectId, away, true).then(
          (full) => answered(full.grok),
          (err: unknown) => answered({ available: false, reason: ipcErrorText(err) }),
        );
      },
      (err: unknown) => {
        if (live) setError(ipcErrorText(err));
      },
    );
    return () => {
      live = false;
    };
  }, [open, projectId, away, waits, sdkInstalls]);

  useEffect(() => {
    if (!open || waits || !availability || (profilesAvailable && (registry === null || (hasProfiles && !selection)))) return;
    setHarness((cur) => {
      if (expectedProfile) {
        return supportsNamedLaunchProfile(cur) ? cur : HARNESS_IDS.find((id) => namedProfileAccountReady(expectedProfile, id)) ?? 'claude';
      }
      return availability[cur]?.available || availability[cur]?.pending ? cur : (HARNESS_IDS.find((id) => availability[id]?.available) ?? cur);
    });
  }, [open, waits, availability, profilesAvailable, registry, hasProfiles, selection, expectedProfile]);

  const remote = away ? away !== LOCAL_HOST_ID : project?.connection.kind === 'remote';
  const canListArchives = !(named && harness === 'claude') && offersArchivedList(harness, remote);
  const archivedView = showArchived && canListArchives;

  /**
   * Main's answer, stored WITH the (harness, directory) it was asked about. `consented` is derived
   * by comparing them to the current choice at render and at Start, so an answer for an earlier
   * harness/directory is never read as the current one, not even for the frame before the next ask.
   */
  const [checked, setChecked] = useState<{ harness: HarnessId; dir: string; host: string; consented: boolean } | null>(null);
  const [consentRevision, setConsentRevision] = useState(0);
  const consentFor = (h: HarnessId, d: string): boolean | null =>
    checked && checked.harness === h && checked.dir === d && checked.host === hostKey ? checked.consented : null;
  const consented = consentFor(harness, folder);
  /** Pi's sessions are read from its own files, so they are listed only for a directory already approved for Pi. */
  const listAllowed = !listNeedsConsent(harness) || consented === true;

  // Prior sessions (any origin) for the chosen directory; typing waits a moment before it asks.
  useEffect(() => {
    setResume(null);
    setSessions(null);
    setListError(null);
    const chosen = folder;
    if (!open || waits || profileBlocked || !usable || terminalOnly !== null || !chosen || !chosen.startsWith('/') || !offersSessionList(harness) || !listAllowed) return;
    let live = true;
    const timer = setTimeout(() => {
      (archivedView || away || selection
        ? agentCockpit.agent.listSessions(projectId, harness, chosen, { ...(archivedView ? { archived: true } : {}), ...(away ? { hostId: away } : {}), ...(selection ? { launchProfile: selection } : {}) })
        : agentCockpit.agent.listSessions(projectId, harness, chosen)
      ).then(
        (found) => {
          if (live) setSessions(found);
        },
        (err: unknown) => {
          if (!live) return;
          setSessions([]);
          // An older host's helper cannot list the archived sessions (or agy's), and grok's list may be unreadable:
          // say so rather than show an empty list.
          if (named || archivedView || harness === 'agy') setListError(ipcErrorText(err));
          else if (harness === 'grok') setListError(`Could not list grok's earlier sessions: ${ipcErrorText(err)}`);
        },
      );
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [open, waits, usable, terminalOnly, projectId, away, harness, folder, listAllowed, archivedView, listVersion, profileBlocked, selection, named]);

  /** Why main offers no action on any row (what holds sessions could not be read); the same on every row. */
  const actionsUnavailable = (sessions ?? []).find((s) => s.actionsUnavailable)?.actionsUnavailable ?? null;

  /** Archive or unarchive at once; a delete is confirmed by main in its own dialog that names the session. */
  const act = (session: AgentSessionInfo, action: AgentSessionAction): void => {
    const chosen = folder;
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
        ...(away ? { hostId: away } : {}),
        ...(selection ? { launchProfile: selection } : {}),
      })
      .then((r) => {
        if (!r.cancelled) setListVersion((n) => n + 1);
      })
      .catch((err: unknown) => setActionError(ipcErrorText(err)))
      .finally(() => setActing(false));
  };

  useEffect(() => {
    const chosen = folder;
    // A host that is down cannot say: the approval is asked in the tab once it is connected.
    if (!open || !chosen || waits) return;
    let live = true;
    const host = hostKey;
    const timer = setTimeout(() => {
      (away ? agentCockpit.agent.consentCheck(harness, chosen, projectId, away) : agentCockpit.agent.consentCheck(harness, chosen, projectId)).then(
        (r) => {
          if (live) setChecked({ harness, dir: chosen, host, consented: r.consented });
        },
        () => {
          if (live) setChecked({ harness, dir: chosen, host, consented: false });
        },
      );
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [open, harness, folder, projectId, away, hostKey, waits, consentRevision]);

  // The directory the project is rooted at, on whichever host it runs.
  const rootPath = project ? (project.connection.kind === 'local' ? project.connection.rootPath : project.connection.remotePath) : null;
  const defaultDir = initialDirectory || (activeWorktree ?? rootPath ?? '');
  useEffect(() => {
    if (open) {
      setDir(defaultDir);
      setError(null);
      setActionError(null);
      setShowArchived(false);
      setQueued(false);
    }
  }, [open, defaultDir]);
  // Each opening starts on the host it was opened for (the active tab's).
  useEffect(() => {
    if (open) setHostSel(initialHost);
  }, [open, initialHost]);
  // Each opening starts from the harness used last (or the one it was opened for) and from that harness's own defaults.
  useEffect(() => {
    if (!open) return;
    const last = initialHarness ?? lastUsedHarness();
    if (last) setHarnessState(last);
    setApproval(null);
    setApprovalConfirmed(false);
    setModel(null);
    setEffort(null);
  }, [open, initialHarness]);

  const folderCheck = useFolderCheck(open, projectId, { hostId: hostKey, path: dir });
  const folderOk = folderUsable(folderCheck);
  const fieldRef = useRef<HTMLInputElement | null>(null);
  const listOpenRef = useRef(false);

  // ---- Model, approval and effort ----
  const defaults = useSettingsStore((st) => st.settings.agentPermissions);
  useEffect(() => {
    if (!open) return;
    let live = true;
    if (waits || profileBlocked) {
      setReported({ harness, choices: NO_START_CHOICES });
      return;
    }
    Promise.resolve()
      .then(() => (selection ? agentCockpit.agent.startChoices(projectId, harness, away, selection)
        : away ? agentCockpit.agent.startChoices(projectId, harness, away) : agentCockpit.agent.startChoices(projectId, harness)))
      .then(
        (choices) => {
          if (live) setReported({ harness, choices, ...(namespace ? { namespace } : {}) });
        },
        () => {
          if (live) setReported({ harness, choices: NO_START_CHOICES });
        },
      );
    return () => {
      live = false;
    };
  }, [open, projectId, harness, away, waits, selection, namespace, profileBlocked]);
  const choices = reported?.harness === harness && reported.namespace === namespace ? reported.choices : NO_START_CHOICES;
  const approvals = approvalChoicesFor(harness);
  const defaultApproval = defaultApprovalOf(harness, defaults);
  // An earlier Antigravity session resumes at Ask whatever was chosen; Pi has no approval step.
  const approvalFixed = harness === 'agy' && resume !== null;
  // An earlier Claude or Codex session resumes at the level it last had unless one is chosen here: main reads its own
  // record of the session (nothing about that level is sent or known here). There a chosen default is a choice too.
  const sessionKeeps = resume !== null && resumeKeepsApproval(harness);
  const chosenApproval = approvalFixed
    ? null
    : approval !== null && (approvals.some((c) => c.id === approval) || (sessionKeeps && approval === defaultApproval))
      ? approval
      : null;
  // The Preferences default needs no confirm, named or not (main's rule).
  const dangerous =
    chosenApproval !== null && chosenApproval !== defaultApproval && approvals.find((c) => c.id === chosenApproval)?.dangerous === true;
  const needsConfirm = dangerous && !approvalConfirmed;
  const optionGroup = useId();
  const startRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!queued || folderCheck?.state === 'checking') return;
    setQueued(false);
    // As a press of Start once the folder is known: the approval text was on screen when ↵ was pressed (it shows
    // until main says the folder is approved), so an unapproved folder is recorded then, exactly as Start does.
    if (folderOk) startRef.current();
  }, [queued, folderCheck?.state, folderOk]);

  if (!rootPath) return null;

  const blocked = profileBlocked || (waits
    ? busy || !folder || !folderOk
    : busy || acting || !folder || !usable || terminalOnly !== null || !folderOk || needsConfirm || (resume !== null && !!ordinaryTabs[resume]));

  /** Record the approval of `chosen` for the harness on the chosen host (the disclosure was on screen). */
  const recordConsent = (chosen: string): Promise<void> =>
    (away ? agentCockpit.agent.consentRecord(harness, chosen, projectId, away) : agentCockpit.agent.consentRecord(harness, chosen, projectId)).then(
      () => undefined,
    );

  const approveForListing = (): void => {
    if (acting || busy || !folderOk || consented !== false) return;
    setActing(true);
    setActionError(null);
    void recordConsent(folder)
      .then(() => setConsentRevision((revision) => revision + 1))
      .catch((err: unknown) => setActionError(ipcErrorText(err)))
      .finally(() => setActing(false));
  };

  const grok = harness === 'grok';
  /** The harness terminal view opens in the project folder's own terminal body. */
  // The path of the chosen host: the project folder's terminal body, or a window main creates on another host.
  const openPath = away
    ? onOpenInTerminalOnHost && ((h: HarnessId, cwd: string, id: string | null, title: string) => onOpenInTerminalOnHost(h, away, cwd, id, title))
    : onOpenInTerminal;
  const canOpenInTerminal = !!openPath && !waits && !named && !profileBlocked && harnessHasTerminalView(harness);
  /** A host that is down: the terminal tab waits for it, as Start's tab does; with no caller to wait, disabled with why. */
  const hostDown = waits && harnessHasTerminalView(harness);
  const waitsInTerminal = hostDown && !!onWaitInTerminal && !named && !profileBlocked;
  const downReason = `${chosenHostName} is not connected: connect it first`;
  const heldTab = resume !== null ? ordinaryTabs[resume] : undefined;

  /** The tab's name for an earlier session. A grok session with no title is listed by its id: its tab is named for the harness. */
  const titleOf = (earlier: AgentSessionInfo | undefined): string =>
    earlier && !(grok && earlier.title === earlier.id) ? earlier.title : HARNESS_LABELS[harness];

  const start = (): void => {
    const chosen = folder;
    if (!chosen || busy || acting || !usable) return;
    // ↵ right after the dialog opened: wait for the checks instead of dropping the key.
    if (folderCheck?.state === 'checking') {
      setQueued(true);
      return;
    }
    if (blocked) return;
    if (waits) {
      // Nothing is asked of a host that is down: the tab opens and waits for it.
      rememberHarness(harness);
      setOpen(false);
      onWait?.(harness, hostKey, chosen);
      return;
    }
    setBusy(true);
    setError(null);
    const earlier = resume ? sessions?.find((s) => s.id === resume) : undefined;
    const title = titleOf(earlier);
    const request: AgentStartRequest = {
      projectId,
      // The host is named whenever it is known; main refuses one it does not list or the project is not connected to.
      ...(hostKey !== '' ? { hostId: hostKey } : {}),
      cwd: chosen,
      harness,
      ...(selection ? { launchProfile: selection } : {}),
      ...(resume ? { resume } : {}),
      title,
      // Only what differs from the defaults is named: a start that names nothing is the start it always was. For an
      // earlier Claude or Codex session a chosen default is named too: it is chosen over the session's own level.
      ...(chosenApproval !== null && (sessionKeeps || chosenApproval !== defaultApproval)
        ? { approval: chosenApproval, ...(dangerous ? { approvalConfirmed: true } : {}) }
        : {}),
      ...(model !== null && choices.models.some((m) => m.id === model) ? { model } : {}),
      ...(effort !== null && choices.efforts.some((e) => e.id === effort) ? { effort } : {}),
    };
    // The disclosure was on screen for an unapproved directory: pressing Start records the approval.
    (consentFor(harness, chosen) === true ? Promise.resolve() : recordConsent(chosen))
      .then(() => agentCockpit.agent.startSession(request))
      .then((started) => {
        rememberHarness(harness);
        setOpen(false);
        if (away) onCreated(started.agentId, title, harness, chosen, away);
        else onCreated(started.agentId, title, harness, chosen);
        if (started.unapplied?.length) {
          const kept = started.unapplied.join(' and ');
          showToast(
            started.attached
              ? {
                  tone: 'error',
                  message: `This session was already running: it keeps its own ${kept}.`,
                  detail: 'Nothing was started. Change it in the pane.',
                }
              : {
                  tone: 'error',
                  message: `${HARNESS_LABELS[harness]} started with its own ${kept}.`,
                  detail: 'The session did not take the one chosen in time. Pick it in the pane.',
                },
          );
        }
      })
      .catch((err: unknown) => {
        if (isConsentRequired(err)) setChecked({ harness, dir: chosen, host: hostKey, consented: false });
        const message = ipcErrorText(err);
        if (message.includes(LAUNCH_PROFILE_CHANGED)) setProfileRefresh((value) => value + 1);
        setError(message);
      })
      .finally(() => setBusy(false));
  };
  startRef.current = start;

  /** The terminal path of the same choice: approval is recorded as for Start, then main gates the window again. */
  const openInTerminal = (): void => {
    const chosen = folder;
    if (waitsInTerminal) {
      // Nothing is asked of a host that is down: the tab opens, connects it and waits (no earlier session is listed).
      if (!chosen || busy || !folderOk) return;
      if (grok) rememberHarness(harness);
      setOpen(false);
      onWaitInTerminal?.(harness, hostKey, chosen);
      return;
    }
    // Its button is disabled while busy or while an earlier-session action runs.
    if (!chosen || busy || !usable || !folderOk || !openPath || !canOpenInTerminal) return;
    if (grok && (acting || !!heldTab)) return;
    setBusy(true);
    setError(null);
    const earlier = resume ? sessions?.find((s) => s.id === resume) : undefined;
    const title = titleOf(earlier);
    (consentFor(harness, chosen) === true ? Promise.resolve() : recordConsent(chosen))
      .then(() => openPath(harness, chosen, resume, title))
      .then(() => {
        // A grok terminal is a session of its own (never a view of a native one), so grok is the harness used last.
        if (grok) rememberHarness(harness);
        setOpen(false);
      })
      .catch((err: unknown) => {
        if (isConsentRequired(err)) setChecked({ harness, dir: chosen, host: hostKey, consented: false });
        setError(ipcErrorText(err));
      })
      .finally(() => setBusy(false));
  };

  const isMac = isMacPlatform();
  const label = HARNESS_LABELS[harness];
  // The Preferences default is one of the choices, marked; a stored Codex pair that is no preset is listed as itself.
  const defaultLabel = defaultApprovalLabel(harness, defaults);
  const approvalOptions = [
    ...(sessionKeeps ? [{ value: SESSION_APPROVAL, label: 'As this session had it' }] : []),
    ...(defaultApproval !== null && !approvals.some((c) => c.id === defaultApproval)
      ? [{ value: defaultApproval, label: `${defaultLabel ?? defaultApproval} (default)` }]
      : []),
    ...approvals.map((c) => ({ value: c.id, label: c.id === defaultApproval ? `${c.label} (default)` : c.label })),
  ];
  const shownApproval = chosenApproval ?? (sessionKeeps ? SESSION_APPROVAL : defaultApproval);
  const approvalChoice = approvals.find((c) => c.id === shownApproval);
  const modelOptions = [{ value: DEFAULT_CHOICE, label: 'Default' }, ...choices.models.map((m) => ({ value: m.id, label: m.label }))];
  const effortOptions = [{ value: DEFAULT_CHOICE, label: 'Default' }, ...choices.efforts.map((e) => ({ value: e.id, label: e.label }))];
  /** Why "Open in terminal" cannot be offered for grok here, or null. */
  const grokBlocked =
    !grok || named || canOpenInTerminal || waitsInTerminal
      ? null
      : waits
        ? `${downReason}.`
        : 'This project cannot run a harness in a terminal tab.';
  const startTitle = terminalOnly
    ? terminalOnly
    : heldTab
    ? 'This session is already open in a tab: show it instead'
    : needsConfirm
      ? 'Confirm the approval below first'
      : folderCheck?.state === 'refused'
        ? folderCheck.message
        : undefined;

  const onDialogKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    const picked = harnessOfAltDigit(e.nativeEvent);
    // In a text field, a layout whose ⌥ and digit types a plain character (`@`, `#`, `|`) keeps that key.
    if (picked && !(isTextEntry(e.target) && altDigitTypesPlainText(e.nativeEvent))) {
      // Otherwise ⌥ and a digit would type a symbol on macOS: the key is the dialog's.
      e.preventDefault();
      if (waits || (named && supportsNamedLaunchProfile(picked)) || availability?.[picked]?.available) setHarness(picked);
      return;
    }
    // ↵ on a choice (a radio, a checkbox) starts, as in the folder field; a button or a list keeps its own ↵.
    if (e.key !== 'Enter' || e.defaultPrevented || e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as HTMLElement;
    if (target instanceof HTMLInputElement && (target.type === 'radio' || target.type === 'checkbox')) {
      e.preventDefault();
      start();
    }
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
        title="New agent"
        description="Starts an agent in a new tab, in the folder below, normally with your existing login. It can continue an earlier session."
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          fieldRef.current?.focus();
        }}
        onEscapeKeyDown={(e) => {
          // The folder picker's open list takes Escape first.
          if (listOpenRef.current) e.preventDefault();
        }}
        footer={
          <>
            <Button variant="default" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            {canOpenInTerminal || hostDown ? (
              <Button
                variant="default"
                disabled={
                  waitsInTerminal ? busy || !folder || !folderOk : hostDown || busy || acting || !folder || !usable || !folderOk || !!heldTab
                }
                title={
                  waitsInTerminal
                    ? `Opens a tab that connects ${chosenHostName} and then runs the harness’s own terminal UI there`
                    : hostDown
                    ? downReason
                    : heldTab
                    ? harnessSwitchesViews(harness)
                      ? 'This session is open in a tab: show it, or use that tab’s own view switch'
                      : // A grok tab has no view switch: the session stays in the view it was opened in.
                        'This session is open in a tab: show it there. It opens in a terminal only once that tab is closed'
                    : 'Run the harness’s own terminal UI in a terminal tab'
                }
                onClick={openInTerminal}
              >
                Open in terminal
              </Button>
            ) : null}
            <Button
              variant="primary"
              // While the folder is still being checked, Start is pressable: it waits for the answer.
              disabled={
                blocked &&
                !(folderCheck?.state === 'checking' && !busy && !acting && !!folder && usable && terminalOnly === null && !needsConfirm && !heldTab)
              }
              title={startTitle}
              onClick={start}
            >
              {busy ? 'Starting…' : resume && !waits ? 'Resume' : 'Start'}
            </Button>
          </>
        }
      >
        {/* Keys of the controls inside bubble here: Alt+digit chooses the agent, ↵ on a choice starts. */}
        <div className="flex flex-col gap-[12px] text-[12px]" data-agent-dialog onKeyDown={onDialogKeyDown}>
          <fieldset>
            <legend className="mb-[4px] text-[12px] font-medium text-fg">Agent</legend>
            <div className="flex flex-wrap gap-[6px]">
              {HARNESS_IDS.map((id, index) => {
                const namedHarness = expectedProfile && supportsNamedLaunchProfile(id);
                const readiness = expectedProfile ? namedProfileAccountReady(expectedProfile, id) : undefined;
                const found = namedHarness
                  ? { available: readiness === true, reason: readiness === false ? 'signed out in this launch profile' : 'profile account unavailable' }
                  : availability?.[id];
                const reasonId = `${optionGroup}-why-${id}`;
                return (
                  <label
                    key={id}
                    data-agent-harness={id}
                    className={cn(
                      'inline-flex min-h-[28px] items-center gap-[6px] rounded border border-control-edge px-[8px]',
                      'has-[:checked]:border-accent has-[:checked]:bg-accent/10 has-[:checked]:text-fg-strong',
                      'has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus',
                      found && !found.available ? 'text-dim' : 'cursor-pointer',
                    )}
                  >
                    <input
                      type="radio"
                      name={`${optionGroup}-harness`}
                      aria-label={HARNESS_LABELS[id]}
                      aria-keyshortcuts={`Alt+${index + 1}`}
                      {...(found && !found.available ? { 'aria-describedby': reasonId } : {})}
                      checked={harness === id}
                      disabled={!waits && !namedHarness && !found?.available}
                      onChange={() => setHarness(id)}
                    />
                    <span aria-hidden="true">{HARNESS_LABELS[id]}</span>
                    <kbd aria-hidden="true" className="font-mono text-[11px] text-dim">
                      {altDigitLabel(index, isMac)}
                    </kbd>
                    {found && !found.available ? (
                      <span id={reasonId} className="text-dim">
                        ({found.reason ?? 'not available'})
                      </span>
                    ) : null}
                  </label>
                );
              })}
              {!availability && !error && !waits ? <span className="self-center text-dim">checking…</span> : null}
            </div>
            {/* Claude needs Anthropic's SDK in the app's profile: Install (or Retry) asks in main's own dialog. */}
            {availability?.claude?.sdk && !waits ? (
              <div className="mt-[6px] flex flex-wrap items-center gap-[8px] text-dim" data-claude-sdk-launcher>
                <span>{claudeSdkStateText(availability.claude.sdk)}</span>
                <ClaudeSdkAction state={availability.claude.sdk} onInstalled={() => setSdkInstalls((n) => n + 1)} />
              </div>
            ) : null}
          </fieldset>

          <HostFolderControl
            value={{ hostId: hostKey, path: dir }}
            onChange={(next) => {
              setDir(next.path);
              if (next.hostId !== hostKey) {
                // Another host: nothing chosen for the last one carries over (its sessions, models and approvals are its own).
                setHostSel(next.hostId);
                setResume(null);
                setApproval(null);
                setApprovalConfirmed(false);
                setModel(null);
                setEffort(null);
              }
              setQueued(false);
            }}
            hosts={hostChoices}
            tabFolder={tabFolder}
            projectFolders={projectFolders}
            check={folderCheck}
            onSubmit={start}
            listOpenRef={listOpenRef}
            inputRef={fieldRef}
            inputId="agent-dir"
            disabled={busy}
          />

          {hasProfiles ? (
            <div className="flex flex-col gap-[4px]" data-agent-launch-profile>
              <span className="font-medium text-fg">Launch profile</span>
              <Select
                aria-label="Launch profile"
                value={profileOverride ?? DEFAULT_CHOICE}
                onValueChange={(value) => {
                  setProfileOverride(value === DEFAULT_CHOICE ? undefined : value);
                  setProfileError(null);
                  setResume(null);
                  setSessions(null);
                  setQueued(false);
                  setApproval(null);
                  setApprovalConfirmed(false);
                  setModel(null);
                  setEffort(null);
                }}
                options={[{ value: DEFAULT_CHOICE, label: 'Project default' }, ...(registry?.profiles ?? []).map(({ key, label }) => ({ value: key, label }))]}
              />
              {selection?.expected ? (
                <span className="text-dim">
                  {registry?.profiles.find(({ key }) => key === selection.expected?.key)?.label ?? selection.expected.key} on {chosenHostName}.
                </span>
              ) : selection ? <span className="text-dim">Using the harness’s usual configuration on {chosenHostName}.</span>
                : !profileError && !waits ? <span role="status" className="text-dim">Checking launch profile…</span> : null}
              {open && profileHarness && selection?.expected && !waits &&
              (profileHarness === 'codex' ? selection.expected.codexHasChatGPT !== true : profileAccountReady !== true) ? (
                <LaunchProfileSignIn
                  key={`${projectId}:${hostKey}:${selection.expected.namespace}:${selection.expected.generation}:${profileHarness}`}
                  harness={profileHarness}
                  projectId={projectId}
                  hostId={away}
                  hostName={chosenHostName}
                  selection={selection}
                  onSignedIn={() => setProfileRefresh((value) => value + 1)}
                />
              ) : null}
              {open && named && profileHarness && !waits && profileAccountReady === undefined ? (
                <Button size="sm" variant="ghost" onClick={() => setProfileRefresh((value) => value + 1)}>Retry account check</Button>
              ) : null}
            </div>
          ) : null}
          {profileError ? (
            <div className="flex items-center gap-[8px]" role="alert">
              <span className="text-removed">{profileError}</span>
              <Button size="sm" variant="ghost" onClick={() => setProfileRefresh((value) => value + 1)}>Retry profile check</Button>
            </div>
          ) : null}

          {waits ? (
            <div className="text-dim" data-agent-host-waits>
              {hasProfiles && !selection ? `Connect ${chosenHostName} to check and use the launch profile.` : <>{chosenHostName} is not connected, so its folders, earlier sessions, models and approvals cannot be read. The
              tab opens and waits: once {chosenHostName} is connected the folder is checked there, any approval is asked in
              the tab, and the session starts with {label}’s own model and effort
              {waitsInTerminal ? ', in its own pane (Start) or in a terminal there (Open in terminal)' : ''}.</>}
            </div>
          ) : null}
          {terminalOnly !== null ? (
            <div className="text-dim" data-agent-terminal-only-list>
              {CURSOR_AGENT_NO_LIST}
            </div>
          ) : null}
          {!waits && !profileBlocked && terminalOnly === null && offersSessionList(harness) ? (
            <fieldset data-agent-sessions>
              <legend className="mb-[4px] text-[12px] font-medium text-fg">Session</legend>
              <div className="flex items-center gap-1">
                <label className="flex flex-1 items-center gap-1">
                  <input type="radio" name={`${optionGroup}-session`} checked={resume === null} onChange={() => setResume(null)} />
                  New session
                </label>
                {canListArchives && listAllowed ? (
                  <Button size="sm" variant="ghost" aria-pressed={showArchived} onClick={() => setShowArchived((v) => !v)}>
                    {showArchived ? 'Show sessions' : 'Show archived'}
                  </Button>
                ) : null}
              </div>
              {!listAllowed && consented === false && folder ? (
                <div className="mt-1 flex flex-wrap items-center gap-2 text-dim">
                  <span>Earlier {label} sessions are listed once this directory is approved for {label}.</span>
                  {harness === 'agy' && usable ? (
                    <Button size="sm" disabled={!folderOk || busy || acting} aria-describedby={`${optionGroup}-folder-consent`} onClick={approveForListing}>
                      Approve folder and list sessions
                    </Button>
                  ) : null}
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
                        name={`${optionGroup}-session`}
                        checked={resume === s.id}
                        onChange={() => setResume(s.id)}
                      />
                    )}
                    <span className="min-w-0 flex-1 truncate" title={s.title}>
                      {s.title}
                    </span>
                    {s.fromCockpit ? <span className="rounded border border-edge px-1 text-dim">cockpit</span> : null}
                    {ordinaryTabs[s.id] && onShow ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        title="This session is open in a tab: show it"
                        onClick={(e) => {
                          e.preventDefault();
                          setOpen(false);
                          onShow(ordinaryTabs[s.id]!);
                        }}
                      >
                        Show
                      </Button>
                    ) : null}
                    {s.branch ? <span className="font-mono text-dim">{s.branch}</span> : null}
                    <span className="shrink-0 text-dim">{ago(s.updatedAt, Date.now())}</span>
                    <EarlierSessionActions
                      session={s}
                      held={!!ordinaryTabs[s.id]}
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

          {waits || terminalOnly !== null ? null : (
          <div className="grid grid-cols-3 gap-[10px]" data-agent-options>
            <div className="flex min-w-0 flex-col gap-[4px]">
              <span className="text-[12px] font-medium text-fg">Model</span>
              <Select
                aria-label="Model"
                value={model !== null && choices.models.some((m) => m.id === model) ? model : DEFAULT_CHOICE}
                onValueChange={(v) => setModel(v === DEFAULT_CHOICE ? null : v)}
                options={modelOptions}
              />
            </div>
            <div className="flex min-w-0 flex-col gap-[4px]">
              <span className="text-[12px] font-medium text-fg">Approval</span>
              {grok ? (
                <span className="flex min-h-[28px] items-center text-dim" data-agent-approval-fixed>
                  {GROK_APPROVAL_LINE}
                </span>
              ) : approvals.length === 0 ? (
                <span className="flex min-h-[28px] items-center text-dim" data-agent-approval-fixed>
                  {label} has no approval step
                </span>
              ) : approvalFixed ? (
                <span className="flex min-h-[28px] items-center text-dim" data-agent-approval-fixed>
                  Ask (an earlier session resumes at Ask)
                </span>
              ) : (
                <Select
                  aria-label="Approval"
                  value={shownApproval ?? ''}
                  onValueChange={(v) => {
                    setApproval(v === SESSION_APPROVAL || (!sessionKeeps && v === defaultApproval) ? null : v);
                    setApprovalConfirmed(false);
                  }}
                  options={approvalOptions}
                />
              )}
            </div>
            <div className="flex min-w-0 flex-col gap-[4px]">
              <span className="text-[12px] font-medium text-fg">{harness === 'pi' || harness === 'agy' ? 'Thinking' : 'Effort'}</span>
              <Select
                aria-label={harness === 'pi' || harness === 'agy' ? 'Thinking' : 'Effort'}
                value={effort !== null && choices.efforts.some((e) => e.id === effort) ? effort : DEFAULT_CHOICE}
                onValueChange={(v) => setEffort(v === DEFAULT_CHOICE ? null : v)}
                options={effortOptions}
              />
            </div>
          </div>
          )}
          {!waits && terminalOnly === null && choices.models.length === 0 && choices.efforts.length === 0 ? (
            <div className="-mt-[6px] text-dim" data-agent-options-note>
              The session starts with {label}’s own model and effort. A specific one is offered here once a {label} session
              has run on this host; until then, pick it in the pane.
            </div>
          ) : null}
          {grok && !waits && terminalOnly === null ? (
            <div className="-mt-[6px] text-dim" data-agent-grok-approval-note>
              {GROK_APPROVAL_NOTE}
            </div>
          ) : null}
          {grok ? (
            <div className="-mt-[6px] text-dim" data-agent-grok-note>
              {terminalOnly !== null ? (
                <div className="mb-[4px] text-warn" data-agent-terminal-only>
                  {terminalOnly}
                </div>
              ) : null}
              {!named ? <div>{GROK_TERMINAL_LINE}</div> : null}
              {grokBlocked ? <div className="mt-[4px] text-warn">{grokBlocked}</div> : null}
            </div>
          ) : null}
          {sessionKeeps && chosenApproval === null ? (
            <div className="-mt-[6px] text-dim" data-agent-approval-session-note>
              Resumes at the approval this session last had. A level that runs tools without asking is not restored unless
              it is the default: the session then asks first and says so. If the app has no record of the session, the
              default{defaultLabel ? ` (${defaultLabel})` : ''} is used.
            </div>
          ) : null}
          {approvalChoice && !approvalFixed && chosenApproval !== null ? (
            <div className="-mt-[6px] text-dim" data-agent-approval-note>
              {approvalChoice.description}
            </div>
          ) : null}
          {dangerous ? (
            <label className="flex items-start gap-[6px] rounded border border-warn px-[8px] py-[6px] text-warn" data-agent-approval-confirm>
              <input
                type="checkbox"
                className="mt-[2px]"
                checked={approvalConfirmed}
                onChange={(e) => setApprovalConfirmed(e.target.checked)}
              />
              <span>
                Start this session with {approvalChoice?.label ?? 'this approval'}: it runs tools without asking first. This
                applies to this session only.
              </span>
            </label>
          ) : null}

          {!waits && consented !== true && folder ? (
            <div id={`${optionGroup}-folder-consent`}><ConsentDisclosure harness={harness} /></div>
          ) : null}
          {error ? (
            <div role="alert" className="text-removed" data-agent-dialog-error>
              {withoutSdkCode(error)}
            </div>
          ) : null}
        </div>
      </Dialog>
    </>
  );
}
