/**
 * "Composer keys" (docs/design/ui-pane-keybindings.md "Showing what is active"): the keys of the message box on this
 * platform, from the one binding table, grouped as the design's tables; a key that is off is listed dimmed with the
 * word "off" and why. Opened by F1 (and Command+/ on macOS) or the "Keys" button under the message box; Escape, C-g
 * or F1 closes it and the keyboard goes back to the message box.
 */
import { Fragment, useEffect, type MutableRefObject } from 'react';
import { Button, Dialog } from '../../ui';
import { useSettingsStore } from '../../settings/settingsStore';
import { isMacPlatform } from '../../workspace/tabShortcuts';
import { BINDINGS, chordLabel, type Binding, type KeyGroup } from './bindings';
import { useComposerKeySetStore } from './keySetStore';

const GROUPS: { group: KeyGroup; label: string }[] = [
  { group: 'move', label: 'Moving' },
  { group: 'edit', label: 'Deleting and yanking' },
  { group: 'history', label: 'History and search' },
  { group: 'flow', label: 'Flow' },
];

/** Keys the platform itself gives the message box, listed so the table is complete. Not claimed. */
const PLATFORM_ROWS: Record<KeyGroup, { label: string; mac: string[]; other: string[] }[]> = {
  move: [
    { label: 'Back, forward one word', mac: ['⌥←', '⌥→'], other: ['Ctrl+Left', 'Ctrl+Right'] },
    { label: 'Start of line', mac: [], other: ['Home'] },
  ],
  edit: [],
  history: [],
  flow: [],
};

function KeyCap({ children }: { children: string }): JSX.Element {
  return (
    <kbd className="rounded-sm border border-edge-strong bg-panel-2 px-[4px] font-mono text-[11px] text-fg">
      {children}
    </kbd>
  );
}

function Caps({ labels }: { labels: string[] }): JSX.Element {
  return (
    <span className="flex flex-wrap items-center justify-end gap-[4px]">
      {labels.map((l, i) => (
        <Fragment key={l}>
          {i > 0 ? <span className="text-[11px] text-dim">or</span> : null}
          <KeyCap>{l}</KeyCap>
        </Fragment>
      ))}
    </span>
  );
}

function rowsOf(group: KeyGroup, mac: boolean): Binding[] {
  return BINDINGS.filter((b) => b.group === group && (mac ? b.chords.mac : b.chords.other).length > 0);
}

export function CheatSheet({
  open,
  onClose,
  promptRef,
}: {
  open: boolean;
  onClose: () => void;
  promptRef: MutableRefObject<HTMLTextAreaElement | null>;
}): JSX.Element {
  const mac = isMacPlatform();
  const keySet = useComposerKeySetStore((s) => s.keySet);
  const byobu = useSettingsStore((s) => s.settings.byobuKeybindings);
  const system = keySet === 'system';
  // C-g and F1 close it as Escape does (the dialog's own keys are Radix's).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      const close = e.key === 'F1' || (e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'g');
      if (!close) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title="Composer keys"
      description="In a message box only. Terminal panes are unchanged."
      onCloseAutoFocus={(e) => {
        const box = promptRef.current;
        if (!box?.isConnected) return;
        e.preventDefault();
        box.focus();
      }}
      footer={
        <>
          <Button
            onClick={() => {
              onClose();
              useSettingsStore.getState().openAt('keyboard');
            }}
          >
            Keyboard preferences…
          </Button>
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-[12px]" data-composer-cheat-sheet>
        {system ? (
          <p className="text-[12px] text-dim" data-composer-cheat-system>
            The key set is System: the message box takes none of these keys and behaves as a plain text field. Choose
            Readline in Keyboard preferences to use them.
          </p>
        ) : null}
        {GROUPS.map(({ group, label }) => (
          <table key={group} className="w-full border-collapse text-[12px]">
            <caption className="pb-[4px] text-left text-[11px] font-semibold uppercase tracking-wide text-dim">
              {label}
            </caption>
            <thead className="sr-only">
              <tr>
                <th scope="col">Command</th>
                <th scope="col">Keys</th>
              </tr>
            </thead>
            <tbody>
              {rowsOf(group, mac).map((b) => {
                const on = !system && (mac ? b.on.mac : b.on.other);
                const why = mac ? b.offWhy?.mac : b.offWhy?.other;
                return (
                  <tr
                    key={b.command}
                    className={on ? 'border-b border-edge last:border-b-0' : 'border-b border-edge text-dim last:border-b-0'}
                    data-composer-key={b.command}
                    data-composer-key-on={on ? 'true' : 'false'}
                  >
                    <th scope="row" className={on ? 'py-[4px] pr-[8px] text-left font-normal text-fg' : 'py-[4px] pr-[8px] text-left font-normal'}>
                      {b.label}
                      {!on ? <span className="ml-[8px]">(off{why ? `: ${why}` : ''})</span> : null}
                    </th>
                    <td className="py-[4px]">
                      <Caps labels={(mac ? b.chords.mac : b.chords.other).map((c) => chordLabel(c, mac))} />
                    </td>
                  </tr>
                );
              })}
              {PLATFORM_ROWS[group]
                .filter((r) => (mac ? r.mac : r.other).length > 0)
                .map((r) => (
                  <tr key={r.label} className="border-b border-edge last:border-b-0">
                    <th scope="row" className="py-[4px] pr-[8px] text-left font-normal text-fg">
                      {r.label}
                      <span className="ml-[8px] text-dim">(the platform’s own)</span>
                    </th>
                    <td className="py-[4px]">
                      <Caps labels={mac ? r.mac : r.other} />
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        ))}
        <section aria-label="In terminal panes" className="text-[12px]">
          <h3 className="pb-[4px] text-[11px] font-semibold uppercase tracking-wide text-dim">In terminal panes</h3>
          <p className="text-fg">
            None of the keys above act in a terminal pane. There the app keeps its own chords (listed in Keyboard
            preferences){byobu ? ', the Byobu-style prefix (Ctrl+A)' : ''} and {mac ? '⌃`' : 'Ctrl+`'}; every other key
            goes to the program.
          </p>
        </section>
      </div>
    </Dialog>
  );
}
