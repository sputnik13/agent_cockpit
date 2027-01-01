import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { selectSubagents, type Subagent } from '@shared/agent/subagents';
import { HARNESS_LABELS, isConsentRequired, THINKING_SETTING, type AgentCommand, type AgentQueuedMessage, type HarnessId } from '@shared/agent/types';
import { configuredLimits, configuredUsage, statusSectionFor, usageShownFor } from '@shared/agent/limitItems';
import { claudeSdkStateOf, isClaudeSdkRequired, withoutSdkCode } from '@shared/agent/claudeSdk';
import { ClaudeSdkAction } from './ClaudeSdkAction';
import { agentCockpit, useProjectsStore } from '../providerClient';
import { Button, cn } from '../ui';
import { agentSlotKey, closeAgentSlot, openAgentSlot, useAgentStore, type AgentPaneSlice } from './agentStore';
import { useAgentWindowsStore } from './agentWindowsStore';
import { useHostName } from '../presence/PresenceHostChip';
import { Composer, READING_WIDTH } from './Composer';
import { useComposerKeys } from './composerKeys/useComposerKeys';
import { usePromptHistoryStore } from './composerKeys/promptHistoryStore';
import { CheatSheet } from './composerKeys/CheatSheet';
import { SearchRow } from './composerKeys/SearchRow';
import { chordLabel } from './composerKeys/bindings';
import { useComposerKeySetStore } from './composerKeys/keySetStore';
import { useHarnessStatusStore } from './harnessStatusStore';
import { agentAwayHost } from './harnessStore';
import { UsageLimits } from './UsageLimits';
import { selectDraft, useDraftStore } from './draftStore';
import { ArrowDownIcon, CircleIcon, LockIcon, SpinGlyph } from '../ui/icons';
import { ConsentDisclosure } from './ConsentDisclosure';
import { PendingStack } from './PendingCards';
import { BackgroundRow } from './BackgroundRow';
import { QueuedMessages } from './QueuedMessages';
import { SentNowMessages } from './SentNowMessages';
import { AttachedImages } from './ImageAttachments';
import { addImageFiles, addImages, imageFilesOf } from './imageInput';
import type { AgentImage } from '@shared/agent/images';
import { GoalRow } from './GoalRow';
import { goalResumeRefusal } from '@shared/agent/goal';
import { restartBlocker, settingChangeRestarts } from '@shared/agent/restartGate';
import { ExtensionStatusRow } from './ExtensionStatusRow';
import { useHarnessSessionName } from './useHarnessSessionName';
import { parseThreadCommand, type ThreadCommand } from './threadCommands';
import { parseModelCommand } from './modelCommand';
import { parseThinkingCommand } from './thinkingCommand';
import { parseShellCommand } from './shellCommand';
import { parseCdCommand } from './cdCommand';
import { parseRestartCommand, withRestartCommand } from './restartCommand';
import { ShellConfirm } from './ShellConfirm';
import { SessionHeader, SetupPanel } from './SessionHeader';
import { SubagentsArea, type SubagentsFocusAsk } from './SubagentsArea';
import { forkSession } from './forkSession';
import { selectSubagentsArea, useSubagentsAreaStore } from './subagentsAreaStore';
import { Plan, Transcript } from './Transcript';
import { matchCommands, refusedCommand } from './commandMatch';
import { MentionList, useFileMentions } from './FileMentions';
import { useHomeWorktree, useShownWorktree } from '../worktree/worktreeStore';
import { branchForPath } from '../worktree/branchFor';
import { isModalDialogOpen } from '../terminal/keyboardScope';
import { isTabRenameFocused } from '../terminal/renameFocusGuard';
import { mayTakeFocusAutomatically } from '../globalArea/areaFocus';
import { isMacPlatform, matchSubagentsShortcut, subagentsAriaShortcut, subagentsShortcutLabel } from '../workspace/tabShortcuts';
import { AgentRenameRefused, renameAgentTab } from './renameAgentTab';
import { ipcErrorText } from '../providerClient/ipcError';

/** Why the pickers take no change while main stops and starts the session (main refuses one then too). */
/** No `/` list while a search previews its match (the list would be built from the hidden draft). */
const NO_COMMANDS: AgentCommand[] = [];
const SETTINGS_LOCKED_TEXT = 'The agent is being restarted: change this once it has started again';

/** The rail's width in a wide pane: about a third of it, within bounds. Also the conversation's inset. */
const RAIL_INSET = '@5xl:pr-[clamp(22rem,33.333%,32rem)]';
const RAIL = '@5xl:inset-y-0 @5xl:left-auto @5xl:right-0 @5xl:w-[clamp(22rem,33.333%,32rem)] @5xl:border-l @5xl:border-edge @5xl:shadow-none';

/**
 * A callback whose identity never changes and that always runs the latest `fn`: what the pane passes to the memoized
 * transcript, so a render of the pane for a keystroke does not hand it a new prop.
 */
function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  // After the commit, not during render: a render React throws away never leaves its closure here. Only events call it.
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: A) => ref.current(...args), []);
}

/** One sentence for the subagents that just ended; several within a moment are counted, not named. */
function endedSentence(ended: Subagent[]): string {
  if (ended.length === 1) {
    const s = ended[0]!;
    return `Subagent ${s.title} ${s.state === 'completed' ? 'finished' : s.state === 'failed' ? 'failed' : 'stopped'}`;
  }
  const count = (states: Subagent['state'][]): number => ended.filter((s) => states.includes(s.state)).length;
  const parts = [
    [count(['completed']), 'finished'],
    [count(['failed']), 'failed'],
    [count(['declined', 'interrupted']), 'stopped'],
  ] as const;
  return parts
    .filter(([n]) => n > 0)
    .map(([n, word], i) => (i === 0 ? `${n} subagent${n === 1 ? '' : 's'} ${word}` : `${n} ${word}`))
    .join(', ');
}

/**
 * What the pane's live region says: a subagent finishing or failing, for the session on screen only.
 * Ends within a second of each other are one sentence; progress is never announced, and neither is
 * what was already over when the view arrived.
 */
function useSubagentAnnouncement(list: Subagent[], on: boolean): string {
  const [text, setText] = useState('');
  const wasActive = useRef<Map<string, boolean> | null>(null);
  const batch = useRef<Subagent[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const prior = wasActive.current;
    wasActive.current = new Map(list.map((s) => [s.id, s.active]));
    if (!prior || !on) return;
    const ended = list.filter((s) => !s.active && prior.get(s.id) === true);
    if (ended.length === 0) return;
    batch.current.push(...ended);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      setText(endedSentence(batch.current));
      batch.current = [];
    }, 1000);
  }, [list, on]);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  return text;
}

/**
 * Chat view of one harness session: the body of one agent tab of the terminal workspace
 * (EXPERIMENTAL; local only). On the cockpit mux it may also fill an agent pane of a terminal window's split
 * (`AgentPaneLeaf`).
 * Closing the tab ends the session (`agent.close`); leaving it, a disconnect or
 * an app quit only detaches.
 *
 * All agent output is untrusted: React text nodes in pre-formatted blocks, except
 * assistant messages, which go through the sanitizing Markdown renderer.
 *
 * Layout, top to bottom: a slim header (identity, one status, setup),
 * the optional setup panel, the transcript (follows the end while the reader is
 * there), the pending approval/question cards, then either the composer (a live
 * session) or a banner saying why there is none, with its recovery actions.
 */
export function AgentPane({
  projectId,
  agentId,
  active,
  onClosed,
  twoViews,
}: {
  projectId: string;
  agentId: string;
  active: boolean;
  /** Offered only where this session can also run as the harness TUI in a terminal tab (see workspace/twoViews.ts). */
  twoViews?: { onSwitch: () => void; busy: boolean; label: string };
  /** The session was ended by closing its tab: remove the tab. */
  onClosed?: () => void;
}): JSX.Element {
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);
  /** Mirrors `stickRef` for rendering the jump-to-latest control. */
  const [atEnd, setAtEnd] = useState(true);
  /** The entries on screen when the reader left the end: what arrived since is counted on the jump pill. */
  const [leftWith, setLeftWith] = useState<ReadonlySet<string> | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const setupId = useId();
  const setupToggleRef = useRef<HTMLButtonElement | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const slice = useAgentStore((s) => s.bySlot[agentSlotKey(projectId, agentId)]);
  const launchProfileKey = useAgentWindowsStore((s) => s.facts[projectId]?.[agentId]?.launchProfile);
  const launchProfileHostId = useAgentWindowsStore((s) => s.facts[projectId]?.[agentId]?.hostId);
  const launchProfileHost = useHostName(launchProfileKey ? launchProfileHostId ?? null : null);
  const launchProfile = launchProfileKey ? { key: launchProfileKey, host: launchProfileHost } : undefined;
  // The branch of the session's directory: among the home's worktrees, else the shown location's.
  const homeWorktrees = useHomeWorktree(projectId);
  const shownWorktrees = useShownWorktree(projectId);
  const branch = branchForPath(homeWorktrees, slice?.cwd) ?? branchForPath(shownWorktrees, slice?.cwd);
  /** The remote host the session runs on; null for this computer. */
  const host = useProjectsStore((s) => {
    const connection = s.projects?.find((p) => p.id === projectId)?.connection;
    return connection?.kind === 'remote' ? connection.host : null;
  });
  // Held in a store, not here: it survives a tab switch and an unmount, and a hand-off can write to it.
  const draft = useDraftStore(selectDraft(projectId, agentId));
  const setDraft = (text: string): void => useDraftStore.getState().set(projectId, agentId, text);
  /** The host's answer to the last command from this view. */
  const [sendError, setSendError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  /** What a thread action the pane ran (`/goal`) answered; shown until the next send. */
  const [commandNote, setCommandNote] = useState<string | null>(null);
  /**
   * A typed `!command` waiting for the user's confirm (`text`: the message box as it was). Any edit of the message box
   * withdraws it, so what is confirmed is always what was typed.
   */
  const [shellAsk, setShellAsk] = useState<{ command: string; excludeFromContext: boolean; text: string } | null>(null);
  /**
   * A typed `/cd` main refused for consent (`dir`: the directory as main resolved it, `text`: what was typed, back in
   * the message box). Any edit of the message box withdraws it, as for a shell confirm.
   */
  const [cdAsk, setCdAsk] = useState<{ path: string; dir: string; text: string } | null>(null);
  /** A `/cd` in flight (the directory as typed): nothing else is sent until main answered. */
  const [moving, setMoving] = useState<string | null>(null);
  /** A goal row action in flight (one at a time: Clear and Resume are both disabled while either runs). */
  const [goalAction, setGoalAction] = useState<'clear' | 'resume' | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [forking, setForking] = useState(false);
  const [rewinding, setRewinding] = useState(false);
  /** A restart main refused for consent: the tab asks the same question a new session does. */
  const [consentAsk, setConsentAsk] = useState(false);
  /** Closing a tab whose host may be alive asks first. */
  const [confirmClose, setConfirmClose] = useState(false);
  /**
   * Images attached to the next message (docs/design/agent-pane-controls.md "Images in a prompt"): picked through
   * main, pasted or dropped. Held by the pane (its body stays mounted across tab switches); sent with the message.
   */
  const [images, setImages] = useState<AgentImage[]>([]);
  /** Queued messages whose Edit, Cancel or Send now is in flight (the state draws it; the ref answers at once). */
  const [queueBusy, setQueueBusy] = useState<ReadonlySet<string>>(() => new Set());
  /** What each busy row is doing: being changed (Edit, Cancel) or sent (Send now, send all). */
  const queueBusyRef = useRef<Map<string, 'change' | 'send'>>(new Map());
  /** Mark these queued messages busy; false (nothing marked) when one already is. */
  const holdQueued = (ids: string[], kind: 'change' | 'send'): boolean => {
    if (ids.some((id) => queueBusyRef.current.has(id))) return false;
    for (const id of ids) queueBusyRef.current.set(id, kind);
    setQueueBusy(new Set(queueBusyRef.current.keys()));
    return true;
  };
  const releaseQueued = (ids: string[]): void => {
    for (const id of ids) queueBusyRef.current.delete(id);
    setQueueBusy(new Set(queueBusyRef.current.keys()));
  };
  const [picked, setPicked] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const pickedRef = useRef<HTMLLIElement | null>(null);
  // The Subagents area. What the reader did with it lives in a store (it survives a tab switch and an
  // unmount); who the subagents are is derived from the view below, never stored.
  const paneRef = useRef<HTMLDivElement | null>(null);
  const area = useSubagentsAreaStore(selectSubagentsArea(projectId, agentId));
  const areaId = useId();
  const subagentsToggleRef = useRef<HTMLButtonElement | null>(null);
  /** What had focus when the area was opened: it gets focus back when the area closes. */
  const areaOpenerRef = useRef<HTMLElement | null>(null);
  const areaListScroll = useRef(0);
  const [areaFocusAsk, setAreaFocusAsk] = useState<SubagentsFocusAsk | null>(null);

  // A pane that mounts while it is the shown tab owes its composer the keyboard focus. The composer exists
  // only once the session is attached (a new session gets there after the pane mounted), so the debt is
  // settled by the first of: the mount-time focus below, or the composer appearing (see the `live` effect).
  const focusOwedRef = useRef(false);
  useEffect(() => {
    openAgentSlot(projectId, agentId);
    focusOwedRef.current = activeRef.current;
    const raf = requestAnimationFrame(() => {
      // Never from the All projects area: a project switch mounts this project's panes.
      if (activeRef.current && promptRef.current && !isTabRenameFocused() && mayTakeFocusAutomatically()) {
        promptRef.current.focus();
        focusOwedRef.current = false;
      }
    });
    return () => {
      cancelAnimationFrame(raf);
      // Main keeps the log; a remount reloads it.
      closeAgentSlot(projectId, agentId);
    };
  }, [projectId, agentId]);

  const firstActiveRun = useRef(true);
  useEffect(() => {
    if (firstActiveRun.current) {
      firstActiveRun.current = false;
      return;
    }
    // An in-split agent becomes active when the topology reports its pane active, a round trip after the click that
    // selected its tab (or its window's): by then a double-click may have opened the tab's rename input, which a
    // focus move would close (it commits on blur).
    if (active && !isTabRenameFocused() && mayTakeFocusAutomatically()) promptRef.current?.focus();
  }, [active]);

  // Our own scroll to the end. The scroll event it causes arrives a frame later; content that grew in between
  // (Markdown, code, images render after the rows mount, as on a project switch) would read as the reader
  // leaving the end and stop the following short of it. That event is ours, not the reader's.
  const pinnedRef = useRef(-1);
  const pin = (el: HTMLElement): void => {
    el.scrollTop = el.scrollHeight;
    pinnedRef.current = el.scrollTop;
  };
  // Follow the transcript while the reader is at its end.
  const view = slice?.view;
  const viewEntries = view?.entries;
  const viewPending = view?.pending;
  const viewState = view?.state;
  const subagents = useMemo(
    () => selectSubagents({ entries: viewEntries ?? [], pending: viewPending ?? [], state: viewState ?? 'starting' }),
    [viewEntries, viewPending, viewState],
  );
  const announcement = useSubagentAnnouncement(subagents.list, active);
  const seq = view?.seq ?? 0;
  useEffect(() => {
    const el = transcriptRef.current;
    if (el && stickRef.current) pin(el);
  }, [seq]);
  // Content also grows without a new event (Markdown renders asynchronously):
  // keep following the end while the reader is there. A row the reader expands
  // or collapses is the exception: following would scroll it out of view, so
  // that one change re-measures where the reader is instead.
  const heldRef = useRef(false);
  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const el = transcriptRef.current;
      if (!el) return;
      if (heldRef.current) {
        heldRef.current = false;
        stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        setAtEnd(stickRef.current);
      } else if (stickRef.current) pin(el);
    });
    ro.observe(content);
    // The viewport itself shrinks when something below it grows (a pending approval, a banner, a taller
    // composer): the content does not resize then, so only observing it left the end behind the fold.
    const viewport = transcriptRef.current;
    const roViewport = viewport
      ? new ResizeObserver(() => {
          if (stickRef.current) pin(viewport);
        })
      : null;
    if (viewport) roViewport?.observe(viewport);
    return () => {
      ro.disconnect();
      roViewport?.disconnect();
    };
  }, []);

  const toLatest = (): void => {
    const el = transcriptRef.current;
    stickRef.current = true;
    setAtEnd(true);
    if (el) pin(el);
  };

  const ref = { projectId, agentId };
  const loaded = !!slice && slice.loaded;
  const link = loaded && !slice.absent ? slice.link : null;
  const ended = link === 'attached' && view?.state === 'ended';
  const live = link === 'attached' && !ended;
  // The harness status config (which plan limits, and which usage-meter parts, the bar shows): read from the project's host when this session
  // attaches and when the window is focused again, so an edit to the file shows without a restart.
  const statusConfig = useHarnessStatusStore((s) => s.byProject[projectId] ?? null);
  useEffect(() => {
    if (!live) return;
    void useHarnessStatusStore.getState().load(projectId);
    const onFocus = (): void => void useHarnessStatusStore.getState().load(projectId);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [live, projectId]);
  // A session that stops being live withdraws an open shell confirm: it is not shown again when the session comes back.
  useEffect(() => {
    if (!live) {
      setShellAsk(null);
      setCdAsk(null);
    }
  }, [live]);
  const statusSection = slice?.harness ? statusSectionFor(statusConfig, slice.harness) : undefined;
  const limitParts = configuredLimits(statusSection, view?.limits);
  const usageShown = slice?.harness ? usageShownFor(slice.harness, statusSection) : configuredUsage(statusSection);
  const limits = limitParts.length > 0 ? <UsageLimits parts={limitParts} colors={statusSection?.colors ?? true} /> : null;
  // The session's name as the harness reports it (Pi: one an extension set) names the tab.
  useHarnessSessionName(projectId, agentId, view?.sessionName, loaded && !slice.absent && !!view?.session);
  // The composer just appeared in a pane that is still owed focus. Only when nothing else holds it (focus on
  // the page body, which is where it falls when the start button or the hidden terminal it was in goes away,
  // or already inside this pane): never take it from another panel the user has moved on to.
  useEffect(() => {
    if (!live || !active || !focusOwedRef.current) return;
    const at = document.activeElement;
    const free = !at || at === document.body || !!promptRef.current?.closest('[data-agent-body]')?.contains(at);
    focusOwedRef.current = false;
    if (free) promptRef.current?.focus();
  }, [live, active]);
  const upgrade = link === 'upgrade';
  const restartable =
    link === 'not-running' || ended || (upgrade && view?.state === 'idle' && view.pending.length === 0);
  const busy = live && (view?.state === 'running' || view?.state === 'waiting');
  /**
   * A reverse search previews a match in the box (set below, from the line editor): the draft under it is hidden, so
   * nothing may send it. Only the search's own primary+Enter sends, and it sends the match.
   */
  const previewingRef = useRef(false);
  const canSend = live && draft.trim().length > 0;
  /** The session takes a message into a running turn (Send now, primary+Enter). */
  const steers = view?.session?.capabilities.steer === true;
  const nowKeyLabel = isMacPlatform() ? '⌘Enter' : 'Ctrl+Enter';
  /** The session takes images with the model in use now (an older host does not say so: no attach). */
  const takesImages = live && view?.session?.capabilities.images === true;
  const imagesNotTaken = `${slice?.harness ? HARNESS_LABELS[slice.harness] : 'This session'} cannot take images with the model in use`;
  /** Add images (or why files were not read) to what is attached; refusals are shown, nothing is lost silently. */
  const attach = (incoming: ReadonlyArray<AgentImage | string>): void => {
    setImages((have) => {
      const r = addImages(have, incoming);
      setSendError(r.refused.length > 0 ? r.refused.join('. ') : null);
      return r.images;
    });
  };
  const pickImages = (): void => {
    void agentCockpit.agent.pickImages().then(({ images: picked, refused }) => attach([...refused, ...picked]), failed);
  };
  /** A paste or a drop: its image files are attached. False when it carried none (a text paste goes on as usual). */
  const attachFiles = (list: DataTransfer | null): boolean => {
    const { files, others } = imageFilesOf(list);
    if (files.length === 0 && others === 0) return false;
    if (!takesImages) {
      setSendError(imagesNotTaken);
      return true;
    }
    if (others > 0 && files.length === 0) {
      setSendError('Only PNG, JPEG, GIF or WebP images can be attached');
      return true;
    }
    void addImageFiles([], files).then((r) => attach([...r.refused, ...(others > 0 ? ['Only the images were attached'] : []), ...r.images]));
    return true;
  };
  const name = slice?.harness ? HARNESS_LABELS[slice.harness] : 'Agent';

  // The pane's own `/restart` is in every native pane's list, in place of any `restart` the session lists.
  const matches = dismissed || !live ? [] : matchCommands(withRestartCommand(view?.commands ?? []), draft);
  /** `@` file mentions, where the session reports it can search its directory (an older host does not: plain `@`). */
  const mentions = useFileMentions({
    target: ref,
    enabled: live && view?.session?.capabilities.fileMentions === true && matches.length === 0,
    draft,
    promptRef,
    setDraft,
  });
  const selected = Math.min(picked, matches.length - 1);
  useEffect(() => {
    pickedRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [selected, matches.length]);

  const edit = (text: string): void => {
    setDraft(text);
    setPicked(0);
    setDismissed(false);
    setShellAsk(null);
    setCdAsk(null);
  };

  const complete = (name: string): void => {
    edit(`/${name} `);
    promptRef.current?.focus();
  };

  /** Keys the open command list takes before the prompt's own. */
  const listKey = (e: React.KeyboardEvent): boolean => {
    const cur = matches[selected];
    if (!cur || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.nativeEvent.isComposing) return false;
    if (e.key === 'ArrowDown') setPicked((selected + 1) % matches.length);
    else if (e.key === 'ArrowUp') setPicked((selected - 1 + matches.length) % matches.length);
    else if (e.key === 'Escape') setDismissed(true);
    // Enter on a fully typed name falls through and sends it.
    else if (e.key === 'Tab' || (e.key === 'Enter' && draft !== `/${cur.name}`)) complete(cur.name);
    else return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  };

  // Main's words, without Electron's "Error invoking remote method" wrapper.
  const failed = (err: unknown): void => setSendError(isConsentRequired(err) ? 'This directory is not approved for this agent.' : ipcErrorText(err));

  /** "Show earlier items": the rows arrive as an event; the reader is not moved to the end. */
  const showEarlier = useCallback((): Promise<void> => agentCockpit.agent.earlierHistory({ projectId, agentId }), [projectId, agentId]);

  /** Run a thread action the session reports it can do (`/compact`, `/goal`): never sent as a message. */
  const runThreadCommand = (command: ThreadCommand): void => {
    switch (command.kind) {
      case 'compact-args':
      case 'goal-resume-unavailable':
        return;
      case 'compact':
        stickRef.current = true;
        setAtEnd(true);
        void (command.instructions ? agentCockpit.agent.compact(ref, command.instructions) : agentCockpit.agent.compact(ref)).catch(failed);
        return;
      case 'goal-get':
      case 'goal-clear':
      case 'goal-resume':
      case 'goal-set':
        void (
          command.kind === 'goal-set'
            ? agentCockpit.agent.goal(ref, 'set', command.objective)
            : agentCockpit.agent.goal(ref, command.kind === 'goal-get' ? 'get' : command.kind === 'goal-clear' ? 'clear' : 'resume')
        ).then((n) => setCommandNote(n ?? null), failed);
        return;
    }
  };

  /**
   * The goal row's Clear (no confirm: setting it again is one command) and Resume (no confirm: the goal and its
   * objective are the user's own, and Clear or Interrupt stop it again).
   */
  const goalRowAction = (action: 'clear' | 'resume'): void => {
    if (goalAction) return;
    setGoalAction(action);
    setSendError(null);
    void agentCockpit.agent
      .goal(ref, action)
      .then((n) => setCommandNote(n ?? null), failed)
      .finally(() => setGoalAction(null));
  };

  const send = (): void => submit(false);

  /**
   * Send what is typed. `now` (primary+Enter while a turn runs and the session steers): a plain message is queued
   * like any other and then every queued message goes into the running turn at once (`sendAllNow`). Commands the pane
   * runs itself are run as with a plain send.
   */
  const submit = (now: boolean): void => {
    if (!canSend || moving !== null || restarting || previewingRef.current) return;
    const text = draft;
    // `!command` where the session runs one (Codex, Pi): asked first, never sent as a message. Elsewhere it is text.
    const shell = parseShellCommand(text, view?.session?.capabilities, name, busy);
    if (shell?.kind === 'refused') {
      setSendError(shell.text);
      return;
    }
    if (shell) {
      if (images.length > 0) {
        setSendError('Images go with a message, not a shell command: remove them to run the command');
        return;
      }
      setSendError(null);
      setShellAsk({ command: shell.command, excludeFromContext: shell.excludeFromContext, text });
      return;
    }
    // `/restart`: the pane's own restart in place (main stops the harness and starts it again in this tab, resuming
    // this conversation), never a message, whatever the session lists under that name. Refused with why while
    // something would be cut, by the rule main checks again; the text stays in the box.
    const reload = parseRestartCommand(text, view, link, slice?.restoring === true, name);
    if (reload?.kind === 'refused') {
      setSendError(reload.text);
      return;
    }
    if (reload) {
      if (images.length > 0) {
        setSendError('Images go with a message, not a command: remove them to run the command');
        return;
      }
      edit('');
      usePromptHistoryStore.getState().record(projectId, text);
      setSendError(null);
      setNote(null);
      setCommandNote(null);
      restartInPlace(text);
      return;
    }
    // `/cd <directory>`: the pane's own move (main restarts the harness there, resuming), never a message. A session
    // that cannot move says why, the text kept in the box.
    const cd = parseCdCommand(text, view?.session?.capabilities, view?.commands ?? [], name, busy);
    if (cd?.kind === 'refused') {
      setSendError(cd.text);
      return;
    }
    // A command the session lists as refused (agy's `/goal`): why, and the text stays in the box.
    const refusal = refusedCommand(view?.commands ?? [], text);
    if (refusal) {
      setSendError(refusal);
      return;
    }
    const thread = parseThreadCommand(text, view?.session?.capabilities);
    // Refused before the message box is cleared, so the text can be fixed or sent later.
    if (thread?.kind === 'compact-args') {
      setSendError(`${name} compacts without instructions: send /compact on its own.`);
      return;
    }
    if (thread?.kind === 'goal-resume-unavailable') {
      setSendError(`This ${name} session cannot resume a goal from the pane. Restart it to update.`);
      return;
    }
    // The view's goal says at once when it cannot be resumed; with none known yet the session answers.
    const resumeRefusal = thread?.kind === 'goal-resume' && view?.goal ? goalResumeRefusal(view.goal) : null;
    if (resumeRefusal) {
      setSendError(resumeRefusal);
      return;
    }
    if (thread?.kind === 'compact' && busy) {
      setSendError(`${name} is working: compact when the current turn has ended.`);
      return;
    }
    // `/model` where the session runs it itself (Pi): the model picker's op, never a message.
    const model = parseModelCommand(text, view?.session?.capabilities, view?.models ?? [], view?.currentModel ?? null, name);
    if (model?.kind === 'refused') {
      setSendError(model.text);
      return;
    }
    // `/thinking` where the session runs it itself (Pi): the Thinking picker's setting, never a message.
    const thinking = parseThinkingCommand(text, view?.session?.capabilities, view?.settings ?? [], name);
    if (thinking?.kind === 'refused') {
      setSendError(thinking.text);
      return;
    }
    const sending = images;
    // A Codex review is a turn of its own: never steered into the running one.
    const review = view?.session?.capabilities.review === true && /^\/review(?:\s|$)/.test(text.trim());
    if (sending.length > 0) {
      // Images go with a message, never with a command the pane runs itself (nor a Codex review: it takes no input).
      if (cd || thread || model || thinking || review || /^\/rename(?:\s|$)/.test(text.trim())) {
        setSendError('Images go with a message, not a command: remove them to run the command');
        return;
      }
      if (!takesImages) {
        setSendError(`${imagesNotTaken}: remove the images to send the message`);
        return;
      }
    }
    edit('');
    // Sent (or run by the pane): recalled with Up and found by Ctrl+R from now on, in every tab of the project.
    usePromptHistoryStore.getState().record(projectId, text);
    setSendError(null);
    setNote(null);
    setCommandNote(null);
    if (cd) {
      changeDirectory(cd.path, text);
      return;
    }
    if (thread) {
      runThreadCommand(thread);
      return;
    }
    if (model) {
      if (model.kind === 'set') {
        void agentCockpit.agent.setModel(ref, model.id).then(() => setCommandNote(`Model set to ${model.label}`), failed);
      } else setCommandNote(model.text);
      return;
    }
    if (thinking) {
      if (thinking.kind === 'set') {
        void agentCockpit.agent.setSetting(ref, THINKING_SETTING, thinking.id).then(() => setCommandNote(`Thinking set to ${thinking.label}`), failed);
      } else setCommandNote(thinking.text);
      return;
    }
    // `/rename <name>` is the same for every harness and the same call as a rename from the tab strip
    // (`renameAgentTab`): it names the tab and the harness's own session, and is never sent as a message.
    const renamed = /^\/rename(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (renamed) {
      void renameAgentTab(projectId, agentId, renamed[1] ?? '').then(
        (title) => setNote(`Renamed to "${title}"`),
        (err: unknown) =>
          setSendError(
            err instanceof AgentRenameRefused && err.reason === 'empty'
              ? 'Give the session a name: /rename <name>'
              : err instanceof Error
                ? err.message
                : String(err),
          ),
      );
      return;
    }
    stickRef.current = true;
    setAtEnd(true);
    if (now && steers && busy && !review) {
      if (sending.length > 0) setImages([]);
      // The queue before this message: what the session lists beyond it once the reply came is this one (or later).
      const before = new Set(queue.map((q) => q.id));
      void (sending.length > 0 ? agentCockpit.agent.send(ref, text, sending) : agentCockpit.agent.send(ref, text)).then(
        (n) => {
          // No note: it was not queued (the turn had ended meanwhile), so it went as a message of its own.
          if (!n) return;
          // Queued at the end: everything waiting goes into the turn, this message last. A queued message being
          // changed meanwhile leaves the queue as it is (it shows; Send now stays on each row).
          const blocked = sendAllNow(before);
          if (blocked === 'change') setCommandNote('Message queued. A queued message is being changed, so nothing was sent now: use Send now.');
          else if (blocked === 'send') setCommandNote('Message queued. Queued messages are being sent now, so this one waits: use Send now.');
        },
        (err: unknown) => {
          // Not queued: the text (and images) come back to the message box, after what was typed meanwhile.
          if (sending.length > 0) setImages((have) => (have.length > 0 ? have : sending));
          useDraftStore.getState().append(projectId, agentId, text);
          failed(err);
        },
      );
      return;
    }
    if (sending.length === 0) {
      void agentCockpit.agent.send(ref, text).then(
        (n) => setNote(n ?? null),
        (err: unknown) => {
          // Not sent or queued (refused): the text comes back to the message box, after what was typed meanwhile.
          useDraftStore.getState().append(projectId, agentId, text);
          failed(err);
        },
      );
      return;
    }
    setImages([]);
    void agentCockpit.agent.send(ref, text, sending).then(
      (n) => setNote(n ?? null),
      (err: unknown) => {
        // Not sent: the images come back to the message box (unless others were attached meanwhile), and the text
        // with them (after what was typed meanwhile, as Edit of a queued message does).
        setImages((have) => (have.length > 0 ? have : sending));
        useDraftStore.getState().append(projectId, agentId, text);
        failed(err);
      },
    );
  };

  /**
   * Move the session (docs/design/agent-pane-controls.md "Change directory"): main resolves `path` on the session's host,
   * checks consent and restarts the harness there resuming this conversation; the new view says so in the transcript.
   * A directory not approved for this harness asks here (`approve` records it, then asks main again); a refusal
   * puts the typed text back in the message box.
   */
  /**
   * Record an approval for THIS session's host: a session on another host than the project folder's names that
   * host (an approval is stored per host, and main refuses a host that is not the one its record holds).
   */
  const recordApproval = (harness: HarnessId, dir: string): Promise<unknown> => {
    const away = agentAwayHost(projectId, agentId);
    return away ? agentCockpit.agent.consentRecord(harness, dir, projectId, away) : agentCockpit.agent.consentRecord(harness, dir, projectId);
  };
  const changeDirectory = (path: string, text: string, approve?: string): void => {
    const harness = slice?.harness;
    setMoving(path);
    setCommandNote(`Moving to ${path}…`);
    void (approve && harness ? recordApproval(harness, approve) : Promise.resolve())
      .then(() => agentCockpit.agent.changeDirectory(ref, path))
      .then(
        (r) => {
          if ('consent' in r) {
            setCommandNote(null);
            useDraftStore.getState().append(projectId, agentId, text);
            setCdAsk({ path, dir: r.consent, text });
            return;
          }
          setCommandNote(r.changed ? `Moved to ${r.cwd}` : `Already in ${r.cwd}`);
        },
        (err: unknown) => {
          setCommandNote(null);
          useDraftStore.getState().append(projectId, agentId, text);
          failed(err);
        },
      )
      .finally(() => setMoving(null));
  };

  /** The `/cd` consent ask's Approve: the directory is recorded for this harness, then the move is asked again. */
  const approveCd = (): void => {
    const ask = cdAsk;
    if (!ask || !live || busy || moving !== null) return;
    edit('');
    setSendError(null);
    changeDirectory(ask.path, ask.text, ask.dir);
  };

  /** The confirm's Run: the one way a typed `!command` runs. Not sent: the text comes back to the message box. */
  const runShell = (): void => {
    const ask = shellAsk;
    if (!ask || !live || busy) return;
    edit('');
    usePromptHistoryStore.getState().record(projectId, ask.text);
    promptRef.current?.focus();
    setSendError(null);
    setNote(null);
    setCommandNote(null);
    stickRef.current = true;
    setAtEnd(true);
    void agentCockpit.agent
      .shell(ref, ask.command, { ...(ask.excludeFromContext ? { excludeFromContext: true } : {}), confirmed: true })
      .catch((err: unknown) => {
        useDraftStore.getState().append(projectId, agentId, ask.text);
        failed(err);
      });
  };

  const cancelShell = (): void => {
    setShellAsk(null);
    promptRef.current?.focus();
  };

  /**
   * Take a queued message back from the session. Edit puts its text into the message box (after
   * what is there, on a new line); sending it again queues it at the end. A message that already
   * left the queue is refused by the session, and the refusal is shown.
   */
  const takeBack = (item: AgentQueuedMessage, intoDraft: boolean): void => {
    if (!holdQueued([item.id], 'change')) return;
    setSendError(null);
    // A message with images takes them back too, so Edit puts both back in the composer.
    const taking = item.images
      ? agentCockpit.agent.takeBackQueued(ref, item.id)
      : agentCockpit.agent.cancelQueued(ref, item.id).then((text) => ({ text, images: [] as AgentImage[] }));
    void taking
      .then(
        ({ text, images: taken }) => {
          if (!intoDraft) return;
          if (taken.length > 0) attach(taken);
          // The session's full text; the list's copy is clipped.
          useDraftStore.getState().append(projectId, agentId, text || item.text);
          setPicked(0);
          setDismissed(false);
          promptRef.current?.focus();
        },
        (err: unknown) => setSendError(cancelRefusal(err)),
      )
      .finally(() => releaseQueued([item.id]));
  };

  /**
   * Restart in place: main stops a host that still listens and starts a new one, resuming the session.
   * A refusal for consent (a session from before approvals existed, or an approval removed since)
   * opens the disclosure instead of an error; approving records this session's own harness and directory.
   */
  const restart = (approve = false): void => {
    if (restarting) return;
    setRestarting(true);
    setSendError(null);
    const harness = slice?.harness;
    const dir = slice?.cwd;
    void (approve && harness && dir ? recordApproval(harness, dir) : Promise.resolve())
      .then(() => agentCockpit.agent.restart(ref))
      .then(() => {
        setConsentAsk(false);
        // Main attached to the new host; read its view afresh.
        closeAgentSlot(projectId, agentId);
        openAgentSlot(projectId, agentId);
      })
      .catch((err: unknown) => {
        if (isConsentRequired(err) && harness && dir) setConsentAsk(true);
        else failed(err);
      })
      .finally(() => setRestarting(false));
  };

  /**
   * A typed `/restart` (docs/design/agent-pane-controls.md "Restart in place"): main checks the restart rule and the
   * directory's approval again, stops the harness and starts it again in this tab resuming this conversation; the new
   * view says so in the transcript. A refusal changes nothing and puts the typed text back in the message box.
   */
  const restartInPlace = (text: string): void => {
    if (restarting) return;
    setRestarting(true);
    setCommandNote(`Restarting ${name}…`);
    void agentCockpit.agent
      .reload(ref)
      .then(
        () => setCommandNote(null),
        (err: unknown) => {
          setCommandNote(null);
          useDraftStore.getState().append(projectId, agentId, text);
          failed(err);
        },
      )
      .finally(() => setRestarting(false));
  };

  /** Fork into a new tab (main checks consent and takes the directory and session from this one); it is selected. */
  const fork = (): void => {
    if (forking) return;
    setForking(true);
    setSendError(null);
    void forkSession(projectId, agentId)
      .catch((err: unknown) => failed(err))
      .finally(() => setForking(false));
  };
  /** Why this session cannot be forked now (null: it can); the button is offered only where the harness forks. */
  const forkBlocked = (): string | null => {
    if (!live || slice?.restoring) return 'Fork once the session runs';
    if (view?.state !== 'idle') return 'A turn is running: fork when it has ended';
    if (!(view.entries ?? []).some((e) => e.type === 'user' || e.type === 'item')) return 'Nothing to fork yet: send a message first';
    return null;
  };
  /**
   * Rewind to a message (docs/design/agent-pane-controls.md "Rewind"): main dry-runs it, asks with its own dialog and
   * rewinds; what came of it is said under the composer.
   */
  const rewindTo = (point: string): void => {
    if (rewinding) return;
    setRewinding(true);
    setSendError(null);
    setCommandNote(null);
    void agentCockpit.agent
      .rewind(ref, point)
      .then((r) => setCommandNote(r.note), failed)
      .finally(() => setRewinding(false));
  };
  /** Why the session cannot rewind now (null: it can); main checks all of it again. */
  const rewindBlocked = (): string | null => {
    if (!live || slice?.restoring) return 'Rewind once the session runs';
    if (view?.state !== 'idle') return 'A turn is running: rewind when it has ended';
    if ((view.pending ?? []).length > 0 || (view.queue ?? []).length > 0) return 'Rewind once nothing waits or is queued';
    return null;
  };
  const rewindKind = live ? view?.session?.capabilities.rewind : undefined;
  // Stable while nothing it says changes: the transcript re-renders its user turns only when the rewind does.
  const onRewind = useStableCallback(rewindTo);
  const rewindHeld = rewindKind ? rewindBlocked() : null;
  const rewind = useMemo(
    () => (rewindKind ? { kind: rewindKind, blocked: rewindHeld, busy: rewinding, onRewind } : undefined),
    [rewindKind, rewindHeld, rewinding, onRewind],
  );
  /** Stop one subagent; the harness reports its end. A refusal is shown in the area and thrown back. */
  const stopSubagent = (itemId: string): Promise<void> => agentCockpit.agent.stopSubagent(ref, itemId);

  /** Close the tab: the session is ended for good (the only path that does). */
  const closeTab = (): void => {
    setSendError(null);
    void agentCockpit.agent.close(ref).then(() => onClosed?.(), failed);
  };

  /** Attach again to a session main holds nothing for. */
  const retry = (): void => {
    setSendError(null);
    closeAgentSlot(projectId, agentId);
    openAgentSlot(projectId, agentId);
  };

  const absent = loaded && slice.absent;
  /**
   * Not attached, yet a host may be running: closing would end its session. Not while main is starting it again: that
   * start would bring the session back without its tab, so main refuses the close until it settled.
   */
  const maybeAlive = absent || (link === 'connecting' && !!slice?.linkDetail && !slice.restoring);

  const session = view?.session ?? null;
  const hasSetup = session !== null || launchProfile !== undefined;
  const entries = view?.entries ?? [];

  // Leaving the end remembers what was on screen; coming back forgets it.
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  useEffect(() => {
    setLeftWith(atEnd ? null : new Set(entriesRef.current.map((e) => e.key)));
  }, [atEnd]);
  /** Main-thread entries that arrived since the reader left the end (a subagent's own steps are not counted). */
  const arrived = leftWith
    ? entries.filter((e) => !leftWith.has(e.key) && (e.type !== 'item' || !subagents.ownerOf(e.item.id))).length
    : 0;

  const areaStore = useSubagentsAreaStore.getState();
  const failedIds = subagents.list.filter((s) => s.state === 'failed').map((s) => s.id);
  // A failure counts as looked at once the area has been open with it.
  const unseenFailed = area.open ? 0 : failedIds.filter((id) => !area.seenFailed.includes(id)).length;
  /** Show the area: a subagent's detail (`id`), the list (`null`), or whatever it showed last (`undefined`). */
  const showSubagents = (id: string | null | undefined, focus: Omit<SubagentsFocusAsk, 'n'> | null, opener: HTMLElement | null): void => {
    if (!area.open) areaOpenerRef.current = opener;
    areaStore.setOpen(projectId, agentId, true, failedIds);
    if (id !== undefined) areaStore.patch(projectId, agentId, { selected: id });
    if (focus) setAreaFocusAsk((prior) => ({ ...focus, n: (prior?.n ?? 0) + 1 }));
  };
  /** Close the area; `refocus` returns focus to what opened it (else to the header button). */
  const closeSubagents = (refocus: boolean): void => {
    areaStore.setOpen(projectId, agentId, false, failedIds);
    if (!refocus) return;
    const opener = areaOpenerRef.current;
    (opener?.isConnected ? opener : subagentsToggleRef.current)?.focus();
  };
  const goToRequest = (requestId: string): void => {
    const cards = paneRef.current?.querySelectorAll<HTMLElement>('[data-agent-request]') ?? [];
    Array.from(cards)
      .find((c) => c.dataset['agentRequest'] === requestId)
      ?.focus();
  };
  /** primary+Shift+B with focus in this pane: open the area with focus in it, or close it and put focus back. */
  const onPaneKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.defaultPrevented || e.nativeEvent.isComposing || !matchSubagentsShortcut(e, isMacPlatform())) return;
    // A dialog's keys reach this handler through React's portal bubbling: they are the dialog's own.
    if (!e.currentTarget.contains(e.target as Node) || isModalDialogOpen()) return;
    e.preventDefault();
    e.stopPropagation();
    if (area.open) closeSubagents(true);
    else showSubagents(undefined, { to: 'rows' }, document.activeElement instanceof HTMLElement ? document.activeElement : null);
  };
  // One subagent: its detail, with focus on its title. Several: the list, with focus on the first of them.
  const openSubagents = useStableCallback((ids: string[], opener: HTMLElement): void =>
    ids.length === 1 ? showSubagents(ids[0]!, { to: 'title' }, opener) : showSubagents(null, { to: 'rows', ids }, opener),
  );
  const shownSubagent = area.open && area.selected && subagents.byId.has(area.selected) ? area.selected : null;
  // Memoized with stable parts: a new object per render would render the whole transcript on every keystroke.
  const links = useMemo(() => ({ subagents, shown: shownSubagent, onOpen: openSubagents }), [subagents, shownSubagent, openSubagents]);
  // A session that does not report its queue (an older one) has none here: no list, and the send note stays.
  /** Add this queued message to the running turn (no interrupt); a refusal is shown. */
  const sendNow = (item: AgentQueuedMessage): void => {
    if (!holdQueued([item.id], 'send')) return;
    setSendError(null);
    void agentCockpit.agent
      .sendQueuedNow(ref, item.id)
      .catch((err: unknown) => setSendError(cancelRefusal(err)))
      .finally(() => releaseQueued([item.id]));
  };
  /**
   * The queued messages into the running turn at once (one steer; the session joins the texts, and sends only the plain
   * messages before the first command). Nothing is sent while a row's own action is in flight: then it answers what
   * that action is ('change' when any row is being changed, else 'send'), and null once asked. Each row stays busy until
   * the session answered; a refusal is shown and the messages stay queued. Fewer sent than wait now (the session's
   * queue as it is when asked; `typedAfter`: the queue before a typed message, counted while its echo has not arrived)
   * is told in a note (the rest wait for the turn to end); the list follows the queue.
   */
  const sendAllNow = (typedAfter?: ReadonlySet<string>): 'change' | 'send' | null => {
    const ids = (useAgentStore.getState().bySlot[agentSlotKey(projectId, agentId)]?.view.queue ?? []).map((q) => q.id);
    const kinds = [...queueBusyRef.current.values()];
    if (kinds.length > 0) return kinds.includes('change') ? 'change' : 'send';
    if (!holdQueued(ids, 'send')) return 'send';
    const waiting = ids.length + (typedAfter && !ids.some((id) => !typedAfter.has(id)) ? 1 : 0);
    setSendError(null);
    setCommandNote(null);
    void agentCockpit.agent
      .sendAllQueuedNow(ref)
      .then(({ sent }) => {
        if (sent > 0 && sent < waiting) {
          setCommandNote(`Sent ${sent} queued message${sent === 1 ? '' : 's'} now; the rest wait for this turn to end`);
        }
      })
      .catch((err: unknown) => setSendError(cancelRefusal(err)))
      .finally(() => releaseQueued(ids));
    return null;
  };
  const queue = view?.queue ?? [];
  /**
   * The queue's keys in the message box (the Claude Code and Codex convention of acting on the queue from an empty
   * input box). Run after the `@` and `/` lists and the shell confirm's Escape, which take their keys first:
   * - Enter or primary+Enter in an empty box (no text, no images) with messages queued, while a turn runs in a
   *   session that steers: every queued message goes into the turn now (`sendAllNow`); ignored while a row is busy.
   * - primary+Enter with text: the same, with the text queued last first (`submit(true)`); where nothing can be
   *   steered it is a plain send.
   * - Up in an empty box (no modifier) with messages queued: the newest comes back into the box (Edit).
   * Otherwise false: plain Enter queues or sends as before, Shift+Enter is a new line, Up moves the caret, and
   * primary+Enter does nothing while the `/` or `@` list is open.
   */
  const queueKey = (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (e.nativeEvent.isComposing || e.altKey || e.shiftKey) return false;
    const mac = isMacPlatform();
    const primary = mac ? e.metaKey : e.ctrlKey;
    if (mac ? e.ctrlKey : e.metaKey) return false;
    const empty = draft.trim() === '' && images.length === 0;
    if (e.key === 'Enter') {
      // An open `/` or `@` list keeps Enter for itself (it took a plain one already): no send past it.
      if (matches[selected] || mentions.open) return false;
      if (empty && steers && busy && queue.length > 0) {
        e.preventDefault();
        sendAllNow();
        return true;
      }
      if (!primary) return false;
      e.preventDefault();
      submit(true);
      return true;
    }
    if (e.key === 'ArrowUp' && !primary && draft === '') {
      const newest = queue[queue.length - 1];
      if (!newest || queueBusyRef.current.has(newest.id)) return false;
      e.preventDefault();
      takeBack(newest, true);
      return true;
    }
    return false;
  };
  /** Background work the pane can stop, from the transcript's own running rows (drawn with the composer, so only live). */
  const stoppable = session?.capabilities.stopBackground === true ? entries : [];
  const background = stoppable.flatMap((e) => (e.type === 'item' && e.item.status === 'running' && e.item.meta?.['background'] === true ? [e.item] : []));
  const backgroundRow = (
    <BackgroundRow
      commands={background.filter((i) => i.kind === 'command')}
      subagents={background.filter((i) => i.kind === 'subagent').length}
      onStop={(itemId) => agentCockpit.agent.stopTask(ref, itemId)}
      onStopAll={() => agentCockpit.agent.stopBackground(ref)}
    />
  );
  const sentNow =
    session?.capabilities.withdrawSendNow === true ? (
      <SentNowMessages items={view?.sendNow ?? []} onWithdraw={(id) => agentCockpit.agent.withdrawSendNow(ref, id)} />
    ) : null;
  const queued = (
    <QueuedMessages
      items={queue}
      busy={queueBusy}
      disabled={!live}
      onEdit={(item) => takeBack(item, true)}
      onCancel={(item) => takeBack(item, false)}
      onSendNow={steers ? sendNow : undefined}
      keys={{ sendAll: busy ? nowKeyLabel : null, edit: '↑' }}
    />
  );
  /**
   * The newest step of the main thread is still running: it shows its own progress (a subagent the
   * thread waits for does so on its marker), so no separate "Working…" line. A subagent's own steps
   * and one running in the background say nothing about the main thread.
   */
  let itemRunning = false;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]!;
    if (e.type !== 'item' || subagents.ownerOf(e.item.id)) continue;
    if (e.item.status === 'running' && subagents.byId.get(e.item.id)?.background) continue;
    itemRunning = e.item.status === 'running';
    break;
  }

  // The message box's command-line keys (docs/design/ui-pane-keybindings.md). Their state is the composer's only:
  // nothing here reaches the transcript's props.
  const composerKeys = useComposerKeys({
    projectId,
    agentId,
    promptRef,
    draft,
    active,
    onRecalled: () => setDismissed(true),
    onLatest: toLatest,
    onPage: (direction) => {
      const el = transcriptRef.current;
      if (el) el.scrollTop += direction * Math.max(40, el.clientHeight * 0.9);
    },
    onSend: send,
    queued: queue.length > 0,
  });
  const previewing = composerKeys.preview !== null;
  previewingRef.current = previewing;
  const closeCheatSheet = useStableCallback(() => composerKeys.setCheatSheetOpen(false));
  const keySet = useComposerKeySetStore((st) => st.keySet);
  const macKeys = isMacPlatform();

  return (
    <div
      ref={paneRef}
      data-agent-pane={agentId}
      className="@container relative flex h-full w-full min-w-0 flex-col overflow-hidden bg-bg text-fg agent-font"
      onKeyDown={onPaneKeyDown}
    >
      <SessionHeader
        ref={setupToggleRef}
        name={name}
        cwd={slice?.cwd ?? null}
        branch={branch}
        slice={slice}
        session={session}
        setupOpen={setupOpen && hasSetup}
        hasSetup={hasSetup}
        setupId={setupId}
        onToggleSetup={() => setSetupOpen((o) => !o)}
        {...(twoViews ? { twoViews } : {})}
        {...(session?.capabilities.fork === true && (slice?.harness === 'claude' || slice?.harness === 'codex' || slice?.harness === 'agy')
          ? { fork: { onFork: fork, busy: forking, blocked: forkBlocked() } }
          : {})}
        {...(subagents.list.length > 0 || area.open
          ? {
              subagents: {
                buttonRef: subagentsToggleRef,
                list: subagents.list,
                open: area.open,
                controls: areaId,
                unseenFailed,
                shortcut: { label: subagentsShortcutLabel(isMacPlatform()), aria: subagentsAriaShortcut(isMacPlatform()) },
                // Focus stays on the button either way.
                onToggle: () => (area.open ? closeSubagents(false) : showSubagents(undefined, null, subagentsToggleRef.current)),
              },
            }
          : {})}
      />
      {setupOpen && hasSetup ? (
        <SetupPanel
          id={setupId}
          session={session}
          {...(launchProfile ? { launchProfile } : {})}
          onMcp={
            session?.capabilities.mcpControl
              ? (server, action) => void agentCockpit.agent.mcpAction(ref, server, action).catch(failed)
              : undefined
          }
          {...(session?.capabilities.mcpSignIn === true
            ? { onSignIn: (server: string) => void agentCockpit.agent.mcpAction(ref, server, 'sign-in').catch(failed) }
            : {})}
          onClose={() => {
            setSetupOpen(false);
            setupToggleRef.current?.focus();
          }}
        />
      ) : null}

      {/*
        The conversation column. The Subagents area is positioned against it: in a wide pane a rail on its
        right edge (the column is inset by the rail's width, so the request cards and the message box stay
        beside it); in a narrow one a sheet over exactly the transcript's box, which stays in place under it.
      */}
      <div className={cn('relative flex min-h-0 flex-1 flex-col', area.open && RAIL_INSET)} data-agent-conversation>
        <div className={cn('relative min-h-0 flex-1', area.open && '@5xl:static @max-5xl:min-h-[11rem]')}>
          {/* Under the sheet the transcript is neither seen nor reachable by keyboard; its size and scroll are kept. */}
          <div className={cn('relative h-full', area.open && '@max-5xl:invisible')}>
            {/*
              While it follows the end, the browser's scroll anchoring is off: content growing above the anchor row
              (Markdown, code, diagrams rendering after a project switch remounts the rows) made the browser move the
              scroll position itself, and that scroll event read as the reader leaving the end. A reader who scrolled
              up keeps anchoring, so rows rendering above them do not move what they read.
            */}
            <div
              ref={transcriptRef}
              className={cn(
                'h-full overflow-y-auto px-6 outline-none focus-ring-inset',
                atEnd && '[overflow-anchor:none]',
              )}
              aria-label="Conversation"
              role="region"
              tabIndex={0}
              onClickCapture={(e) => {
                if (e.target instanceof Element && e.target.closest('[aria-expanded]')) heldRef.current = true;
              }}
              onScroll={(e) => {
                const el = e.currentTarget;
                const near = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
                // Our own pin, left behind by content that grew since: keep following.
                if (!near && Math.abs(el.scrollTop - pinnedRef.current) < 1 && stickRef.current) return;
                stickRef.current = near;
                setAtEnd(near);
              }}
            >
              {/* The text keeps a reading width in a wide pane; the scroll box (and its scrollbar) spans the pane. */}
              <div ref={contentRef} className={cn('flex min-h-full flex-col gap-3 py-3', READING_WIDTH)} data-agent-reading>
                {live && entries.length === 0 ? (
                  view!.state === 'starting' ? (
                    <div className="my-auto flex items-center justify-center gap-2 text-[length:calc(var(--mono-size)*0.92)] text-dim">
                      <SpinGlyph />
                      Starting {name}…
                    </div>
                  ) : (
                    <div className="my-auto px-2 text-center" data-agent-empty>
                      <div className="text-[length:var(--mono-size)] font-medium text-fg">Ask {name} to work in this directory</div>
                      <p className="mx-auto mt-1.5 max-w-[34rem] text-[length:calc(var(--mono-size)*0.92)] leading-relaxed text-dim">
                        Your settings and this directory&apos;s apply: their hooks and servers run, and tools they allow may
                        run without asking, as do read-only commands. The session keeps running when the app quits or
                        disconnects; closing its tab ends it. It is not resource-limited.
                      </p>
                    </div>
                  )
                ) : null}
                {view ? (
                  <Transcript
                    entries={view.entries}
                    omitted={view.omitted}
                    links={links}
                    projectId={projectId}
                    cwd={slice?.cwd ?? null}
                    {...(view.session?.capabilities.earlierHistory === true ? { onEarlier: showEarlier } : {})}
                    {...(rewind ? { rewind } : {})}
                  />
                ) : null}
                {view ? <Plan steps={view.plans?.['']} /> : null}
                {live && view!.state === 'running' && !itemRunning ? (
                  <div className="flex items-center gap-2 text-[length:calc(var(--mono-size)*0.92)] text-dim" data-agent-working>
                    <SpinGlyph />
                    Working…
                  </div>
                ) : null}
                {live && view!.state === 'waiting' && (view?.pending.length ?? 0) > 0 ? (
                  <div className="flex items-center gap-2 text-[length:calc(var(--mono-size)*0.92)] text-warn">
                    <ArrowDownIcon size={12} />
                    {name} is waiting for you below
                  </div>
                ) : null}
              </div>
            </div>
            {/*
              The way back to the end while the reader is away from it; it counts what arrived since they left.
              Component-local: nothing about it is kept.
            */}
            {!atEnd ? (
              <button
                type="button"
                onClick={toLatest}
                data-agent-jump
                className="absolute bottom-3 left-1/2 inline-flex h-[28px] -translate-x-1/2 items-center gap-1 rounded-full border border-edge-strong bg-panel-2 px-3 text-[12px] text-fg-strong outline-none elevation-menu hover:bg-elev focus-ring"
              >
                <ArrowDownIcon size={12} />
                Jump to latest
                {arrived > 0 ? <> <span className="text-dim">· {arrived} new</span></> : null}
              </button>
            ) : null}
          </div>
          {area.open ? (
            <SubagentsArea
              id={areaId}
              className={cn('absolute inset-0 z-10 elevation-menu', RAIL)}
              view={{ entries, plans: view?.plans ?? {} }}
              subagents={subagents}
              selected={links.shown}
              finishedOpen={area.finishedOpen}
              focusAsk={areaFocusAsk}
              listScroll={areaListScroll}
              onSelect={(id) => areaStore.patch(projectId, agentId, { selected: id })}
              onFinishedOpen={(open) => areaStore.patch(projectId, agentId, { finishedOpen: open })}
              onClose={() => closeSubagents(true)}
              onGoToRequest={goToRequest}
              fileLinks={{ projectId, cwd: slice?.cwd ?? null }}
              {...(live && session?.capabilities.stopSubagent === true ? { onStop: stopSubagent } : {})}
            />
          ) : null}
        </div>

        <PendingStack
          target={ref}
          pending={view?.pending ?? []}
          name={name}
          where={{ host, dir: slice?.cwd ?? null }}
          denyWithMessage={view?.session?.capabilities.denyWithMessage === true}
          onError={setSendError}
          origin={{
            of: (request) => {
              const from = request.itemId ? subagents.byId.get(subagents.ownerOf(request.itemId)) : undefined;
              return from ? { id: from.id, title: from.title } : null;
            },
            onShow: (id, opener) => showSubagents(id, { to: 'title' }, opener),
          }}
        />

        {!live ? (
          <div className="shrink-0 px-6 pb-3 pt-1">
            <div className={cn(READING_WIDTH, 'rounded border border-edge bg-panel px-3 py-2.5 text-[length:calc(var(--mono-size)*0.92)]')}>
              {queue.length > 0 ? <div className="-mx-3 -mt-2.5 mb-2">{queued}</div> : null}
              {sendError ? (
                <div role="alert" className="mb-2 break-words text-removed">
                  {withoutSdkCode(sendError)}
                </div>
              ) : null}
              {/* A Claude view or start that needs Anthropic's SDK: Install asks in main's own dialog; a waiting view
                  then attaches by itself, a refused restart can be pressed again. */}
              {slice?.harness === 'claude' && (isClaudeSdkRequired(slice.linkDetail) || isClaudeSdkRequired(sendError)) ? (
                <div className="mb-2" data-claude-sdk-pane>
                  <ClaudeSdkAction
                    state={claudeSdkStateOf(sendError) ?? claudeSdkStateOf(slice.linkDetail)}
                    onInstalled={() => setSendError(null)}
                  />
                </div>
              ) : null}
              {consentAsk && restartable && slice?.harness && slice.cwd ? (
                <div className="mb-2 flex flex-col gap-2" data-restart-consent>
                  <div className="text-dim">
                    This directory is not approved for {name}: it was never approved, or the approval was removed.
                    Directory <span className="break-all font-mono text-fg">{slice.cwd}</span>
                  </div>
                  <ConsentDisclosure harness={slice.harness} />
                  <span className="flex gap-2">
                    <Button size="sm" variant="primary" disabled={restarting} onClick={() => restart(true)}>
                      Approve and restart
                    </Button>
                    <Button size="sm" onClick={() => setConsentAsk(false)}>
                      Cancel
                    </Button>
                  </span>
                </div>
              ) : null}
              {maybeAlive && confirmClose ? (
                <div
                  className="mb-2 flex flex-wrap items-center gap-2 rounded border border-removed/40 bg-removed/10 px-2.5 py-2"
                  role="alertdialog"
                  aria-label="Close the agent tab"
                >
                  <span className="min-w-0 flex-1 basis-48 text-removed">
                    A session may still be running in this tab. Closing the tab ends it.
                  </span>
                  <span className="flex shrink-0 gap-2">
                    <Button size="sm" variant="danger" onClick={closeTab}>
                      End session and close tab
                    </Button>
                    <Button size="sm" onClick={() => setConfirmClose(false)}>
                      Keep
                    </Button>
                  </span>
                </div>
              ) : null}
              <div
                className="flex flex-wrap items-center gap-2"
                data-agent-ended={ended || link === 'not-running' || (loaded && slice.absent) || undefined}
              >
                <span className="flex min-w-0 flex-1 basis-48 items-start gap-2 text-dim" data-agent-link={link ?? 'loading'}>
                  <span className="mt-0.5">{bannerGlyph(slice)}</span>
                  <span className="min-w-0 break-words">{linkText(slice)}</span>
                </span>
                <span className="flex shrink-0 flex-wrap gap-2">
                  {restartable ? (
                    <Button size="sm" variant="primary" disabled={restarting} onClick={() => restart()}>
                      {restarting ? 'Restarting…' : 'Restart'}
                    </Button>
                  ) : null}
                  {/* Another profile's session is left alone. */}
                  {ended || link === 'not-running' ? (
                    <Button size="sm" onClick={closeTab}>
                      Close tab
                    </Button>
                  ) : null}
                  {absent ? (
                    <Button size="sm" variant="primary" onClick={retry}>
                      Retry
                    </Button>
                  ) : null}
                  {maybeAlive && !confirmClose ? (
                    <Button size="sm" onClick={() => setConfirmClose(true)}>
                      Close tab…
                    </Button>
                  ) : null}
                </span>
              </div>
            </div>
          </div>
        ) : (
          <Composer
            promptRef={promptRef}
            name={name}
            draft={draft}
            onDraft={edit}
            onKeyDown={(e) => {
              // While a search previews its match the box is read-only: no list, queue or send key acts on the hidden
              // draft, and Enter belongs to the search field.
              if (previewing) return;
              if (mentions.onKey(e)) return;
              if (listKey(e)) return;
              // Escape in the message box withdraws a confirm that is waiting, as in the confirm itself.
              if ((shellAsk || cdAsk) && e.key === 'Escape' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.stopPropagation();
                if (shellAsk) cancelShell();
                setCdAsk(null);
                return;
              }
              if (queueKey(e)) return;
              // The line editor's keys (after every key above, so an open list and a queued message's Up win).
              if (composerKeys.onBoxKey(e)) return;
              if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
            matches={previewing ? NO_COMMANDS : matches}
            selected={selected}
            pickedRef={pickedRef}
            onPick={complete}
            canSend={canSend && !previewing}
            busy={busy}
            onSend={send}
            onInterrupt={() => void agentCockpit.agent.interrupt(ref).catch(failed)}
            models={view?.models ?? []}
            currentModel={view?.currentModel ?? null}
            onModel={(id) => void agentCockpit.agent.setModel(ref, id).catch(failed)}
            settings={view?.settings ?? []}
            restartBlocker={view ? restartBlocker(view, link, slice?.restoring === true) : 'not-attached'}
            settingsLocked={restarting || moving !== null ? SETTINGS_LOCKED_TEXT : null}
            onSetting={(id, value, confirmed) => {
              // A pick that restarts the harness (agy's Skip permissions, Pi's tools) holds the pickers until it ran.
              const current = view?.settings.find((st) => st.id === id)?.current ?? '';
              const restarts = settingChangeRestarts(id, current, value);
              if (restarts) setRestarting(true);
              void (confirmed ? agentCockpit.agent.setSetting(ref, id, value, true) : agentCockpit.agent.setSetting(ref, id, value))
                .catch(failed)
                .finally(() => {
                  if (restarts) setRestarting(false);
                });
            }}
            usage={view?.usage ?? null}
            usageShown={usageShown}
            {...(view?.session?.capabilities.fileMentions === true && live && !previewing
              ? { mentions: <MentionList mentions={mentions} />, mentionHint: true }
              : {})}
            limits={limits}
            error={sendError}
            // The list says what is queued; the send's note only where there is no list.
            note={commandNote ?? (note && busy && queue.length === 0 ? note : null)}
            goal={
              <>
                <GoalRow
                  goal={view?.goal}
                  clearing={goalAction === 'clear'}
                  resuming={goalAction === 'resume'}
                  {...(view?.session?.capabilities.goal === true ? { onClear: () => goalRowAction('clear') } : {})}
                  {...(view?.session?.capabilities.goal === true && view.session.capabilities.goalResume === true
                    ? { onResume: () => goalRowAction('resume') }
                    : {})}
                />
                <ExtensionStatusRow status={view?.extensionStatus} />
              </>
            }
            queued={
              <>
                {backgroundRow}
                {sentNow}
                {queued}
              </>
            }
            {...(steers && busy ? { sendNowHint: nowKeyLabel } : {})}
            keys={{
              keySet,
              onOpenSheet: () => composerKeys.setCheatSheetOpen(true),
              status: composerKeys.status,
              preview: composerKeys.preview,
              ...(composerKeys.search
                ? {
                    searchRow: (
                      <SearchRow
                        search={composerKeys.search.search}
                        entries={composerKeys.search.entries}
                        inputRef={composerKeys.searchRef}
                        onQuery={composerKeys.onSearchQuery}
                        onKey={composerKeys.onSearchKey}
                      />
                    ),
                    searchHints: { older: chordLabel({ key: 'r', ctrl: true }, macKeys), newer: chordLabel({ key: 's', ctrl: true }, macKeys) },
                  }
                : {}),
            }}
            shellHint={!!view?.session?.capabilities.shell && !view.session.capabilities.shell.refusal}
            {...(cdAsk && slice?.harness
              ? {
                  confirm: (
                    <div
                      role="alertdialog"
                      aria-label={`Approve ${cdAsk.dir} for ${name}`}
                      className="mb-1.5 flex flex-col gap-2 rounded-lg border border-edge bg-panel px-3 py-2.5 text-[length:calc(var(--mono-size)*0.92)]"
                      data-agent-cd-consent
                      onKeyDown={(e) => {
                        if (e.key !== 'Escape') return;
                        e.preventDefault();
                        e.stopPropagation();
                        setCdAsk(null);
                      }}
                    >
                      <div className="text-dim">
                        Move this session to <span className="break-all font-mono text-fg">{cdAsk.dir}</span>? It stays in
                        this tab with the same conversation ({name} restarts there and resumes it; no new session). This
                        app has not approved {name} for that directory yet; approving it is what the text below describes.
                      </div>
                      <ConsentDisclosure harness={slice.harness} />
                      <span className="flex gap-2">
                        <Button size="sm" variant="primary" disabled={busy || moving !== null} onClick={approveCd} data-agent-cd-approve>
                          Approve and move
                        </Button>
                        <Button size="sm" onClick={() => setCdAsk(null)}>
                          Cancel
                        </Button>
                      </span>
                    </div>
                  ),
                }
              : shellAsk
              ? {
                  confirm: (
                    <ShellConfirm
                      command={shellAsk.command}
                      excludeFromContext={shellAsk.excludeFromContext}
                      name={name}
                      host={host}
                      dir={slice?.cwd ?? null}
                      busy={busy}
                      onRun={runShell}
                      onCancel={cancelShell}
                    />
                  ),
                }
              : {})}
            {...(takesImages ||
            images.length > 0 ||
            // A paste or drop of images is told when the model takes none; an older host (no flag) is left as it was.
            view?.session?.capabilities.images === false
              ? {
                  images: {
                    attached: <AttachedImages images={images} onRemove={(i) => setImages((have) => have.filter((_, at) => at !== i))} />,
                    count: images.length,
                    ...(takesImages ? { onPick: pickImages } : {}),
                    onFiles: attachFiles,
                  },
                }
              : {})}
          />
        )}
      </div>
      {/* One polite region for the pane: a subagent of the session on screen finished or failed. */}
      <div role="status" aria-live="polite" className="sr-only" data-agent-subagents-live>
        {announcement}
      </div>
      <CheatSheet open={composerKeys.cheatSheetOpen} onClose={closeCheatSheet} promptRef={promptRef} />
    </div>
  );
}

/** Why taking a queued message back failed, without the IPC wrapper. */
function cancelRefusal(err: unknown): string {
  const text = ipcErrorText(err);
  // A session engine without the command refuses it as unknown.
  if (/invalid command/.test(text)) {
    return 'This session cannot change its queued messages: it was started by another version. Restart it to use this.';
  }
  return text;
}

function bannerGlyph(slice: AgentPaneSlice | undefined): JSX.Element {
  if (!slice || !slice.loaded || (slice.link === 'connecting' && !slice.absent)) return <SpinGlyph />;
  if (!slice.absent && slice.link === 'other-profile') return <LockIcon size={12} />;
  return <CircleIcon size={12} />;
}

function linkText(slice: AgentPaneSlice | undefined): string {
  if (!slice || !slice.loaded) return 'Loading…';
  if (slice.absent) return 'This agent session is not attached.';
  if (slice.restoring) return 'Restoring… the session is being started again, resuming its conversation.';
  switch (slice.link) {
    case 'connecting':
      if (isClaudeSdkRequired(slice.linkDetail)) {
        return "The session runs, but this app needs Anthropic's Claude Agent SDK to show it: install it to attach.";
      }
      return `Connecting to the session host…${slice.linkDetail ? ` (${slice.linkDetail})` : ''}`;
    case 'not-running':
      return `The session host is not running${slice.linkDetail ? ` (${withoutSdkCode(slice.linkDetail)})` : ''}.`;
    case 'other-profile':
      return 'This session is owned by another profile of Agent Cockpit; it is left alone.';
    case 'upgrade':
      return 'This session was started by another version: only pending requests can be answered. Restart session to upgrade.';
    case 'attached':
      return `This agent session ended${slice.view.detail ? ` (${slice.view.detail})` : ''}.`;
  }
}

