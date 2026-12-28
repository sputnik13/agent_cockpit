import { useEffect, useRef, useState, type RefObject } from 'react';
import type { HostInfo } from '@shared/hosts';
import { useProjectsStore } from '../providerClient';
import { Button } from '../ui';
import { useHostsStore } from './hostsStore';
import { ipcErrorText } from '../providerClient/ipcError';

/**
 * A host row's one connection action, shared by the Hosts dialog and the All projects area's Hosts panel
 * (docs/design/ui-global-area.md "What lives in the All projects area": the panel repeats the dialog's rows). The
 * action fits the host's OWN state (`HostInfo.state`, main's `HostConnection`): Connect, Reconnect after a failure,
 * Disconnect while up (after saying what it does, with Keep connected focused). Projects stay 1:1 with a host, so
 * Connect connects every project on it without switching to one; a project that fails is named in the row.
 *
 * Focus follows the control that replaced the one that had it (the action, the confirm's Keep connected), and only
 * when the keyboard was in the row: nothing here takes focus on its own.
 */
export function hostProjectNames(ids: readonly string[]): string[] {
  const projects = useProjectsStore.getState().projects;
  return ids.map((id) => projects.find((p) => p.id === id)?.label ?? 'Unknown project');
}

export interface HostConnectAction {
  /** The action's control(s), or null when the host has none (this computer, a host with no project, a field open). */
  action: JSX.Element | null;
  /** True while Disconnect waits for its confirm. */
  confirming: boolean;
  setConfirming: (on: boolean) => void;
  /** The last action's failure, shown in the row (`role="alert"`). */
  problem: string | null;
  setProblem: (text: string | null) => void;
}

export function useHostConnectAction(
  host: HostInfo,
  opts: {
    /** Announce an outcome politely. */
    announce: (text: string) => void;
    /** The row: focus is moved back to the action only when the keyboard was in it. */
    rowRef: RefObject<HTMLElement>;
    /** False hides the action (the dialog hides it while a row field is open). */
    offered?: boolean;
  },
): HostConnectAction {
  const { announce, rowRef, offered = true } = opts;
  const connect = useHostsStore((s) => s.connect);
  const disconnect = useHostsStore((s) => s.disconnect);
  const [busy, setBusy] = useState<'connect' | 'disconnect' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // A pending target waits for its control to appear (the action is aria-disabled, never removed, while busy).
  const focusNext = useRef<'keep' | 'action' | null>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const actionRef = useRef<HTMLButtonElement>(null);

  const up = host.state === 'connected' || host.state === 'connecting' || host.state === 'reconnecting';

  const run = async (kind: 'connect' | 'disconnect'): Promise<void> => {
    // The control that started this (the action, or the confirm's Disconnect) is in the row: focus stays on the
    // row's action, which is one element across its states (busy is aria-disabled, never removed).
    if (rowRef.current?.contains(document.activeElement)) focusNext.current = 'action';
    setBusy(kind);
    setProblem(null);
    setConfirming(false);
    try {
      const result = kind === 'connect' ? await connect(host.hostId) : await disconnect(host.hostId);
      if (result.failures.length > 0) {
        const failed = hostProjectNames(result.failures.map((f) => f.projectId));
        const text = result.failures.map((f, i) => `${failed[i]}: ${f.message}`).join('; ');
        setProblem(`Could not ${kind} ${text}`);
        announce(`${host.name}: ${kind} failed for ${failed.join(', ')}`);
      } else {
        announce(kind === 'connect' ? `Connected ${host.name}` : `Disconnected ${host.name}`);
      }
    } catch (err) {
      const msg = ipcErrorText(err);
      setProblem(`Could not ${kind} ${host.name}: ${msg}`);
      announce(`${host.name}: ${kind} failed`);
    } finally {
      setBusy(null);
    }
  };

  let action: JSX.Element | null = null;
  // A host added without a project has nothing to connect yet.
  if (host.kind === 'remote' && offered && host.projectIds.length > 0) {
    if (confirming) {
      action = (
        <>
          <Button
            ref={keepRef}
            size="sm"
            onClick={() => {
              focusNext.current = 'action';
              setConfirming(false);
            }}
            aria-label={`Keep ${host.name} connected`}
          >
            Keep connected
          </Button>
          <Button size="sm" variant="danger" onClick={() => void run('disconnect')}>
            Disconnect
          </Button>
        </>
      );
    } else {
      const pending =
        busy === 'connect' || host.state === 'connecting' || host.state === 'reconnecting'
          ? 'Connecting…'
          : busy === 'disconnect'
            ? 'Disconnecting…'
            : null;
      const verb = up ? 'Disconnect' : host.state === 'failed' ? 'Reconnect' : 'Connect';
      action = (
        <Button
          ref={actionRef}
          size="sm"
          variant={pending || up ? 'default' : 'primary'}
          // Busy is announced and inert but keeps focus (a disabled button would drop it).
          aria-disabled={pending ? true : undefined}
          className={pending ? 'opacity-50' : undefined}
          aria-label={pending ? `${host.name}: ${pending}` : `${verb} ${host.name}`}
          data-host-action={pending ? 'pending' : verb.toLowerCase()}
          onClick={() => {
            if (pending) return;
            if (up) {
              focusNext.current = 'keep';
              setConfirming(true);
            } else void run('connect');
          }}
        >
          {pending ?? verb}
        </Button>
      );
    }
  }

  const shown = action !== null;
  useEffect(() => {
    const target = focusNext.current;
    if (!target) return;
    // The action went away (a row field opened, the host lost its projects): a pending move is dropped, so the
    // action coming back later never takes the keyboard from wherever the user went meanwhile.
    if (!shown) {
      focusNext.current = null;
      return;
    }
    const el = (target === 'keep' ? keepRef : actionRef).current;
    if (el) {
      el.focus();
      focusNext.current = null;
    }
  });

  return { action, confirming, setConfirming, problem, setProblem };
}

/** "2 projects: api, web", or how to give a host its first project. */
export function HostProjectsLine({ names }: { names: readonly string[] }): JSX.Element {
  return names.length === 0 ? (
    <div className="min-w-0 text-dim">No projects yet. Add a project on this host to connect it.</div>
  ) : (
    <div className="min-w-0 text-dim" data-host-projects>
      <span>{names.length === 1 ? '1 project: ' : `${names.length} projects: `}</span>
      <span className="text-fg">{names.join(', ')}</span>
    </div>
  );
}

/** What Disconnect does, said before it does it. */
export function HostDisconnectNote({ count }: { count: number }): JSX.Element {
  return (
    <p className="text-fg" data-host-disconnect-note>
      {count === 1 ? 'Its project disconnects' : `Its ${count} projects disconnect`}. Agent sessions and terminals keep
      running on the host and come back when you connect again.
    </p>
  );
}
