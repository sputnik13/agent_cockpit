/**
 * Which harnesses are available, and a harness's prior sessions for a directory. Both are reads
 * with no session: the adapters answer in the app's own process (no host process is involved).
 */
import { HARNESS_IDS, HARNESS_LABELS, type AgentAvailability, type AgentSessionInfo, type HarnessId } from '@shared/agent/types';
import { SESSION_ACTIONS, withActions, type AgentSessionAction } from '@shared/agent/sessionActions';
import { adapterFor } from './host/adapters';

const TIMEOUT_MS = 20_000;

const within = <T>(work: Promise<T>, fallback: T): Promise<T> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), TIMEOUT_MS);
    timer.unref?.();
    work.then(
      (v) => (clearTimeout(timer), resolve(v)),
      () => (clearTimeout(timer), resolve(fallback)),
    );
  });

/**
 * The prior sessions of a harness in `root` (any origin), newest first, each with the actions this machine's harness
 * offers for it (`withActions`). `archived`: only the archived ones. Empty when it cannot list.
 */
export function listHarnessSessions(harness: HarnessId, root: string, opts?: { archived?: boolean }): Promise<AgentSessionInfo[]> {
  return within(
    (async () => {
      const adapter = adapterFor(harness);
      const found = (await adapter.listSessions?.(root, opts)) ?? [];
      const supported = adapter.sessionAction ? SESSION_ACTIONS : [];
      return withActions(
        found
          .slice(0, 50)
          .map((s) => ({ ...s, title: s.title.replace(/\s+/g, ' ').trim().slice(0, 200) || 'Untitled session' })),
        supported,
      );
    })(),
    [],
  );
}

/** Archive, unarchive or delete a prior session of `root` on this machine (main checked the tab and the confirm). */
export async function localSessionAction(
  harness: HarnessId,
  root: string,
  id: string,
  action: AgentSessionAction,
  archived: boolean,
): Promise<void> {
  const adapter = adapterFor(harness);
  if (!adapter.sessionAction) throw new Error(`${HARNESS_LABELS[harness]} sessions cannot be archived or deleted`);
  await adapter.sessionAction(root, id, action, archived);
}

/** Which harnesses are available. A harness that does not answer in time is unavailable. */
export async function probeHarnesses(): Promise<AgentAvailability> {
  const entries = await Promise.all(
    HARNESS_IDS.map(async (id) => [
      id,
      await within(adapterFor(id).probe(), { available: false as const, reason: 'the availability check did not finish' }),
    ]),
  );
  return Object.fromEntries(entries) as AgentAvailability;
}
