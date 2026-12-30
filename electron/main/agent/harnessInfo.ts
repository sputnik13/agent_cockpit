/**
 * Which harnesses are available, and a harness's prior sessions for a directory. Both are reads
 * with no session: the adapters answer in the app's own process (no host process is involved).
 */
import {
  HARNESS_LABELS,
  NATIVE_HARNESS_IDS,
  type AgentAvailability,
  type AgentSessionInfo,
  type HarnessAvailability,
  type HarnessId,
} from '@shared/agent/types';
import { GROK_EXE_UNUSABLE, isLaunchableExe } from '@shared/agent/terminalCommand';
import { cursorAgentTerminalOnly } from '@shared/agent/grok';
import { LOCAL_HOST_NAME } from '@shared/hosts';
import { SESSION_ACTIONS, withActions, type AgentSessionAction } from '@shared/agent/sessionActions';
import { findGrokExe, GROK_NOT_FOUND } from './grokExe';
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

const UNFINISHED = { available: false as const, reason: 'the availability check did not finish' };

/**
 * Grok's availability is the executable rule, with no binary run (its adapter's probe runs nothing either: grok's
 * version is checked by a session's own start). The older Cursor agent is available for a terminal tab only
 * (`terminalOnly`). It never rejects, so a failure here leaves the other harnesses' answer as it is.
 */
async function probeGrok(): Promise<HarnessAvailability> {
  try {
    const found = await findGrokExe();
    if (found === null) return { available: false, reason: GROK_NOT_FOUND };
    if (!isLaunchableExe(found.exe)) return { available: false, reason: GROK_EXE_UNUSABLE };
    return found.legacyCursorAgent ? { available: true, terminalOnly: cursorAgentTerminalOnly(LOCAL_HOST_NAME) } : { available: true };
  } catch {
    return UNFINISHED;
  }
}

/** Which harnesses are available. A harness that does not answer in time is unavailable. */
export async function probeHarnesses(): Promise<AgentAvailability> {
  const entries = await Promise.all(
    NATIVE_HARNESS_IDS.map(async (id) => [id, await within(id === 'grok' ? probeGrok() : adapterFor(id).probe(), UNFINISHED)]),
  );
  return Object.fromEntries(entries) as AgentAvailability;
}
