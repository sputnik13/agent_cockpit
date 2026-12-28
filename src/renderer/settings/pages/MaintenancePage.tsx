/**
 * Maintenance: the settings file, the Logs window, and the danger zone. Each destructive action sits behind the
 * destructive confirm, which lists what ends or is lost before anything changes.
 */
import { useEffect, useRef, useState } from 'react';
import { CODEX_PRESETS, codexPresetOf, DEFAULT_AGENT_PERMISSIONS, DEFAULT_CODEX_REVIEWER, newlyDangerous } from '@shared/agent/permissions';
import { DEFAULT_SETTINGS, type AppSettings } from '@shared/settings';
import { Button, ConfirmDialog, openLogs } from '../../ui';
import { agentCockpit } from '../../providerClient';
import { ipcErrorText } from '../../providerClient/ipcError';
import { useConsentStore } from '../../agent/consentStore';
import { isMacPlatform } from '../../workspace/tabShortcuts';
import { useSettingsStore } from '../settingsStore';
import { SettingRow } from '../SettingRow';
import { resetAllPatch } from '../settingsCatalog';
import type { RowComponents } from './rows';

/** The settings file's path with the home directory as `~`, read once per dialog. */
export function useSettingsFilePath(): string | null {
  const [path, setPath] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    // Started inside a promise, so a bridge that fails throws into the catch below, not into the render.
    void Promise.all([
      Promise.resolve().then(() => window.api.settings.filePath()),
      Promise.resolve()
        .then(() => window.api.homeDir())
        .catch(() => ''),
    ])
      .then(([p, home]) => {
        if (live) setPath(home && p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p);
      })
      .catch(() => {
        if (live) setPath(null);
      });
    return () => {
      live = false;
    };
  }, []);
  return path;
}

/** The file manager's name on this platform. */
export const revealLabel = (): string => (isMacPlatform() ? 'Reveal in Finder' : 'Show in folder');

/** Reveal the settings file (or another file `run` reveals); a failure is said where the button is. */
export function useReveal(run: () => Promise<void> = () => window.api.settings.reveal()): {
  reveal: () => void;
  error: string | null;
} {
  const [error, setError] = useState<string | null>(null);
  return {
    error,
    reveal: () => {
      setError(null);
      Promise.resolve()
        .then(run)
        .catch((e: unknown) => setError(`Could not show the file: ${ipcErrorText(e)}`));
    },
  };
}

function SettingsFileRow(): JSX.Element {
  const path = useSettingsFilePath();
  const { reveal, error } = useReveal();
  return (
    <SettingRow
      id="settingsFile"
      description={
        <>
          Where these settings are stored:{' '}
          <span className="break-all font-mono text-fg" data-settings-path>
            {path ?? '…'}
          </span>
        </>
      }
      below={error ? <p role="alert" className="mt-[4px] text-[12px] text-removed">{error}</p> : null}
    >
      {() => <Button onClick={reveal}>{revealLabel()}</Button>}
    </SettingRow>
  );
}

function LogsRow(): JSX.Element {
  const { reveal, error } = useReveal(() => window.api.logs.reveal());
  return (
    <SettingRow id="logs" below={error ? <p role="alert" className="mt-[4px] text-[12px] text-removed">{error}</p> : null}>
      {() => (
        <>
          <Button onClick={reveal}>Reveal log file</Button>
          <Button onClick={() => openLogs()}>Open Logs</Button>
        </>
      )}
    </SettingRow>
  );
}

/** A danger-zone row: an outlined danger button that opens the confirm. */
function DangerRow({
  id,
  button,
  title,
  keepLabel,
  confirmLabel,
  busyLabel,
  body,
  run,
  result,
  disabledReason,
}: {
  id: string;
  button: string;
  title: string;
  keepLabel: string;
  confirmLabel: string;
  busyLabel: string;
  body: JSX.Element;
  /** Resolves with the line to show under the row afterwards. */
  run: () => Promise<string>;
  result?: string | null;
  /** Why the button is off (nothing to act on); the button is on when absent. */
  disabledReason?: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(result ?? null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  return (
    <SettingRow
      id={id}
      below={outcome ? <p role="status" className="mt-[4px] text-[12px] text-fg">{outcome}</p> : null}
    >
      {() => (
        <>
          <Button
            ref={buttonRef}
            variant="danger"
            disabled={disabledReason !== undefined}
            {...(disabledReason ? { title: disabledReason } : {})}
            onClick={() => setOpen(true)}
          >
            {button}
          </Button>
          <ConfirmDialog
            open={open}
            onOpenChange={(next) => {
              if (!busy) setOpen(next);
            }}
            title={title}
            keepLabel={keepLabel}
            confirmLabel={busy ? busyLabel : confirmLabel}
            busy={busy}
            onConfirm={() => {
              setBusy(true);
              void run()
                .then(setOutcome, (e: unknown) => setOutcome(`It did not finish: ${ipcErrorText(e)}`))
                .finally(() => {
                  setBusy(false);
                  setOpen(false);
                });
            }}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              buttonRef.current?.focus();
            }}
          >
            {body}
          </ConfirmDialog>
        </>
      )}
    </SettingRow>
  );
}

function MuxShutdownRow(): JSX.Element {
  return (
    <DangerRow
      id="muxShutdown"
      button="Shut down…"
      title="Shut down Cockpit mux?"
      keepLabel="Keep it running"
      confirmLabel="Shut down"
      busyLabel="Shutting down…"
      body={
        <ul className="list-disc pl-[20px]">
          <li>
            The Cockpit mux daemon of every open project stops. A daemon that still holds live sessions refuses and keeps
            running; end those terminals first.
          </li>
          <li>A stopped daemon does not start again until its project reconnects, so those projects have no Cockpit mux terminals until then.</li>
          <li>A daemon that is not running is not started just to stop it.</li>
        </ul>
      }
      run={async () => {
        const { failedProjectIds, refusedProjectIds, stopped, unreached } = await agentCockpit.muxSessions.shutdown();
        return failedProjectIds.length > 0
          ? `Could not stop the mux daemon for ${String(failedProjectIds.length)} project(s).`
          : refusedProjectIds.length > 0
            ? 'The Cockpit mux daemon still has live terminals; close them and try again.'
            : stopped
            ? 'Cockpit mux daemons stopped.'
            : unreached
              ? 'The Cockpit mux daemon was not reached; it may still be running.'
              : 'No running Cockpit mux daemon was found.';
      }}
    />
  );
}

function ForgetConsentRow(): JSX.Element {
  const entries = useConsentStore((s) => s.entries);
  return (
    <DangerRow
      id="forgetConsent"
      button="Forget all…"
      {...(entries.length === 0 ? { disabledReason: 'No directory is approved.' } : {})}
      title="Forget every approved directory?"
      keepLabel="Keep them"
      confirmLabel={`Forget ${String(entries.length)} ${entries.length === 1 ? 'directory' : 'directories'}`}
      busyLabel="Forgetting…"
      body={
        <>
          <p>
            {entries.length === 0
              ? 'No directory is approved now.'
              : `${String(entries.length)} approved ${entries.length === 1 ? 'directory is' : 'directories are'} forgotten. An agent asks again before it starts in one.`}
          </p>
          <p className="mt-[8px] text-dim">Running agent sessions keep running.</p>
        </>
      }
      run={async () => {
        // One approval at a time through main's consent channel, the only writer of approvals.
        const store = useConsentStore.getState();
        for (const e of [...store.entries]) await store.remove(e);
        const left = useConsentStore.getState();
        if (left.error) throw new Error(left.error);
        return left.entries.length === 0 ? 'Every approved directory was forgotten.' : `${String(left.entries.length)} could not be forgotten.`;
      }}
    />
  );
}

/** What resetting the Cockpit mux scrollback does to open panes, when it changes anything. */
export function scrollbackResetLine(current: number, fallback: number): string | null {
  if (current === fallback) return null;
  const n = (v: number): string => v.toLocaleString('en-US');
  return current > fallback
    ? `Cockpit mux scrollback goes down from ${n(current)} to ${n(fallback)} lines: open panes drop their older lines as soon as their project receives it (within a moment for the project on screen).`
    : `Cockpit mux scrollback goes up from ${n(current)} to ${n(fallback)} lines, for open panes too, as soon as their project receives it.`;
}

/**
 * What Reset all says when the shipped permission defaults hold a dangerous value the profile does not hold now
 * (Codex Auto-review, once the user moved off it). The dialog's own confirm then is the confirm main asks for.
 */
export function permissionsResetLine(current: AppSettings['agentPermissions']): string | null {
  if (newlyDangerous(DEFAULT_AGENT_PERMISSIONS, current).length === 0) return null;
  const d = DEFAULT_AGENT_PERMISSIONS.codex;
  const preset = codexPresetOf({ ...d, approvalsReviewer: d.approvalsReviewer ?? DEFAULT_CODEX_REVIEWER }) ?? CODEX_PRESETS[0]!;
  return `New Codex sessions start with ${preset.label} again: ${preset.description}.`;
}

function ResetAllRow(): JSX.Element {
  const lines = useSettingsStore((s) => s.settings.muxScrollbackLines);
  const scrollbackLine = scrollbackResetLine(lines, DEFAULT_SETTINGS.muxScrollbackLines);
  const permissionsLine = useSettingsStore((s) => permissionsResetLine(s.settings.agentPermissions));
  return (
    <DangerRow
      id="resetAll"
      button="Reset…"
      title="Reset all preferences?"
      keepLabel="Keep my preferences"
      confirmLabel="Reset to defaults"
      busyLabel="Resetting…"
      body={
        <>
          <p>
            Every preference goes back to its default, including the agent permission defaults (new sessions start at
            Auto).
          </p>
          {permissionsLine ? (
            <p className="mt-[8px] text-warn" data-reset-permissions>
              {permissionsLine}
            </p>
          ) : null}
          {scrollbackLine ? (
            <p className="mt-[8px]" data-reset-scrollback>
              {scrollbackLine}
            </p>
          ) : null}
          <p className="mt-[8px] text-dim">
            Kept: the terminal backend and renderer, approved directories, projects, hosts and layouts.
          </p>
        </>
      }
      run={async () => {
        const store = useSettingsStore.getState();
        // Confirmed only when this dialog named the dangerous default it goes back to (read before the reset).
        const confirmed = permissionsResetLine(store.settings.agentPermissions) !== null;
        const ok = await store.set(resetAllPatch());
        const permissionsOk = await store.setAgentPermissions(DEFAULT_AGENT_PERMISSIONS, confirmed);
        if (!ok || !permissionsOk) throw new Error('some preferences were not saved; see the footer');
        return 'Preferences are back to their defaults.';
      }}
    />
  );
}

export const MAINTENANCE_ROWS: RowComponents = {
  settingsFile: SettingsFileRow,
  logs: LogsRow,
  muxShutdown: MuxShutdownRow,
  forgetConsent: ForgetConsentRow,
  resetAll: ResetAllRow,
};
