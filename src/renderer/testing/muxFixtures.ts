/**
 * Builders for the daemon's mux topology (`MuxTopologySnapshot` and its parts), so a test names only what
 * it asserts on and every pane carries the required `kind` and `hostRef`.
 */
import type {
  MuxPaneKind,
  MuxTopologyPane,
  MuxTopologySession,
  MuxTopologySnapshot,
  MuxTopologyWindow,
} from '@shared/providers/types';

export interface MuxPaneInit extends Partial<MuxTopologyPane> {
  paneId: string;
  key: string;
}

/** A live 80x24 pane. `kind` defaults to a terminal; an agent pane gets a `hostRef` unless one is given. */
export function muxPane(init: MuxPaneInit): MuxTopologyPane {
  const kind: MuxPaneKind = init.kind ?? 'terminal';
  return {
    sessionId: 's1',
    exited: false,
    cols: 80,
    rows: 24,
    actualCols: 80,
    actualRows: 24,
    ...init,
    kind,
    hostRef: init.hostRef !== undefined ? init.hostRef : kind === 'agent' ? `h/${init.key}` : null,
  };
}

export interface MuxWindowInit extends Partial<Omit<MuxTopologyWindow, 'panes'>> {
  windowId: string;
  panes: MuxTopologyPane[];
}

/** A window whose active pane is its first pane, unzoomed, with no layout tree. */
export function muxWindow(init: MuxWindowInit): MuxTopologyWindow {
  return {
    activePaneId: init.panes[0]?.paneId ?? null,
    zoomedPaneId: null,
    layout: null,
    ...init,
  };
}

export interface MuxSessionInit extends Partial<Omit<MuxTopologySession, 'windows'>> {
  sessionId?: string;
  windows: MuxTopologyWindow[];
}

/** A session ordered as its windows are listed, the first window active. */
export function muxSession(init: MuxSessionInit): MuxTopologySession {
  return {
    sessionId: 's1',
    windowOrder: init.windows.map((w) => w.windowId),
    activeWindowId: init.windows[0]?.windowId ?? null,
    ...init,
  };
}

export interface MuxSnapshotInit extends Partial<Omit<MuxTopologySnapshot, 'sessions'>> {
  sessions?: MuxTopologySession[];
}

export function muxSnapshot(init: MuxSnapshotInit = {}): MuxTopologySnapshot {
  const sessions = init.sessions ?? [];
  return {
    epoch: 'e',
    revision: 1,
    activeSessionId: sessions[0]?.sessionId ?? null,
    ...init,
    sessions,
  };
}
