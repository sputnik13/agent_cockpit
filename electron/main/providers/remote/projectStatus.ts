/**
 * A remote project's connection status as a projection of its host's status
 * (docs/ARCHITECTURE.md "Connection State Machine"): the host's `ConnectionMachine`
 * is the one owner of link state; a project's own machine stores the projected
 * result plus the control-channel / mux-bridge reconnect overlay, and its link
 * edges are driven only through {@link applyProjectStatus}.
 *
 *   project not taking part (never connected, disconnected, lost) -> disconnected
 *   its last connect failed                                       -> failed (detail)
 *   connecting: host failed                                       -> failed (host detail)
 *               otherwise                                         -> connecting
 *   ready:      host not connected                                -> disconnected (host connection lost)
 *               its own transport not up                          -> disconnected
 *               otherwise                                         -> connected (or the overlay)
 *
 * The overlay (`reconnecting`, and the `failed` a reattach that gave up leaves)
 * belongs to the channel managers; the projection never overrides it with
 * `connected`. The machine's edges are unchanged: a lost link while `reconnecting`
 * (which has no edge to `disconnected`) ends `failed`, never stuck.
 */
import type { ConnectionMachine } from '../connectionMachine';
import type { ConnectionState, ConnectionStatus } from '../types';
import { HOST_CONNECTION_LOST } from './hostConnection';

/** How far the project itself is in using its host. */
export type ProjectPhase = 'idle' | 'connecting' | 'ready' | 'failed';

export interface ProjectStatusInput {
  phase: ProjectPhase;
  /** The failure of the last connect (phase `failed`), or why the project left (phase `idle`). */
  detail?: string | undefined;
  host: ConnectionStatus;
  /** The project's own transport (its long-lived channels). */
  link: ConnectionState;
}

export interface ProjectedStatus {
  state: ConnectionState;
  detail?: string | undefined;
}

export function projectStatus(input: ProjectStatusInput): ProjectedStatus {
  switch (input.phase) {
    case 'idle':
      return { state: 'disconnected', detail: input.detail };
    case 'failed':
      return { state: 'failed', detail: input.detail };
    case 'connecting':
      if (input.host.state === 'failed') return { state: 'failed', detail: input.host.detail };
      return { state: 'connecting' };
    case 'ready':
      if (input.host.state !== 'connected')
        return { state: 'disconnected', detail: HOST_CONNECTION_LOST };
      if (input.link !== 'connected')
        return { state: 'disconnected', detail: HOST_CONNECTION_LOST };
      return { state: 'connected' };
  }
}

/**
 * Move `machine` toward `target` along legal edges only. `connected` never
 * replaces the overlay; a loss while `reconnecting` ends `failed` with the loss's
 * detail (there is no reconnecting -> disconnected edge, by design).
 */
export function applyProjectStatus(machine: ConnectionMachine, target: ProjectedStatus): void {
  const current = machine.current().state;
  if (current === target.state) return;
  switch (target.state) {
    case 'connected':
      if (current === 'connecting') machine.toConnected();
      return;
    case 'connecting':
      if (current === 'disconnected' || current === 'failed') machine.toConnecting();
      return;
    case 'disconnected':
      if (current === 'reconnecting') machine.toFailed(target.detail ?? 'disconnected');
      else if (current === 'connecting' || current === 'connected')
        machine.toDisconnected(target.detail);
      return;
    case 'failed':
      if (current === 'connecting' || current === 'reconnecting') machine.toFailed(target.detail);
      else if (current === 'connected') machine.toDisconnected(target.detail);
      return;
    case 'reconnecting':
      if (current === 'connected') machine.toReconnecting(target.detail);
      return;
  }
}
