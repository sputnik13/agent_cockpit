/**
 * A remote project's status as a projection of its host's status and its own link,
 * and the walk of its machine along legal edges only (no new ConnectionMachine edge).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionState, ConnectionStatus } from '../types';
import { createConnectionMachine, type ConnectionMachine } from '../connectionMachine';
import { HOST_CONNECTION_LOST } from './hostConnection';
import { applyProjectStatus, projectStatus, type ProjectPhase } from './projectStatus';

const host = (state: ConnectionState, detail?: string): ConnectionStatus => ({
  state,
  since: '',
  ...(detail ? { detail } : {}),
});

describe('projectStatus', () => {
  const cases: Array<
    [ProjectPhase, ConnectionStatus, ConnectionState, ConnectionState, string | undefined]
  > = [
    ['idle', host('connected'), 'connected', 'disconnected', undefined],
    ['failed', host('connected'), 'disconnected', 'failed', 'boom'],
    ['connecting', host('connecting'), 'disconnected', 'connecting', undefined],
    ['connecting', host('connected'), 'connecting', 'connecting', undefined],
    ['connecting', host('failed', 'auth refused'), 'disconnected', 'failed', 'auth refused'],
    ['ready', host('connected'), 'connected', 'connected', undefined],
    ['ready', host('disconnected'), 'connected', 'disconnected', HOST_CONNECTION_LOST],
    ['ready', host('connected'), 'disconnected', 'disconnected', HOST_CONNECTION_LOST],
  ];
  it.each(cases)('phase %s, host %o, link %s -> %s', (phase, h, link, state, detail) => {
    const out = projectStatus({
      phase,
      detail: phase === 'failed' ? 'boom' : undefined,
      host: h,
      link,
    });
    expect(out.state).toBe(state);
    expect(out.detail).toBe(detail);
  });

  it('an idle project reports why it left', () => {
    expect(
      projectStatus({
        phase: 'idle',
        detail: HOST_CONNECTION_LOST,
        host: host('disconnected'),
        link: 'disconnected',
      }),
    ).toEqual({ state: 'disconnected', detail: HOST_CONNECTION_LOST });
  });
});

describe('applyProjectStatus walks legal edges only', () => {
  let machine: ConnectionMachine;
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    machine = createConnectionMachine('p');
  });
  const states = (): string[] => {
    const seen: string[] = [];
    machine.subscribe((s) => seen.push(s.state));
    return seen;
  };

  it('connects only from connecting', () => {
    const seen = states();
    applyProjectStatus(machine, { state: 'connected' });
    expect(machine.current().state).toBe('disconnected');
    applyProjectStatus(machine, { state: 'connecting' });
    applyProjectStatus(machine, { state: 'connected' });
    expect(seen).toEqual(['connecting', 'connected']);
  });

  it('never replaces the reconnecting overlay with connected', () => {
    machine.toConnecting();
    machine.toConnected();
    machine.toReconnecting();
    applyProjectStatus(machine, { state: 'connected' });
    expect(machine.current().state).toBe('reconnecting');
  });

  it('a loss while reconnecting ends failed with the loss detail, never stranded', () => {
    machine.toConnecting();
    machine.toConnected();
    machine.toReconnecting();
    applyProjectStatus(machine, { state: 'disconnected', detail: HOST_CONNECTION_LOST });
    expect(machine.current()).toMatchObject({ state: 'failed', detail: HOST_CONNECTION_LOST });
  });

  it('a loss while connected or connecting is a disconnect with the detail', () => {
    machine.toConnecting();
    applyProjectStatus(machine, { state: 'disconnected', detail: HOST_CONNECTION_LOST });
    expect(machine.current()).toMatchObject({
      state: 'disconnected',
      detail: HOST_CONNECTION_LOST,
    });
    machine.toConnecting();
    machine.toConnected();
    applyProjectStatus(machine, { state: 'disconnected', detail: HOST_CONNECTION_LOST });
    expect(machine.current()).toMatchObject({
      state: 'disconnected',
      detail: HOST_CONNECTION_LOST,
    });
  });

  it('a failure while connecting is failed; a failed project stays failed on disconnect', () => {
    machine.toConnecting();
    applyProjectStatus(machine, { state: 'failed', detail: 'auth refused' });
    expect(machine.current()).toMatchObject({ state: 'failed', detail: 'auth refused' });
    applyProjectStatus(machine, { state: 'disconnected' });
    expect(machine.current().state).toBe('failed');
    applyProjectStatus(machine, { state: 'connecting' });
    expect(machine.current().state).toBe('connecting');
  });
});
