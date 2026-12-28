/**
 * The start rig the agy adapter suites share: an {@link AgyAdapter} started over {@link FakeAcpProxy}, with the
 * event list, the stop spy and the `flush`/`of` helpers every one of them used to define for itself. Test code only:
 * nothing in the app imports it. Each suite keeps a thin `setup` that adds what only it needs.
 */
import { vi } from 'vitest';
import type { AgyLevel } from '@shared/agent/agy';
import type { AgentEvent } from '@shared/agent/types';
import type { StartOptions } from '../adapter';
import type { BrokerClient } from '../broker';
import { AgyAdapter, type AgyAdapterOptions } from './adapter';
import type { AgyChoiceStore } from './choices';
import { FakeAcpProxy, type FakeOptions } from './fakeAcpProxy';

export const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r));
};

export const of = <T extends AgentEvent['type']>(events: AgentEvent[], type: T): Extract<AgentEvent, { type: T }>[] =>
  events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);

export interface AgyStart {
  sessionId?: string;
  level?: AgyLevel;
  allowBypass?: boolean;
  strictFallback?: boolean;
  settleWaitMs?: number;
  stateTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** Absent: the adapter's own default store (the shared one). */
  choices?: AgyChoiceStore;
  /** What the stop-only stand-in client's `stop` does. */
  stop?: () => Promise<void>;
  /** A client of the suite's own (it still gets `stop` as the returned spy, which is not wired into it). */
  client?: BrokerClient;
  /** More fields on the start options' `broker`. */
  broker?: Record<string, unknown>;
  /** More adapter options (`now`, `debug`). */
  adapter?: Partial<AgyAdapterOptions>;
  onEvent?: (e: AgentEvent, a: AgyAdapter) => void;
}

export interface AgyRig {
  adapter: AgyAdapter;
  t: FakeAcpProxy;
  events: AgentEvent[];
  stop: ReturnType<typeof vi.fn>;
  client: BrokerClient;
  started: Promise<void>;
}

/** Start an adapter over a fresh {@link FakeAcpProxy}; a rejected start is left to the test's `await rig.started`. */
export function startAgy(opts: FakeOptions = {}, start: AgyStart = {}): AgyRig {
  const t = new FakeAcpProxy(opts);
  const events: AgentEvent[] = [];
  const stop = vi.fn(start.stop ?? (async () => {}));
  const client = start.client ?? ({ stop } as unknown as BrokerClient);
  const adapter = new AgyAdapter({
    transport: () => t,
    version: async () => '1.6.1',
    settleWaitMs: start.settleWaitMs ?? 50,
    stateTimeoutMs: start.stateTimeoutMs ?? 200,
    ...(start.choices ? { choices: start.choices } : {}),
    ...(start.requestTimeoutMs ? { requestTimeoutMs: start.requestTimeoutMs } : {}),
    ...start.adapter,
  });
  const so = {
    cwd: '/w',
    ...(start.level ? { permissions: { agyLevel: start.level } } : {}),
    broker: {
      client,
      id: 'broker-1',
      from: 0,
      sessionId: start.sessionId ?? '',
      ...(start.allowBypass ? { allowBypass: true } : {}),
      ...(start.strictFallback ? { strictFallback: true } : {}),
      ...start.broker,
    },
  } as StartOptions;
  const started = adapter.start(so, (e) => {
    events.push(e);
    start.onEvent?.(e, adapter);
  });
  started.catch(() => undefined);
  return { adapter, t, events, stop, client, started };
}
