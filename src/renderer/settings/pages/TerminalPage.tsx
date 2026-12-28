/**
 * Terminal: behaviour, the renderer and Cockpit mux scrollback.
 */
import { useRef, useState } from 'react';
import {
  MUX_SCROLLBACK_LINES_MAX,
  MUX_SCROLLBACK_LINES_MIN,
  TERMINAL_RENDERER_OPTIONS,
  type TerminalRenderer,
} from '@shared/settings';
import { ConfirmDialog } from '../../ui';
import { useSettingsStore } from '../settingsStore';
import { NumberSettingRow, SettingRow, Switch } from '../SettingRow';
import { BoolRow, SelectRow, type RowComponents } from './rows';

/** A terminal reads the renderer when it is created, so a change applies to terminals opened afterwards. */
function RendererRow(): JSX.Element {
  const renderer = useSettingsStore((s) => s.settings.terminalRenderer);
  const set = useSettingsStore((s) => s.set);
  return (
    <SelectRow
      id="terminalRenderer"
      value={renderer}
      options={TERMINAL_RENDERER_OPTIONS}
      width="w-[260px]"
      onChange={(v) => void set({ terminalRenderer: v as TerminalRenderer })}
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
  terminalRenderer: RendererRow,
  muxScrollbackLines: MuxScrollbackRow,
  muxPersistScrollback: MuxPersistRow,
};
