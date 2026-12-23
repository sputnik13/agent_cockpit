import { useEffect, useRef } from 'react';
import type { SetupToolName, SetupToolResult } from '@shared/setupCheck';
import type { TerminalBackend } from '@shared/settings';
import { Button, StateBlock } from '../ui';
import { AlertIcon, CheckIcon, FolderIcon, MinusIcon, RefreshIcon, ServerIcon } from '../ui/icons';
import { useSettingsStore } from '../settings';
import { isMacPlatform } from '../workspace/tabShortcuts';
import { addLocalProject, openAddRemote } from './addProject';
import { useWelcomeStore } from './welcomeStore';

/** How a tool's lookup reads: found, missing and needed (warn), or missing and optional. */
export type ToolTone = 'found' | 'needed' | 'optional';

export interface ToolLine {
  tone: ToolTone;
  /** "Found · …" or "Not found · …": what the tool is for, or what its absence affects. */
  text: string;
}

const usesTmux = (backend: TerminalBackend): boolean => backend !== 'cockpit-mux';

/**
 * What each tool's result means for this profile (docs/design/ui-ux-revamp.md, "First run"). Only git, and tmux
 * while a tmux terminal backend is chosen, are needed; the rest are optional (one panel or one harness each).
 */
export function toolLine(name: SetupToolName, found: boolean, backend: TerminalBackend): ToolLine {
  switch (name) {
    case 'git':
      return found
        ? { tone: 'found', text: 'Found · Changes, diffs and worktrees use it' }
        : { tone: 'needed', text: 'Not found · Changes, diffs and worktrees need it' };
    case 'tmux':
      if (usesTmux(backend)) {
        return found
          ? { tone: 'found', text: 'Found · terminals use it' }
          : { tone: 'needed', text: 'Not found · terminals cannot start without it (or choose Cockpit mux in Preferences)' };
      }
      return found
        ? { tone: 'found', text: 'Found · used only by the tmux terminal backends' }
        : { tone: 'optional', text: 'Not found · optional, Cockpit mux runs terminals without it' };
    case 'br':
      return found
        ? { tone: 'found', text: 'Found · the Workgraph panel uses it' }
        : { tone: 'optional', text: 'Not found · optional, needed only for the Workgraph panel' };
    case 'claude':
      return found
        ? { tone: 'found', text: 'Found · Claude terminal windows use it' }
        : { tone: 'optional', text: 'Not found · optional, needed for Claude in a terminal window (the agent pane has its own)' };
    case 'codex':
      return found
        ? { tone: 'found', text: 'Found · Codex sessions use it' }
        : { tone: 'optional', text: 'Not found · optional, Codex sessions are unavailable until it is installed' };
    case 'pi':
      return found
        ? { tone: 'found', text: 'Found · Pi sessions use it' }
        : { tone: 'optional', text: 'Not found · optional, Pi sessions are unavailable until it is installed' };
  }
}

const TONE_ICON: Record<ToolTone, JSX.Element> = {
  found: <CheckIcon className="text-added" />,
  needed: <AlertIcon className="text-warn" />,
  optional: <MinusIcon className="text-dim" />,
};

function ToolRow({ tool, backend }: { tool: SetupToolResult; backend: TerminalBackend }): JSX.Element {
  const line = toolLine(tool.name, tool.path !== null, backend);
  return (
    <li
      data-setup-tool={tool.name}
      data-setup-tone={line.tone}
      className="flex h-[34px] items-center gap-[8px] border-b border-edge px-[12px] last:border-b-0"
    >
      {TONE_ICON[line.tone]}
      <span className="w-[72px] shrink-0 font-mono text-[12px] font-semibold text-fg-strong">{tool.name}</span>
      <span className={`min-w-0 flex-1 truncate text-[12px] ${line.tone === 'found' ? 'text-fg' : 'text-dim'}`} title={line.text}>
        {line.text}
      </span>
      {tool.path ? (
        <span className="min-w-0 max-w-[40%] truncate font-mono text-[11px] text-dim" title={tool.path}>
          {tool.path}
        </span>
      ) : null}
    </li>
  );
}

/** The setup check's list, its loading and error states, and "Check again". */
function SetupCheck(): JSX.Element {
  const setup = useWelcomeStore((s) => s.setup);
  const load = useWelcomeStore((s) => s.setupLoad);
  const error = useWelcomeStore((s) => s.setupError);
  const check = useWelcomeStore((s) => s.check);
  const backend = useSettingsStore((s) => s.settings.terminalBackend);
  const checking = load === 'checking';

  let body: JSX.Element;
  if (load === 'error' && !setup) {
    body = (
      <div className="h-[160px]">
        <StateBlock
          kind="error"
          title="Could not run the setup check"
          detail={error ?? undefined}
          actions={[{ label: 'Retry', onAction: () => void check(), primary: true }]}
        />
      </div>
    );
  } else if (!setup) {
    body = (
      <div className="h-[160px]">
        <StateBlock kind="loading" title="Looking for tools…" />
      </div>
    );
  } else {
    body = (
      <ul aria-label="Setup check" aria-busy={checking || undefined} className="rounded border border-edge-strong bg-bg">
        {setup.tools.map((t) => (
          <ToolRow key={t.name} tool={t} backend={backend} />
        ))}
      </ul>
    );
  }
  const found = setup ? setup.tools.filter((t) => t.path !== null).length : 0;
  return (
    <section aria-labelledby="setup-check-title" className="mt-[24px] flex flex-col gap-[8px]">
      <div className="flex items-center gap-[8px]">
        <h2 id="setup-check-title" className="text-[11px] font-semibold uppercase tracking-wide text-dim">
          Setup check on this computer
        </h2>
        <span className="flex-1" />
        <Button size="sm" variant="ghost" disabled={checking} onClick={() => void check()}>
          <RefreshIcon size={12} />
          {checking ? 'Checking…' : 'Check again'}
        </Button>
      </div>
      {body}
      {setup && load === 'error' ? (
        <p role="alert" className="text-[12px] text-removed">
          Could not check again: {error}
        </p>
      ) : null}
      {/* The outcome is announced once per check, not per row. */}
      <span aria-live="polite" aria-atomic="true" className="sr-only" data-setup-announcement>
        {setup && load === 'ready' ? `Setup check: ${found} of ${setup.tools.length} tools found` : ''}
      </span>
    </section>
  );
}

/**
 * The first-run welcome (docs/design/ui-ux-revamp.md, "First run"; mockup design/mockups/ux-revamp/09-first-run.html):
 * the window's body while main lists no projects, unless the user hid it. Two first actions (choose a local folder,
 * add a project on a host over SSH) and the setup check: the tools the app starts by name, whether main found each
 * on its PATH, and what a missing one affects. Nothing is installed; adding the first project replaces it with the
 * workbench. Hiding it is remembered (welcomeStore); the top bar's "Show welcome" brings it back.
 */
export function Welcome(): JSX.Element {
  const check = useWelcomeStore((s) => s.check);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const mac = isMacPlatform();

  useEffect(() => {
    void check();
    // The welcome is the whole window: start keyboard users on its first action, unless focus is already somewhere.
    if (document.activeElement === null || document.activeElement === document.body) {
      primaryRef.current?.focus({ preventScroll: true });
    }
  }, [check]);

  return (
    <main aria-labelledby="welcome-title" data-welcome className="h-full min-h-0 overflow-auto bg-bg">
      <div className="mx-auto flex w-full max-w-[680px] flex-col px-[24px] py-[48px]">
        <h1 id="welcome-title" className="text-[15px] font-semibold text-fg-strong">
          Welcome to Agent Cockpit
        </h1>
        <p className="mt-[4px] text-[13px] text-dim">
          Terminals, coding agents and the files they change, side by side, on this computer and on your hosts.
        </p>
        <div className="mt-[16px] grid grid-cols-2 gap-[12px]">
          <section aria-labelledby="welcome-local" className="flex flex-col gap-[4px] rounded border border-edge-strong bg-panel p-[16px]">
            <h2 id="welcome-local" className="flex items-center gap-[8px] text-[13px] font-semibold text-fg-strong">
              <FolderIcon />
              Open a local folder
            </h2>
            <p className="mb-[8px] flex-1 text-[12px] text-dim">Start a project in a directory on this computer.</p>
            <Button
              ref={primaryRef}
              size="lg"
              variant="primary"
              className="self-start"
              onClick={() => void addLocalProject().catch(() => {})}
            >
              Choose folder…
            </Button>
          </section>
          <section aria-labelledby="welcome-host" className="flex flex-col gap-[4px] rounded border border-edge-strong bg-panel p-[16px]">
            <h2 id="welcome-host" className="flex items-center gap-[8px] text-[13px] font-semibold text-fg-strong">
              <ServerIcon />
              Add a host
            </h2>
            <p className="mb-[8px] flex-1 text-[12px] text-dim">
              Work on a repository on another machine over SSH. Host aliases from your SSH config work.
            </p>
            <Button size="lg" className="self-start" onClick={openAddRemote}>
              Add host…
            </Button>
          </section>
        </div>
        <SetupCheck />
        <div className="mt-[12px] flex flex-wrap items-center gap-x-[12px] gap-y-[4px] text-[11px] text-dim">
          <span>
            <kbd className="rounded-sm border border-edge-strong px-[4px] font-mono text-[10px]">{mac ? '⌘,' : 'Ctrl+,'}</kbd>{' '}
            Preferences
          </span>
          <span>
            <kbd className="rounded-sm border border-edge-strong px-[4px] font-mono text-[10px]">{mac ? '⇧⌘L' : 'Ctrl+Shift+L'}</kbd>{' '}
            Logs
          </span>
          <span>Tools are looked up on your login shell&apos;s PATH. Nothing is installed.</span>
          <span className="flex-1" />
          <Button size="sm" variant="ghost" onClick={() => useWelcomeStore.getState().dismiss()}>
            Hide this welcome
          </Button>
        </div>
      </div>
    </main>
  );
}
