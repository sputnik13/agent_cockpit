import { useEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { ProfileTerminalInput } from '@shared/agent/launchProfiles';
import { useSettingsStore } from '../settings/settingsStore';
import { minimumContrastRatioFor, xtermThemeFor } from '../terminal/xtermThemes';
import { decodeOsc52Write } from '../terminal/paneRenderer/osc52';

export function ProfileSignInTerminal({ label, chunks, send, leave }: {
  label: string;
  chunks: string[];
  send(input: ProfileTerminalInput): void;
  leave(): void;
}): JSX.Element {
  const container = useRef<HTMLDivElement | null>(null);
  const terminal = useRef<Terminal | null>(null);
  const sendRef = useRef(send);
  sendRef.current = send;
  const leaveRef = useRef(leave);
  leaveRef.current = leave;

  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const settings = useSettingsStore.getState().settings;
    const term = new Terminal({
      theme: xtermThemeFor(settings),
      minimumContrastRatio: minimumContrastRatioFor(settings),
      fontSize: settings.fontSize,
      scrollback: 0,
      screenReaderMode: true,
      // Only the owned sign-in action opens provider links.
      linkHandler: { activate: () => undefined },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown' || event.key !== 'F6') return true;
      event.preventDefault();
      leaveRef.current();
      return false;
    });
    const input = term.onData((data) => sendRef.current({ data }));
    const clipboard = term.parser.registerOscHandler(52, (data) => {
      const text = decodeOsc52Write(data);
      if (text !== null) void navigator.clipboard?.writeText(text).catch(() => undefined);
      return true;
    });
    term.open(element);
    terminal.current = term;
    const observer = new ResizeObserver(() => {
      const size = fit.proposeDimensions();
      if (!size || size.cols < 10 || size.rows < 4) return;
      const cols = Math.min(size.cols, 300);
      const rows = Math.min(size.rows, 160);
      term.resize(cols, rows);
      sendRef.current({ cols, rows });
    });
    observer.observe(element);
    term.focus();
    return () => {
      observer.disconnect();
      clipboard.dispose();
      input.dispose();
      terminal.current = null;
      term.dispose();
    };
  }, []);

  useEffect(() => {
    for (const chunk of chunks) terminal.current?.write(Uint8Array.from(atob(chunk), (value) => value.charCodeAt(0)));
  }, [chunks]);

  return <div ref={container} data-profile-sign-in-terminal role="region" aria-label={label} aria-keyshortcuts="F6"
    className="ac-term min-h-0 min-w-0 flex-1 overflow-hidden rounded border border-edge p-1"
    onKeyDown={(event) => event.stopPropagation()} />;
}
