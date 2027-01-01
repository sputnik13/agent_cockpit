/**
 * The agent pane's slim header (identity, one status indicator, setup
 * controls) and the session setup panel it toggles. A setup with something that
 * did not load keeps a warning flag on the header while the panel is closed.
 */
import { forwardRef, type ReactNode, type Ref } from 'react';
import type { AgentView } from '@shared/agent/fold';
import { unknownHarness, type AgentSetup, type HarnessId, type McpAction } from '@shared/agent/types';
import {
  codexPermissionsDangerous,
  codexPresetOf,
  codexReviewerOf,
  isCodexApprovalPolicy,
  isCodexSandbox,
  isDangerousPermission,
  PERMISSION_LABELS,
  permissionTone,
  PERMISSION_SETTING,
} from '@shared/agent/permissions';
import { AGY_LEVEL_LABELS, agyShownLevelUnsafe } from '@shared/agent/agy';
import { cn } from '../ui';
import type { AgentPaneSlice } from './agentStore';
import { AlertIcon, CircleIcon, CloseIcon, DotIcon, ForkIcon, LockIcon, SlidersIcon, SpinGlyph, TerminalIcon } from '../ui/icons';
import { SubagentsButton, type SubagentsButtonProps } from './SubagentParts';

type Session = NonNullable<AgentView['session']>;

interface StatusLook {
  label: string;
  glyph: ReactNode;
  className?: string;
}

/** The single status indicator: a glyph and a word (never colour alone). */
export function statusOf(slice: AgentPaneSlice | undefined): StatusLook {
  const spin = <SpinGlyph />;
  const hollow = <CircleIcon size={12} />;
  if (!slice || !slice.loaded) return { label: 'Loading', glyph: spin };
  if (slice.absent) return { label: 'Not attached', glyph: hollow };
  if (slice.restoring) return { label: 'Restoring', glyph: spin };
  if (slice.link === 'connecting') return { label: 'Connecting', glyph: spin };
  if (slice.link === 'not-running') return { label: 'Not running', glyph: hollow };
  if (slice.link === 'other-profile') return { label: 'Other profile', glyph: <LockIcon size={12} /> };
  switch (slice.view.state) {
    case 'waiting':
      return { label: 'Needs you', glyph: <DotIcon size={12} className="animate-pulse" />, className: 'text-warn' };
    case 'running':
      return { label: 'Working', glyph: spin, className: 'text-fg' };
    case 'starting':
      return { label: 'Starting', glyph: spin };
    case 'idle':
      return { label: 'Ready', glyph: <DotIcon size={12} className="text-added" /> };
    case 'ended':
      return { label: 'Ended', glyph: hollow };
  }
}

/** The sandbox value of a reported sandbox policy type (`dangerFullAccess` -> `danger-full-access`). */
const sandboxValue = (type: string): string => type.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** A permission value as shown: its label, with the harness's own word after it when they differ. */
export function permissionText(value: string): string {
  const label = PERMISSION_LABELS[value];
  return label ? `${label} (${value})` : value;
}

/**
 * A Codex session's applied permissions as one name: Codex's preset when the reported approval
 * policy, sandbox and reviewer are exactly one, else `Custom (<policy>, <sandbox>, <reviewer>)` with
 * the values as reported (never a preset's name). A missing reviewer (an older view) means `user`.
 */
export function codexAppliedPermissions(setup: AgentSetup): { text: string; preset: string | null; danger: boolean } {
  const policy = setup.permissionMode;
  const sandbox = setup.sandbox ? sandboxValue(setup.sandbox) : 'unknown';
  const reviewer = setup.reviewer === undefined ? 'user' : (codexReviewerOf(setup.reviewer) ?? setup.reviewer);
  const preset =
    isCodexApprovalPolicy(policy) && isCodexSandbox(sandbox) && (reviewer === 'user' || reviewer === 'auto_review')
      ? codexPresetOf({ approvalPolicy: policy, sandbox, approvalsReviewer: reviewer })
      : null;
  return {
    text: preset?.label ?? `Custom (${policy}, ${sandbox}, ${reviewer})`,
    preset: preset?.id ?? null,
    danger: codexPermissionsDangerous({ approvalPolicy: policy, sandbox, approvalsReviewer: reviewer }),
  };
}

/**
 * The session's permission mode when it is not today's default, as the header shows it: what the
 * harness reports it runs with, never what was asked for. Null at the default.
 */
export function permissionBadge(setup: AgentSetup, harness: HarnessId | null): { text: string; danger: boolean } | null {
  switch (harness) {
    case 'codex': {
      const applied = codexAppliedPermissions(setup);
      return applied.preset === 'ask' ? null : { text: applied.text, danger: applied.danger };
    }
    // A session whose harness is not known yet reads as Claude did before there was a choice.
    case null:
    case 'claude': {
      const mode = setup.permissionMode;
      if (!mode || !permissionTone(PERMISSION_SETTING.claude, mode)) return null;
      return { text: PERMISSION_LABELS[mode] ?? mode, danger: isDangerousPermission(mode) };
    }
    // Pi has no approval step: the badge always says which tools it was started with, `unsafe` at the full level.
    case 'pi': {
      const mode = setup.permissionMode;
      return { text: PERMISSION_LABELS[mode] ?? mode, danger: mode !== 'tools-read-only' };
    }
    // agy reports its shown level as a label: none at Ask, `unsafe` at Skip permissions and once agy acted without
    // asking at a level that asks (its own settings decided).
    case 'agy': {
      const shown = setup.permissionMode;
      if (!shown || shown === AGY_LEVEL_LABELS.default) return null;
      // A label that is none of the levels is shown unsafe: the header never calls an unknown level safe.
      const known = (Object.values(AGY_LEVEL_LABELS) as string[]).includes(shown);
      return { text: shown, danger: !known || agyShownLevelUnsafe(shown) };
    }
    // Ask is the one level a grok session runs at: no badge.
    case 'grok':
      return null;
    default:
      return unknownHarness(harness);
  }
}

/** The setup panel's permission row: its label and what it says. */
function permissionField(setup: AgentSetup, harness: HarnessId | null): { label: string; text: ReactNode } {
  switch (harness) {
    case 'codex':
      return {
        label: 'Permissions',
        text: (
          <>
            {codexAppliedPermissions(setup).text}
            <span className="text-dim">
              {` (approvals ${setup.permissionMode}${setup.sandbox ? `, sandbox ${sandboxValue(setup.sandbox)}` : ''}, reviewer ${setup.reviewer ?? 'user'})`}
            </span>
          </>
        ),
      };
    case null:
    case 'claude':
      return { label: 'Approvals', text: permissionText(setup.permissionMode) };
    case 'pi':
      return { label: 'Tools', text: `${PERMISSION_LABELS[setup.permissionMode] ?? setup.permissionMode} (Pi does not ask before a tool)` };
    case 'agy':
      return { label: 'Permissions', text: `${setup.permissionMode} (agy's own settings on this host can allow an action before the pane is asked)` };
    case 'grok':
      return { label: 'Permissions', text: `${setup.permissionMode} (grok's own permission rules on this host can allow an action before the pane is asked)` };
    default:
      return unknownHarness(harness);
  }
}

const basename = (p: string): string => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;

const HEADER_BUTTON =
  'inline-flex h-6 shrink-0 items-center justify-center gap-1 rounded border px-1.5 text-[length:calc(var(--mono-size)*0.92)] outline-none transition-colors ' +
  'focus-ring';

export const SessionHeader = forwardRef<
  HTMLButtonElement,
  {
    name: string;
    cwd: string | null;
    /** The branch of `cwd` (a worktree's), when known. */
    branch?: string | null;
    slice: AgentPaneSlice | undefined;
    session: Session | null;
    hasSetup: boolean;
    setupOpen: boolean;
    setupId: string;
    onToggleSetup: () => void;
    /**
     * Two views of one session: present only where this session can also run as the harness TUI in a terminal
     * tab. `busy` while a switch is in progress (the control is disabled, never clickable twice).
     */
    twoViews?: { onSwitch: () => void; busy: boolean; label: string };
    /** The Subagents area's disclosure button: present only when the session has a subagent (or the area is open). */
    subagents?: SubagentsButtonProps & { buttonRef: Ref<HTMLButtonElement> };
    /**
     * Fork into a new tab: present only where the session reports `capabilities.fork`. `blocked` says why it cannot
     * fork now (a turn runs, no conversation yet); the button is then disabled with that as its tooltip.
     */
    fork?: { onFork: () => void; busy: boolean; blocked: string | null };
  }
>(function SessionHeader({ name, cwd, branch, slice, session, hasSetup, setupOpen, setupId, onToggleSetup, twoViews, subagents, fork }, setupRef) {
  const status = statusOf(slice);
  const missing = session?.setup.notLoaded.length ?? 0;
  const badge = session ? permissionBadge(session.setup, session.harness) : null;
  return (
    <header className="flex h-8 shrink-0 items-center gap-2 border-b border-edge bg-panel px-2.5 text-[length:calc(var(--mono-size)*0.92)]">
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="shrink-0 font-medium text-fg">{name}</span>
        {cwd ? (
          <span className="min-w-0 truncate text-dim" title={cwd}>
            <span aria-hidden>· </span>
            <span className="sr-only">in </span>
            {basename(cwd)}
          </span>
        ) : null}
        {cwd && branch ? (
          <span className="min-w-0 shrink-0 truncate text-dim" title={`branch ${branch}`} data-agent-branch>
            <span aria-hidden>· </span>
            <span className="sr-only">branch </span>
            {branch}
          </span>
        ) : null}
        <span
          className="shrink-0 rounded-sm border border-warn/40 px-1.5 text-[length:calc(var(--mono-size)*0.77)] leading-4 text-warn/90"
          title="Experimental. Not resource-limited: local agents have no memory or process limit."
        >
          experimental<span className="@max-2xl:hidden"> · not resource-limited</span>
        </span>
      </div>
      {badge ? (
        <span
          className={cn(
            'flex min-w-0 shrink items-center gap-1 truncate rounded-sm border px-1.5 text-[length:calc(var(--mono-size)*0.85)] leading-4',
            badge.danger ? 'border-warn/60 text-warn' : 'border-edge text-dim',
          )}
          title={`Permissions: ${badge.text}`}
          data-agent-permission={badge.danger ? 'danger' : 'changed'}
        >
          {badge.danger ? <AlertIcon size={11} /> : null}
          <span className="sr-only">Permissions: </span>
          <span className="truncate">{badge.text}</span>
        </span>
      ) : null}
      <span
        className={cn('flex shrink-0 items-center gap-1.5 text-dim', status.className)}
        role="status"
        data-agent-state
      >
        {status.glyph}
        {status.label}
      </span>
      {subagents ? (
        <SubagentsButton
          ref={subagents.buttonRef}
          className={HEADER_BUTTON}
          list={subagents.list}
          open={subagents.open}
          controls={subagents.controls}
          unseenFailed={subagents.unseenFailed}
          shortcut={subagents.shortcut}
          onToggle={subagents.onToggle}
        />
      ) : null}
      {fork ? (
        <button
          type="button"
          aria-label="Fork into a new tab"
          title={fork.blocked ?? 'Fork into a new tab: the conversation so far, in the same directory, with the same permissions'}
          // Not `disabled`: a disabled button shows no tooltip, and the tooltip says why it cannot fork now.
          aria-disabled={fork.busy || fork.blocked !== null}
          onClick={() => {
            if (!fork.busy && fork.blocked === null) fork.onFork();
          }}
          data-agent-fork
          className={cn(HEADER_BUTTON, 'border-transparent text-dim hover:bg-elev hover:text-fg aria-disabled:opacity-50')}
        >
          {fork.busy ? <SpinGlyph /> : <ForkIcon />}
          <span className="@max-lg:hidden">Fork</span>
        </button>
      ) : null}
      {twoViews ? (
        <button
          type="button"
          aria-label={twoViews.label}
          title={twoViews.label}
          disabled={twoViews.busy}
          onClick={twoViews.onSwitch}
          data-agent-two-views
          className={cn(HEADER_BUTTON, 'border-transparent text-dim hover:bg-elev hover:text-fg disabled:opacity-50')}
        >
          {twoViews.busy ? <SpinGlyph /> : <TerminalIcon />}
          <span className="@max-lg:hidden">Terminal view</span>
        </button>
      ) : null}
      {hasSetup ? (
        <button
          ref={setupRef}
          type="button"
          aria-expanded={setupOpen}
          aria-controls={setupId}
          aria-label={missing ? `Session setup: ${missing} not loaded` : 'Session setup'}
          title={missing ? `Session setup: ${missing} did not load` : 'Session setup'}
          onClick={onToggleSetup}
          data-agent-setup-toggle
          className={cn(
            HEADER_BUTTON,
            missing
              ? 'border-warn/50 bg-warn/10 text-warn hover:bg-warn/20'
              : 'border-transparent text-dim hover:bg-elev hover:text-fg',
            setupOpen && !missing && 'bg-elev text-fg',
          )}
        >
          {missing ? <AlertIcon /> : <SlidersIcon />}
          {missing ? (
            <span aria-hidden>
              {missing}
              <span className="@max-lg:hidden"> not loaded</span>
            </span>
          ) : null}
        </button>
      ) : null}
    </header>
  );
});

function Field({ label, children, tone }: { label: string; children: ReactNode; tone?: 'warn' }): JSX.Element {
  return (
    <>
      <dt className={cn('text-dim', tone === 'warn' && 'text-warn')}>{label}</dt>
      <dd className={cn('min-w-0 break-words', tone === 'warn' && 'text-warn')}>{children}</dd>
    </>
  );
}

const list = (items: string[] | undefined, none: string, unknown = 'not reported yet'): string =>
  items === undefined ? unknown : items.join(', ') || none;

function McpButton({ label, text, onClick }: { label: string; text: string; onClick: () => void }): JSX.Element {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="rounded border border-edge px-1.5 text-[length:calc(var(--mono-size)*0.85)] text-dim outline-none hover:border-edge-strong hover:bg-elev hover:text-fg focus-ring"
    >
      {text}
    </button>
  );
}

/** The window's saved launch profile and what the harness reported about its setup. */
export function SetupPanel({
  id,
  session,
  launchProfile,
  onClose,
  onMcp,
  onSignIn,
}: {
  id: string;
  session: Session | null;
  launchProfile?: { key: string; host: string };
  onClose: () => void;
  /** Given only when the harness can enable, disable and reconnect MCP servers. */
  onMcp?: (server: string, action: McpAction) => void;
  /**
   * Given only when the session can sign in to an MCP server (`capabilities.mcpSignIn`): a server that needs a sign-in
   * gets Sign in, which the harness runs (its page opens in the system browser). Only on the user's click.
   */
  onSignIn?: (server: string) => void;
}): JSX.Element {
  const s = session?.setup;
  return (
    <section
      id={id}
      aria-label="Session setup"
      className="max-h-[45%] shrink-0 overflow-y-auto border-b border-edge bg-panel px-3 py-2 text-[length:calc(var(--mono-size)*0.92)]"
      data-agent-setup
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="mb-1.5 flex items-center gap-2">
        <span className="font-medium text-fg">Session setup</span>
        <button
          type="button"
          aria-label="Close session setup"
          onClick={onClose}
          className={cn(HEADER_BUTTON, 'ml-auto border-transparent text-dim hover:bg-elev hover:text-fg')}
        >
          <CloseIcon size={12} />
        </button>
      </div>
      {s?.notLoaded.length ? (
        <div className="mb-2 rounded border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-warn" role="note">
          <div className="flex items-center gap-1.5 font-medium">
            <AlertIcon />
            Did not load
          </div>
          <ul className="mt-0.5 list-disc pl-6">
            {s.notLoaded.map((why) => (
              <li key={why} className="break-words">
                {why}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1 @max-xs:grid-cols-1 @max-xs:gap-y-0">
        {launchProfile ? <Field label="Launch profile"><span className="font-mono">{launchProfile.key}</span> on {launchProfile.host}</Field> : null}
        {session && s ? (
          <>
            <Field label="Model">{session.model ?? s.model ?? 'not reported'}</Field>
            <Field label={permissionField(s, session.harness).label}>{permissionField(s, session.harness).text}</Field>
            {s.writableRoots ? <Field label="Writes">{s.writableRoots.join(', ') || 'nowhere'}</Field> : null}
            {s.network === undefined ? null : <Field label="Network">{s.network ? 'on' : 'off'}</Field>}
            <Field label="Settings">{s.settingSources.join(', ') || 'none'}</Field>
            <Field label="Instructions">{list(s.instructionFiles, 'none')}</Field>
            <Field label="Skills">{s.skills ?? 'not reported yet'}</Field>
            <Field label="Hooks">{s.hooks ?? 'not reported'}</Field>
            <Field label="Plugins">{list(s.plugins, 'none')}</Field>
            <Field label="MCP servers">
              {s.mcp.length ? (
                <ul>
                  {s.mcp.map((m) => (
                    <li key={m.name} className="flex flex-wrap items-baseline gap-x-2 break-words">
                      <span>
                        {m.name} <span className="text-dim">({m.state})</span>
                      </span>
                      {onSignIn && m.state === 'needs sign-in' ? (
                        <span className="flex gap-1.5" data-agent-mcp-sign-in={m.name}>
                          <McpButton label={`Sign in to ${m.name} in your browser`} text="Sign in" onClick={() => onSignIn(m.name)} />
                        </span>
                      ) : null}
                      {onMcp ? (
                        <span className="flex gap-1.5" data-agent-mcp={m.name}>
                          {m.state === 'disabled' ? (
                            <McpButton label={`Enable ${m.name}`} text="Enable" onClick={() => onMcp(m.name, 'enable')} />
                          ) : (
                            <>
                              <McpButton label={`Reconnect ${m.name}`} text="Reconnect" onClick={() => onMcp(m.name, 'reconnect')} />
                              <McpButton label={`Disable ${m.name}`} text="Disable" onClick={() => onMcp(m.name, 'disable')} />
                            </>
                          )}
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : (
                'none reported'
              )}
            </Field>
            <Field label="Not supported here">{s.unsupported.join(', ') || 'nothing'}</Field>
            <Field label="Resources">not resource-limited: local agents have no memory or process limit</Field>
          </>
        ) : null}
      </dl>
      {!session ? <p className="mt-1 text-dim">Harness setup details appear after the agent connects.</p> : null}
    </section>
  );
}
