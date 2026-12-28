import { useEffect, type ReactNode } from 'react';
import { openLogs, Toaster, TooltipProvider } from '../ui';
import { initProjectsSync, initSessionSync, useProjectsStore } from '../providerClient';
import { initSettingsSync, useSettingsStore, SettingsDialog } from '../settings';
import { initPanelDataSync } from '../workspace/panelDataSync';
import { initCallbackOpenSync } from '../workspace/callbackOpen';
import { initAttentionNotifications } from '../agent/attentionNotifier';
import { useAppChord } from '../workspace/useAppChord';
import { useAttentionJumpShortcut } from '../workspace/useAttentionJumpShortcut';
import { initInboxSync } from '../agent/inboxStore';
import { initAttentionVisibility } from '../attention/attentionVisibility';
import { useInboxShortcut } from '../attention/useInboxShortcut';
import { HostsDialog, initHostsSync, useHostsShortcut } from '../hosts';
import { WindowBody } from '../globalArea/WindowBody';
import { useGlobalAreaShortcut } from '../globalArea/useGlobalAreaShortcut';
import { ProjectTabs } from './ProjectTabs';
import { StatusRegion } from './StatusRegion';
import { initProblemsSync } from './problemsStore';
import { initScopeStatusSync } from '../windows/scopeStatusStore';
import { initTerminalWindowsSync } from '../windows/terminalWindowsStore';
import { initProjectsAsNamesSync } from '../windows/projectsAsNames';
import { OrphanNotice, OrphansDialog } from '../windows/Orphans';
import { PermissionDefaultsNotice } from '../settings/PermissionDefaultsNotice';
import { GoToPalette } from '../goto/GoToPalette';
import { useGoToShortcut } from '../goto/useGoTo';
import { Welcome } from './Welcome';
import { shouldShowWelcome, useWelcomeStore } from './welcomeStore';

/**
 * Top-level cockpit shell: the one top bar (project tabs, Layout, Attention,
 * Hosts, the All projects area toggle; it is the window's drag area beside the OS
 * controls), the window body split once into the project area (passed as children
 * — the Dockview workbench) and the All projects area (docs/design/ui-global-area.md),
 * and a bottom status region. While main lists no projects and the user has not
 * hidden it, the first-run welcome takes the workbench's place; the All projects
 * area stays available.
 */
export function AppShell({ children }: { children: ReactNode }): JSX.Element {
  useEffect(() => {
    // Session-status sync must be wired BEFORE panelDataSync so the orchestrator
    // sees status edges (it also seeds from the current snapshot on init).
    const offSession = initSessionSync();
    const offProjects = initProjectsSync();
    const offPanelData = initPanelDataSync();
    const offSettings = initSettingsSync();
    // A terminal's `cockpit open`: record the tab, reveal Content without focus.
    const offCallbackOpen = initCallbackOpenSync();
    // The optional OS notification for a new agent need (off by default).
    const offAttentionNotify = initAttentionNotifications();
    // The attention inbox (main's ledger) and the window the user is looking at, which main needs to tell a
    // finished turn the user saw from one they missed.
    const offInbox = initInboxSync();
    const offVisibility = initAttentionVisibility();
    // First-class hosts: the list behind the host chips and the Hosts dialog.
    const offHosts = initHostsSync();
    // Windows on other hosts: the attachments' own statuses and main's records of their windows.
    const offScopes = initScopeStatusSync();
    const offTerminalWindows = initTerminalWindowsSync();
    // Projects as names: the name-only projects and the windows left by deleted projects.
    const offProjectsAsNames = initProjectsAsNamesSync();
    // The status bar's problems count: warnings and errors logged from now on.
    const offProblems = initProblemsSync();
    return () => {
      offProblems();
      offProjectsAsNames();
      offTerminalWindows();
      offScopes();
      offHosts();
      offVisibility();
      offInbox();
      offAttentionNotify();
      offCallbackOpen();
      offPanelData();
      offProjects();
      offSession();
      offSettings();
    };
  }, []);

  // macOS-standard Preferences shortcut (⌘,): capture phase, consumed, works from a text input (no menu accelerator
  // exists for it), and not while another modal dialog is open.
  useAppChord(
    (e) => (e.metaKey || e.ctrlKey) && e.key === ',',
    () => {
      // Blur whatever is focused before the dialog mounts: Radix sets
      // aria-hidden on the background, and Chromium warns ("Blocked
      // aria-hidden on an element because its descendant retained focus")
      // when an xterm textarea is still focused inside it.
      (document.activeElement as HTMLElement | null)?.blur?.();
      useSettingsStore.getState().setOpen(true);
    },
    { inInput: true },
  );

  // ⌘⇧L (Ctrl⇧L off macOS) — open the Logs window (separate OS window): capture phase, consumed, from anywhere.
  useAppChord((e) => (e.metaKey || e.ctrlKey) && e.shiftKey && e.key === 'L', openLogs, {
    inInput: true,
    behindModal: true,
  });

  useAttentionJumpShortcut();
  useInboxShortcut();
  useHostsShortcut();
  useGlobalAreaShortcut();
  useGoToShortcut();

  const loaded = useProjectsStore((s) => s.loaded);
  const projectCount = useProjectsStore((s) => s.projects.length);
  const dismissed = useWelcomeStore((s) => s.dismissed);
  const welcome = shouldShowWelcome(loaded, projectCount, dismissed);

  return (
    <TooltipProvider>
      <div className="flex h-full w-full flex-col bg-bg text-fg">
        <ProjectTabs />
        <OrphanNotice />
        <PermissionDefaultsNotice />
        {/* The welcome has its own main landmark. */}
        <WindowBody projectLandmark={!welcome}>{welcome ? <Welcome /> : children}</WindowBody>
        <StatusRegion />
      </div>
      <SettingsDialog />
      <HostsDialog />
      <OrphansDialog />
      <GoToPalette />
      <Toaster />
    </TooltipProvider>
  );
}
