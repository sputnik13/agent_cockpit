import { describe, expect, it } from 'vitest';
import { AGY_LEVEL_LABELS, AGY_UNASKED_SUFFIX, agyShownLevelUnsafe } from '@shared/agent/agy';
import type { AgentSetup } from '@shared/agent/types';
import { permissionBadge } from './SessionHeader';

// The header's badge for an agy session: what the adapter shows agy runs with (a label), never what was asked for.
const setup = (permissionMode: string): AgentSetup => ({ permissionMode, settingSources: [], mcp: [], notLoaded: [], unsupported: [] });

describe('the agy permission badge', () => {
  it('none at Ask, the label at a looser or stricter mode, unsafe only at Skip permissions or un-asked', () => {
    expect(permissionBadge(setup(AGY_LEVEL_LABELS.default), 'agy')).toBeNull();
    expect(permissionBadge(setup(''), 'agy')).toBeNull();
    expect(permissionBadge(setup(AGY_LEVEL_LABELS.plan), 'agy')).toEqual({ text: 'Plan', danger: false });
    expect(permissionBadge(setup(AGY_LEVEL_LABELS['accept-edits']), 'agy')).toEqual({ text: 'Accept edits', danger: false });
    expect(permissionBadge(setup(AGY_LEVEL_LABELS['skip-permissions']), 'agy')).toEqual({ text: 'Skip permissions', danger: true });
    // agy acted without asking at a level that asks: its own settings decided (proposal R10).
    const unasked = `${AGY_LEVEL_LABELS.default}${AGY_UNASKED_SUFFIX}`;
    expect(permissionBadge(setup(unasked), 'agy')).toEqual({ text: unasked, danger: true });
  });

  it('the shared rule: Skip permissions and every un-asked label are unsafe; the plain levels are not', () => {
    for (const l of ['plan', 'default', 'accept-edits'] as const) {
      expect(agyShownLevelUnsafe(AGY_LEVEL_LABELS[l])).toBe(false);
      expect(agyShownLevelUnsafe(`${AGY_LEVEL_LABELS[l]}${AGY_UNASKED_SUFFIX}`)).toBe(true);
    }
    expect(agyShownLevelUnsafe(AGY_LEVEL_LABELS['skip-permissions'])).toBe(true);
  });

  it('a label that is none of the levels is shown unsafe, never as a safe level', () => {
    expect(permissionBadge(setup('bypassPermissions'), 'agy')).toEqual({ text: 'bypassPermissions', danger: true });
  });
});
