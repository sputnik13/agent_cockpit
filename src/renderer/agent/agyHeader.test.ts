import { describe, expect, it } from 'vitest';
import { AGY_AUTO_DESCRIPTION, AGY_AUTO_TONE, AGY_CONSENT_TEXT, AGY_LEVEL_LABELS, AGY_UNASKED_SUFFIX, agyLevelDangerous, agyShownLevelUnsafe } from '@shared/agent/agy';
import { PERMISSION_SETTING } from '@shared/agent/permissions';
import type { AgentSetup } from '@shared/agent/types';
import { permissionBadge } from './SessionHeader';
import { sessionOnlyNote } from './SessionPickers';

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

  it('Auto is shown by its label, changed and not unsafe; its un-asked form is unsafe (one tone constant decides)', () => {
    expect(AGY_AUTO_TONE).toBe('changed');
    expect(agyLevelDangerous('auto')).toBe(false);
    expect(agyLevelDangerous('skip-permissions')).toBe(true);
    expect(permissionBadge(setup(AGY_LEVEL_LABELS.auto), 'agy')).toEqual({ text: 'Auto', danger: false });
    expect(agyShownLevelUnsafe(AGY_LEVEL_LABELS.auto)).toBe(false);
    expect(agyShownLevelUnsafe(`${AGY_LEVEL_LABELS.auto}${AGY_UNASKED_SUFFIX}`)).toBe(true);
  });

  it('what Auto does without asking is said once, and the consent text carries it: Auto is the level a new session starts at', () => {
    expect(AGY_CONSENT_TEXT).toContain(`Auto unless you changed it. At Auto ${AGY_AUTO_DESCRIPTION}.`);
    for (const said of ['overwritten and deleted', 'files outside the workspace are read', 'network outside the sandbox', 'may change between agy versions', 'does not prove the sandbox works']) {
      expect(AGY_AUTO_DESCRIPTION).toContain(said);
    }
  });

  it("the level picker says where a new session's level comes from: agy has a Preferences default now", () => {
    expect(sessionOnlyNote('Antigravity', PERMISSION_SETTING.agy)).toBe(
      "Applies to this session only. Antigravity's own settings are not changed. New sessions start with the default in Preferences.",
    );
    // Pi has none: it never asks.
    expect(sessionOnlyNote('Pi', PERMISSION_SETTING.pi)).toBe("Applies to this session only. Pi's own settings are not changed.");
  });

  it('a label that is none of the levels is shown unsafe, never as a safe level', () => {
    expect(permissionBadge(setup('bypassPermissions'), 'agy')).toEqual({ text: 'bypassPermissions', danger: true });
  });
});
