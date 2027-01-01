/**
 * Keyboard: a read-only list of the app's shortcuts, as registered today (docs/design/unified-tabs.md
 * "Shortcuts", docs/ARCHITECTURE.md "Keyboard Shortcuts"). Nothing here changes a key. "Primary" is Command on
 * macOS and Control elsewhere.
 */
import { Fragment, useEffect, useState } from 'react';
import { COMPOSER_KEY_SET_OPTIONS } from '@shared/settings';
import { Button } from '../../ui';
import { agentCockpit, useProjectsStore } from '../../providerClient';
import { ipcErrorText } from '../../providerClient/ipcError';
import { usePromptHistoryStore } from '../../agent/composerKeys/promptHistoryStore';
import { useComposerKeySetStore } from '../../agent/composerKeys/keySetStore';
import { isMacPlatform } from '../../workspace/tabShortcuts';
import { useSettingsStore } from '../settingsStore';
import { SettingRow, Switch } from '../SettingRow';
import { SelectFor, type RowComponents } from './rows';

interface Chord {
  primary?: boolean;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  key: string;
}

interface Shortcut {
  action: string;
  chords: Chord[];
  /** Read as "then": a prefix followed by a key. */
  sequence?: boolean;
  note?: string;
}

interface ShortcutGroup {
  label: string;
  items: Shortcut[];
}

/** Off macOS Ctrl+E and Ctrl+R in an agent message box are its end of line and search (Readline keys). */
const EDIT_REVIEW_NOTE =
  typeof navigator !== 'undefined' && !isMacPlatform() ? 'not from an agent message box with Readline keys' : null;

const P = (key: string, more: Omit<Chord, 'key' | 'primary'> = {}): Chord => ({ primary: true, key, ...more });

export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    label: 'Anywhere',
    items: [
      { action: 'Open Preferences', chords: [P(',')], note: 'also while typing; not behind another dialog' },
      { action: 'Open the Logs window', chords: [P('L', { shift: true })], note: 'also while typing or behind a dialog' },
      { action: 'Go to project 1 to 9', chords: [P('1–9')] },
      { action: 'Edit view', chords: [P('E')], ...(EDIT_REVIEW_NOTE ? { note: EDIT_REVIEW_NOTE } : {}) },
      { action: 'Review view', chords: [P('R')], ...(EDIT_REVIEW_NOTE ? { note: EDIT_REVIEW_NOTE } : {}) },
      { action: 'Focus the terminal', chords: [{ ctrl: true, key: '`' }] },
      { action: 'New terminal', chords: [P('T')], note: 'at once, on the active tab’s host and in its folder' },
      { action: 'New agent…', chords: [P('T', { shift: true })], note: 'opens the New agent dialog' },
      { action: 'Choose the agent', chords: [{ alt: true, key: '1–4' }], note: 'in the New agent dialog' },
      { action: 'Next tab that needs you', chords: [P('J', { shift: true })] },
    ],
  },
  {
    label: 'In a terminal',
    items: [
      { action: 'Split right', chords: [P('D')] },
      { action: 'Split down', chords: [P('D', { shift: true })] },
      { action: 'Move to the pane in a direction', chords: [P('Arrow', { alt: true })] },
      { action: 'Previous or next tab', chords: [P('[', { shift: true }), P(']', { shift: true })] },
      { action: 'Zoom the pane', chords: [P('Z', { shift: true })] },
      { action: 'Close the window', chords: [P('W')], note: 'Cockpit mux' },
      { action: 'Ask an agent about the selection', chords: [P('K', { shift: true })], note: 'with a selection' },
    ],
  },
  {
    label: 'Byobu-style keys (Terminal, when on)',
    items: [
      { action: 'Zoom, next tab, previous tab, send Ctrl+a', chords: [{ ctrl: true, key: 'A' }, { key: 'z n p a' }], sequence: true },
      { action: 'Move to the pane in a direction', chords: [{ shift: true, key: 'Arrow' }] },
    ],
  },
  {
    label: 'Elsewhere',
    items: [
      { action: 'Find in the Content panel', chords: [P('F')] },
      { action: 'Open or close the Subagents area', chords: [P('B', { shift: true })], note: 'in an agent pane' },
    ],
  },
];

/** A chord in this platform's notation: ⌃⌥⇧⌘K on macOS, Ctrl+Alt+Shift+K elsewhere. */
export function chordText(c: Chord, isMac: boolean): string {
  if (isMac) {
    return `${c.ctrl ? '⌃' : ''}${c.alt ? '⌥' : ''}${c.shift ? '⇧' : ''}${c.primary ? '⌘' : ''}${c.key}`;
  }
  return [c.ctrl || c.primary ? 'Ctrl' : null, c.alt ? 'Alt' : null, c.shift ? 'Shift' : null, c.key]
    .filter(Boolean)
    .join('+');
}

function Keys({ s, isMac }: { s: Shortcut; isMac: boolean }): JSX.Element {
  return (
    <span className="flex flex-wrap items-center justify-end gap-[4px]">
      {s.chords.map((c, i) => (
        <Fragment key={i}>
          {i > 0 ? <span className="text-[11px] text-dim">{s.sequence ? 'then' : 'or'}</span> : null}
          <kbd className="rounded-sm border border-edge-strong bg-panel-2 px-[4px] font-mono text-[11px] text-fg">
            {chordText(c, isMac)}
          </kbd>
        </Fragment>
      ))}
    </span>
  );
}

function ShortcutsRow(): JSX.Element {
  const isMac = isMacPlatform();
  const byobu = useSettingsStore((s) => s.settings.byobuKeybindings);
  return (
    <SettingRow id="shortcuts" stacked>
      {() => (
        <div className="flex w-full flex-col gap-[12px]">
          {SHORTCUT_GROUPS.map((g) => (
            <table key={g.label} className="w-full border-collapse text-[12px]">
              <caption className="pb-[4px] text-left text-[11px] font-semibold uppercase tracking-wide text-dim">
                {g.label}
                {g.label.startsWith('Byobu') ? <span className="ml-[8px] normal-case">({byobu ? 'on' : 'off'})</span> : null}
              </caption>
              <thead className="sr-only">
                <tr>
                  <th scope="col">Action</th>
                  <th scope="col">Keys</th>
                </tr>
              </thead>
              <tbody>
                {g.items.map((s) => (
                  <tr key={s.action} className="border-b border-edge last:border-b-0">
                    <th scope="row" className="py-[4px] pr-[8px] text-left font-normal text-fg">
                      {s.action}
                      {s.note ? <span className="ml-[8px] text-dim">({s.note})</span> : null}
                    </th>
                    <td className="py-[4px]">
                      <Keys s={s} isMac={isMac} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ))}
        </div>
      )}
    </SettingRow>
  );
}

/** Not a setting of `config.json`: main keeps it in the profile's database (an older build's save cannot drop it). */
function ComposerKeysRow(): JSX.Element {
  const value = useComposerKeySetStore((s) => s.keySet);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void useComposerKeySetStore.getState().load();
  }, []);
  return (
    <SettingRow id="composerKeys" below={error ? <p className="text-[12px] text-removed">{error}</p> : null}>
      {() => (
        <SelectFor
          id="composerKeys"
          value={value}
          options={COMPOSER_KEY_SET_OPTIONS}
          onChange={(v) => {
            setError(null);
            useComposerKeySetStore
              .getState()
              .set(v === 'system' ? 'system' : 'readline')
              .catch((e: unknown) => setError(`Could not save the setting: ${ipcErrorText(e)}`));
          }}
          width="w-[240px]"
        />
      )}
    </SettingRow>
  );
}

/** Not a setting of `config.json`: main keeps it in the profile's database (an older build's save cannot turn it on). */
function RememberSentMessagesRow(): JSX.Element {
  const [remember, setRemember] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => agentCockpit.promptHistory.remember())
      .then((r) => {
        if (live) setRemember(r);
      })
      .catch((e: unknown) => {
        if (live) setError(`Could not read the setting: ${ipcErrorText(e)}`);
      });
    return () => {
      live = false;
    };
  }, []);
  return (
    <SettingRow id="rememberSentMessages" below={error ? <p className="text-[12px] text-removed">{error}</p> : null}>
      {(ids) => (
        <Switch
          ids={ids}
          checked={remember ?? false}
          onChange={(v) => {
            setError(null);
            setRemember(v);
            void Promise.resolve()
              .then(() => agentCockpit.promptHistory.setRemember(v))
              .then(setRemember)
              .catch((e: unknown) => {
                setRemember(!v);
                setError(`Could not save the setting: ${ipcErrorText(e)}`);
              });
          }}
        />
      )}
    </SettingRow>
  );
}

function ClearSentMessagesRow(): JSX.Element {
  const projectId = useProjectsStore((s) => s.activeId);
  const label = useProjectsStore((s) => s.projects?.find((p) => p.id === s.activeId)?.label ?? null);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const clear = (target: { projectId: string } | { all: true }, what: string): void => {
    setDone(null);
    setError(null);
    void Promise.resolve()
      .then(() => agentCockpit.promptHistory.clear(target))
      .then(() => {
        usePromptHistoryStore.getState().forget('all' in target ? undefined : target.projectId);
        setDone(`Cleared ${what}.`);
      })
      .catch((e: unknown) => setError(`Could not clear: ${ipcErrorText(e)}`));
  };
  return (
    <SettingRow
      id="clearSentMessages"
      below={
        error ? (
          <p className="text-[12px] text-removed">{error}</p>
        ) : done ? (
          <p role="status" className="text-[12px] text-dim">
            {done}
          </p>
        ) : null
      }
    >
      {() => (
        <span className="flex flex-wrap justify-end gap-[8px]">
          <Button
            disabled={!projectId}
            title={projectId ? undefined : 'No project is on screen'}
            onClick={() => projectId && clear({ projectId }, label ? `the history of ${label}` : "this project's history")}
          >
            {label ? `Clear ${label}` : 'Clear this project'}
          </Button>
          <Button onClick={() => clear({ all: true }, 'the history of every project')}>Clear all projects</Button>
        </span>
      )}
    </SettingRow>
  );
}

export const KEYBOARD_ROWS: RowComponents = {
  shortcuts: ShortcutsRow,
  composerKeys: ComposerKeysRow,
  rememberSentMessages: RememberSentMessagesRow,
  clearSentMessages: ClearSentMessagesRow,
};
