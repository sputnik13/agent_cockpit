/**
 * The one place a harness id becomes its adapter. Exhaustive: a harness without an adapter is a compile error here,
 * and an unknown id at run time is refused.
 */
import { unknownHarness, type HarnessId } from '@shared/agent/types';
import type { HarnessAdapter } from './adapter';
import { ClaudeAdapter } from './claude/adapter';
import { CodexAdapter } from './codex/adapter';
import { PiAdapter } from './pi/adapter';
import { AgyAdapter } from './agy/adapter';

export function adapterFor(harness: HarnessId): HarnessAdapter {
  switch (harness) {
    case 'claude':
      return new ClaudeAdapter();
    case 'codex':
      return new CodexAdapter();
    case 'pi':
      return new PiAdapter();
    case 'agy':
      return new AgyAdapter();
    default:
      return unknownHarness(harness);
  }
}
