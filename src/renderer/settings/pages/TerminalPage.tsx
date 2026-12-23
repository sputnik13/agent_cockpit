/**
 * Terminal: behaviour, the backend and renderer, Cockpit mux scrollback, and the advanced tmux switches.
 *
 * The backend is changed with a button, never a live select: switching ends terminals (switchTerminalBackend
 * closes this project's terminals and ends every tmux session on this computer's cockpit socket; each remote host
 * then ends the other backend's panes when it next connects, after main's own confirm). Switching to Cockpit mux
 * also makes main end each connected remote project's tmux control session at once (electron/main/providers/
 * terminalBackendChange.ts). The confirm here says so before anything ends; main's per-host confirm is unchanged.
 */
import { useRef, useState } from 'react';
import {
  MUX_SCROLLBACK_LINES_MAX,
  MUX_SCROLLBACK_LINES_MIN,
  TERMINAL_BACKEND_OPTIONS,
  TERMINAL_RENDERER_OPTIONS,
  type TerminalBackend,
  type TerminalRenderer,
} from '@shared/settings';
import { Button, ConfirmDialog, DropdownMenu } from '../../ui';
import { ChevronDownIcon } from '../../ui/icons';
import { agentCockpit, useProjectsStore } from '../../providerClient';
import { switchTerminalBackend, switchTerminalRenderer } from '../../terminal/backendSwitch';
import { useSettingsStore } from '../settingsStore';
import { NumberSettingRow, SettingRow, Switch } from '../SettingRow';
import { BoolRow, SelectRow, type RowComponents } from './rows';

/** What each backend is, in one line, for the menu and the row. */
export const BACKEND_DESCRIPTION: Record<TerminalBackend, string> = {
  'session-per-tab': 'One tmux session for each terminal tab.',
  'control-mode': 'One tmux session per project; its windows are the tabs and its panes the splits.',
  'cockpit-mux': "The app's own multiplexer, on this computer and on remote hosts.",
};

const labelOf = (b: TerminalBackend): string => TERMINAL_BACKEND_OPTIONS.find((o) => o.value === b)?.label ?? b;

/** What ending the sessions will take, read when the confirm opens. Null while it is read or when it cannot be. */
interface EndingCounts {
  sessions: number;
  windows: number;
  terminals: number;
}

async function readEnding(): Promise<EndingCounts | null> {
  // The active project's terminals (what `switchTerminalBackend` closes), named explicitly.
  const activeId = useProjectsStore.getState().activeId;
  try {
    const [sessions, terminals] = await Promise.all([
      agentCockpit.sessions.list(),
      activeId ? agentCockpit.terminal.list(activeId).catch(() => [] as string[]) : Promise.resolve([] as string[]),
    ]);
    return {
      sessions: sessions.length,
      windows: sessions.reduce((n, s) => n + s.windows, 0),
      terminals: terminals.length,
    };
  } catch {
    return null;
  }
}

const plural = (n: number, one: string, many = `${one}s`): string => `${String(n)} ${n === 1 ? one : many}`;

function BackendRow(): JSX.Element {
  const backend = useSettingsStore((s) => s.settings.terminalBackend);
  const [target, setTarget] = useState<TerminalBackend | null>(null);
  const [ending, setEnding] = useState<EndingCounts | null>(null);
  const [busy, setBusy] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);

  const choose = (next: TerminalBackend): void => {
    if (next === backend) return;
    setEnding(null);
    setTarget(next);
    void readEnding().then(setEnding);
  };
  const confirm = (): void => {
    if (!target) return;
    setBusy(true);
    void switchTerminalBackend(target).finally(() => {
      setBusy(false);
      setTarget(null);
    });
  };

  return (
    <SettingRow
      id="terminalBackend"
      description={
        <>
          Now: <span className="font-semibold text-fg">{labelOf(backend)}</span>. {BACKEND_DESCRIPTION[backend]}{' '}
          Changing it ends running terminals; the confirm lists which.
        </>
      }
    >
      {() => (
        <>
          <DropdownMenu
            label="Terminal backend"
            trigger={
              <Button ref={buttonRef} aria-haspopup="menu">
                Change backend…
                <ChevronDownIcon size={12} />
              </Button>
            }
            items={[
              { type: 'label' as const, label: 'Switch to' },
              ...TERMINAL_BACKEND_OPTIONS.map((o) => ({
                label: o.label,
                description: BACKEND_DESCRIPTION[o.value as TerminalBackend],
                checked: o.value === backend,
                disabled: o.value === backend,
                title: 'In use now',
                onSelect: () => choose(o.value as TerminalBackend),
              })),
            ]}
          />
          <ConfirmDialog
            open={target !== null}
            onOpenChange={(open) => {
              if (!open && !busy) setTarget(null);
            }}
            title={`Switch terminals to ${target ? labelOf(target) : ''}?`}
            keepLabel={`Keep ${labelOf(backend)}`}
            confirmLabel={busy ? 'Switching…' : 'End terminals and switch'}
            busy={busy}
            onConfirm={confirm}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              buttonRef.current?.focus();
            }}
          >
            <p>What ends:</p>
            <ul className="mt-[4px] list-disc pl-[20px]">
              <li data-ending="sessions">
                {ending
                  ? `Every tmux session the app runs on this computer: ${plural(ending.sessions, 'session')} with ${plural(ending.windows, 'window')}.`
                  : 'Every tmux session the app runs on this computer.'}
              </li>
              <li data-ending="terminals">
                {ending && ending.terminals > 0
                  ? `The ${plural(ending.terminals, 'terminal')} open in this project, and what runs in them.`
                  : 'The terminals open in this project, and what runs in them.'}
              </li>
              {target === 'cockpit-mux' && (
                <li data-ending="remote-control">
                  The tmux control session of each connected remote project, now (tmux control mode is not used under
                  Cockpit mux).
                </li>
              )}
              <li>
                On each remote host, the terminals of the other backend, when its project next connects. The app asks
                again on that host before it ends them.
              </li>
            </ul>
            <p className="mt-[8px] text-dim">Projects, files and layouts are kept.</p>
          </ConfirmDialog>
        </>
      )}
    </SettingRow>
  );
}

/**
 * The renderer rebuilds terminals at once only under tmux control mode (switchTerminalRenderer re-acquires the
 * control session); Cockpit mux reads it when a terminal is created and session per tab always draws with DOM,
 * so the tag shows on control mode only.
 */
function RendererRow(): JSX.Element {
  const renderer = useSettingsStore((s) => s.settings.terminalRenderer);
  const backend = useSettingsStore((s) => s.settings.terminalBackend);
  return (
    <SelectRow
      id="terminalRenderer"
      value={renderer}
      options={TERMINAL_RENDERER_OPTIONS}
      width="w-[260px]"
      tags={backend === 'control-mode' ? ['rebuilds-now'] : []}
      onChange={(v) => void switchTerminalRenderer(v as TerminalRenderer)}
    />
  );
}

/**
 * Keep scrollback across restarts. Turning it off erases the stored content on each host as soon as that host's
 * daemon receives the setting (main sends it before every topology read, create and reattach), so it asks first;
 * turning it on does not.
 */
function MuxPersistRow(): JSX.Element {
  const persist = useSettingsStore((s) => s.settings.muxPersistScrollback);
  const set = useSettingsStore((s) => s.set);
  const [asking, setAsking] = useState(false);
  const switchRef = useRef<HTMLButtonElement>(null);
  return (
    <SettingRow id="muxPersistScrollback">
      {(ids) => (
        <>
          <Switch
            ref={switchRef}
            ids={ids}
            checked={persist}
            onChange={(next) => {
              if (next) void set({ muxPersistScrollback: true });
              else setAsking(true);
            }}
          />
          <ConfirmDialog
            open={asking}
            onOpenChange={setAsking}
            title="Stop keeping Cockpit mux scrollback?"
            keepLabel="Keep storing it"
            confirmLabel="Stop and erase stored scrollback"
            onConfirm={() => {
              setAsking(false);
              void set({ muxPersistScrollback: false });
            }}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              switchRef.current?.focus();
            }}
          >
            <p>What is erased:</p>
            <ul className="mt-[4px] list-disc pl-[20px]">
              <li data-erased="on-screen">
                The terminal content Cockpit mux stored on the host of the project on screen, within a moment.
              </li>
              <li data-erased="elsewhere">
                The same on every other host, when a project there receives the setting: when you switch to it, open
                a terminal in it, or it next connects.
              </li>
            </ul>
            <p className="mt-[8px] text-dim">
              Open terminals keep what they show and their scrollback for now; it is not stored again until this is
              turned back on.
            </p>
          </ConfirmDialog>
        </>
      )}
    </SettingRow>
  );
}

function MuxScrollbackRow(): JSX.Element {
  const lines = useSettingsStore((s) => s.settings.muxScrollbackLines);
  const set = useSettingsStore((s) => s.set);
  return (
    <NumberSettingRow
      id="muxScrollbackLines"
      value={lines}
      min={MUX_SCROLLBACK_LINES_MIN}
      max={MUX_SCROLLBACK_LINES_MAX}
      unit="lines"
      onCommit={(n) => void set({ muxScrollbackLines: n })}
    />
  );
}

export const TERMINAL_ROWS: RowComponents = {
  followTerminalCwd: () => <BoolRow id="followTerminalCwd" />,
  byobuKeybindings: () => <BoolRow id="byobuKeybindings" />,
  terminalBackend: BackendRow,
  terminalRenderer: RendererRow,
  muxScrollbackLines: MuxScrollbackRow,
  muxPersistScrollback: MuxPersistRow,
  tmuxPauseMode: () => <BoolRow id="tmuxPauseMode" />,
  tmuxFormatSubscriptions: () => <BoolRow id="tmuxFormatSubscriptions" />,
  deterministicSessionNames: () => <BoolRow id="deterministicSessionNames" />,
};
