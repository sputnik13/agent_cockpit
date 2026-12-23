/**
 * The main-side gate in front of every harness terminal window (docs/proposals/_active_harness-panels.md
 * "Terminal windows that run a harness"). The renderer names a harness, a directory and a session id; nothing
 * else is trusted: the backend must be able to run a harness window, the directory must already be approved for
 * that harness (the same record `agent:start` answers to, resolved to its real path once), and the command is
 * built and validated by the backend from the returned spec.
 */
import { HARNESS_IDS, type HarnessId } from '@shared/agent/types';
import { AGY_NO_TERMINAL, harnessHasTerminalView, harnessTerminalTail, type HarnessTerminalSpec } from '@shared/agent/terminalCommand';
import type { HarnessTerminalInfo, HarnessTerminalSupport, ResumeExpectation } from '@shared/providers/types';
import type { PiToolAccess } from '@shared/agent/permissions';
import { consentedRoot, type ConsentStore } from '../agent/consent';

/**
 * The tool level of a Pi session's terminal view: the record of the agent tab that holds that session (read-only when
 * it cannot be read), the default when no tab holds it. Never taken from the renderer.
 */
export type PiLevelOf = (sessionId: string | undefined) => PiToolAccess;

export async function guardHarnessSpec(
  provider: { harnessTerminalSupport(): Promise<HarnessTerminalSupport> },
  raw: unknown,
  store: ConsentStore,
  piLevel?: PiLevelOf,
): Promise<HarnessTerminalSpec | undefined> {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object') throw new Error('invalid harness terminal request');
  const r = raw as Record<string, unknown>;
  const harness = r['harness'];
  if (typeof harness !== 'string' || !(HARNESS_IDS as readonly string[]).includes(harness)) {
    throw new Error('unknown harness');
  }
  if (typeof r['cwd'] !== 'string') throw new Error('a harness terminal needs a directory');
  if (r['resume'] !== undefined && typeof r['resume'] !== 'string') throw new Error('invalid session id');
  if (r['newSessionId'] !== undefined && typeof r['newSessionId'] !== 'string') throw new Error('invalid session id');
  if (r['toolAccess'] !== undefined) throw new Error("a terminal's tool level is set by main");
  // Before consent or any window: an agy session has no terminal view (decision Q5), not merely none listed.
  if (!harnessHasTerminalView(harness as HarnessId)) throw new Error(AGY_NO_TERMINAL);
  if (harness === 'pi' && !piLevel) throw new Error('this terminal cannot run Pi');
  if (!(await provider.harnessTerminalSupport()).open) {
    throw new Error('this project cannot run a harness in a terminal window');
  }
  // The real path is resolved once and used from here on: a symlink swapped later cannot redirect the harness.
  const cwd = await consentedRoot(store, harness as HarnessId, r['cwd']);
  const spec: HarnessTerminalSpec = {
    harness: harness as HarnessId,
    cwd,
    ...(r['resume'] !== undefined ? { resume: r['resume'] as string } : {}),
    ...(r['newSessionId'] !== undefined ? { newSessionId: r['newSessionId'] as string } : {}),
  };
  if (spec.harness === 'pi') spec.toolAccess = piLevel!(spec.resume ?? spec.newSessionId);
  harnessTerminalTail(spec); // refuse a bad session id here, before any window or process exists
  return spec;
}

/**
 * Resume a recovered harness window: the recorded directory must still be approved, and the process is started in
 * the consent-resolved real path (not the stored, unchecked one). The provider reads the stored spec again when it
 * builds the command; `expected` makes it refuse if that second read names another harness or session.
 */
export async function resumeHarnessGuarded(
  provider: {
    harnessTerminalInfo(id: string): Promise<HarnessTerminalInfo | null>;
    resumeHarnessTerminal(id: string, expected?: ResumeExpectation): Promise<void>;
  },
  id: string,
  store: ConsentStore,
  piLevel?: PiLevelOf,
): Promise<void> {
  const info = await provider.harnessTerminalInfo(id);
  if (!info) throw new Error('this terminal has no recorded harness session to resume');
  if (!harnessHasTerminalView(info.harness)) throw new Error(AGY_NO_TERMINAL);
  if (info.harness === 'pi' && !piLevel) throw new Error('this terminal cannot run Pi');
  const cwd = await consentedRoot(store, info.harness, info.cwd);
  await provider.resumeHarnessTerminal(id, {
    harness: info.harness,
    sessionId: info.sessionId,
    cwd,
    ...(info.harness === 'pi' ? { toolAccess: piLevel!(info.sessionId || undefined) } : {}),
  });
}
