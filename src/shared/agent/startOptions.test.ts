/**
 * Start options (./startOptions.ts): what the New agent dialog offers per harness and what main accepts. The
 * approval rules are the ones that keep a start from running looser than the user chose: only an offered approval,
 * a dangerous one that is not the Preferences default only with a confirmation, an agy resume only at Ask, and
 * Pi none; a model or effort only from what the harness reported.
 */
import { describe, expect, it } from 'vitest';
import { agyLevelDangerous } from './agy';
import { ASK_PERMISSIONS, CODEX_PRESETS, DEFAULT_AGENT_PERMISSIONS, type AgentPermissions } from './permissions';
import {
  AGY_RESUME_APPROVAL,
  approvalChoicesFor,
  approvalIdOf,
  checkStartApproval,
  defaultApprovalLabel,
  defaultApprovalOf,
  effortSettingOf,
  NO_START_CHOICES,
  resumeKeepsApproval,
  resumePermissionsOf,
  startChoiceRefusal,
  startPermissionsOfApproval,
} from './startOptions';
import { THINKING_SETTING } from './types';

const DEFAULTS = DEFAULT_AGENT_PERMISSIONS;

describe('the approvals a new session may start with', () => {
  it('are the choices of each harness in its own order, and none for Pi', () => {
    expect(approvalChoicesFor('claude').map((c) => c.id)).toEqual(['default', 'dontAsk', 'acceptEdits', 'auto', 'plan', 'bypassPermissions']);
    expect(approvalChoicesFor('codex').map((c) => c.id)).toEqual(CODEX_PRESETS.map((p) => p.id));
    expect(approvalChoicesFor('agy').map((c) => c.id)).toEqual(['plan', 'default', 'accept-edits', 'auto', 'skip-permissions']);
    expect(approvalChoicesFor('pi')).toEqual([]);
  });

  it('mark the ones that run without the user or without a sandbox', () => {
    const dangerous = (h: 'claude' | 'codex' | 'agy') => approvalChoicesFor(h).filter((c) => c.dangerous).map((c) => c.id);
    expect(dangerous('claude')).toEqual(['bypassPermissions']);
    expect(dangerous('codex')).toEqual(['auto-review', 'full-access']);
    expect(dangerous('agy')).toEqual([...(agyLevelDangerous('auto') ? ['auto'] : []), 'skip-permissions']);
    for (const h of ['claude', 'codex', 'agy'] as const) {
      for (const c of approvalChoicesFor(h)) expect(c.label.length).toBeGreaterThan(0);
    }
  });

  it('every offered approval stands for start values that read back as the same approval', () => {
    for (const h of ['claude', 'codex', 'agy'] as const) {
      for (const c of approvalChoicesFor(h)) {
        const values = startPermissionsOfApproval(h, c.id);
        expect(values, `${h} ${c.id}`).not.toBeNull();
        expect(approvalIdOf(h, values!)).toBe(c.id);
      }
    }
  });

  it('an id the harness does not offer stands for nothing', () => {
    expect(startPermissionsOfApproval('claude', 'full-access')).toBeNull();
    expect(startPermissionsOfApproval('codex', 'custom:never:read-only:user')).toBeNull();
    expect(startPermissionsOfApproval('codex', 'bypassPermissions')).toBeNull();
    expect(startPermissionsOfApproval('agy', 'bypassPermissions')).toBeNull();
    expect(startPermissionsOfApproval('pi', 'tools-read-only')).toBeNull();
  });

  it('a Codex approval carries a reviewer only when it is not the user', () => {
    expect(startPermissionsOfApproval('codex', 'ask')).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write' });
    expect(startPermissionsOfApproval('codex', 'auto-review')).toEqual({
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
      approvalsReviewer: 'auto_review',
    });
  });
});

describe('the default approval', () => {
  it('is the Preferences default of each harness, and none for Pi', () => {
    expect(defaultApprovalOf('claude', DEFAULTS)).toBe('auto');
    expect(defaultApprovalOf('codex', DEFAULTS)).toBe('auto-review');
    expect(defaultApprovalOf('agy', DEFAULTS)).toBe('auto');
    expect(defaultApprovalOf('pi', DEFAULTS)).toBeNull();
    expect(defaultApprovalOf('claude', ASK_PERMISSIONS)).toBe('default');
    expect(defaultApprovalOf('codex', ASK_PERMISSIONS)).toBe('ask');
  });

  it('reads as its choice, and a stored Codex pair that is no preset reads as Custom', () => {
    expect(defaultApprovalLabel('claude', DEFAULTS)).toBe('Auto');
    expect(defaultApprovalLabel('codex', DEFAULTS)).toBe('Auto-review');
    expect(defaultApprovalLabel('pi', DEFAULTS)).toBeNull();
    const custom: AgentPermissions = { ...DEFAULTS, codex: { approvalPolicy: 'untrusted', sandbox: 'read-only' } };
    expect(defaultApprovalOf('codex', custom)).toBe('custom:untrusted:read-only:user');
    expect(defaultApprovalLabel('codex', custom)).toBe('Custom (untrusted, read-only)');
  });
});

describe("main's check of a start's approval", () => {
  it('no approval named is the default: nothing is written beyond what a plain start writes', () => {
    for (const h of ['claude', 'codex', 'agy', 'pi'] as const) {
      expect(checkStartApproval(h, {}, DEFAULTS, false)).toEqual({ ok: true, permissions: null });
    }
  });

  it('naming the Preferences default is the default too, dangerous or not, with no confirmation', () => {
    expect(checkStartApproval('claude', { approval: 'auto' }, DEFAULTS, false)).toEqual({ ok: true, permissions: null });
    // Auto-review is dangerous and is the shipped Codex default.
    expect(checkStartApproval('codex', { approval: 'auto-review' }, DEFAULTS, false)).toEqual({ ok: true, permissions: null });
    const bypass: AgentPermissions = { ...DEFAULTS, claude: { permissionMode: 'bypassPermissions' } };
    expect(checkStartApproval('claude', { approval: 'bypassPermissions' }, bypass, false)).toEqual({ ok: true, permissions: null });
  });

  it('a safe approval that is not the default is taken as its start values', () => {
    expect(checkStartApproval('claude', { approval: 'plan' }, DEFAULTS, false)).toEqual({ ok: true, permissions: { permissionMode: 'plan' } });
    expect(checkStartApproval('codex', { approval: 'read-only' }, DEFAULTS, false)).toEqual({
      ok: true,
      permissions: { approvalPolicy: 'on-request', sandbox: 'read-only' },
    });
    expect(checkStartApproval('agy', { approval: 'plan' }, DEFAULTS, false)).toEqual({ ok: true, permissions: { agyLevel: 'plan' } });
  });

  it('a dangerous approval that is not the default needs the confirmation, and only `true` is one', () => {
    for (const [h, id] of [
      ['claude', 'bypassPermissions'],
      ['codex', 'full-access'],
      ['agy', 'skip-permissions'],
    ] as const) {
      expect(checkStartApproval(h, { approval: id }, DEFAULTS, false)).toMatchObject({ ok: false, reason: 'confirm-required' });
      expect(checkStartApproval(h, { approval: id, approvalConfirmed: 'yes' as unknown as boolean }, DEFAULTS, false)).toMatchObject({
        ok: false,
        reason: 'confirm-required',
      });
      expect(checkStartApproval(h, { approval: id, approvalConfirmed: true }, DEFAULTS, false)).toEqual({
        ok: true,
        permissions: startPermissionsOfApproval(h, id),
      });
    }
    // Dangerous where the Preferences default is Ask: Auto-review is no longer the default.
    expect(checkStartApproval('codex', { approval: 'auto-review' }, ASK_PERMISSIONS, false)).toMatchObject({ ok: false, reason: 'confirm-required' });
  });

  it('refuses an approval the harness does not offer, confirmed or not', () => {
    expect(checkStartApproval('claude', { approval: 'full-access', approvalConfirmed: true }, DEFAULTS, false)).toMatchObject({ ok: false, reason: 'not-offered' });
    expect(checkStartApproval('codex', { approval: 'custom:never:danger-full-access:user', approvalConfirmed: true }, DEFAULTS, false)).toMatchObject({
      ok: false,
      reason: 'not-offered',
    });
    expect(checkStartApproval('agy', { approval: '' }, DEFAULTS, false)).toMatchObject({ ok: false, reason: 'not-offered' });
  });

  it('refuses any approval for Pi, which has no approval step', () => {
    const refused = checkStartApproval('pi', { approval: 'tools-configured', approvalConfirmed: true }, DEFAULTS, false);
    expect(refused).toMatchObject({ ok: false, reason: 'not-offered' });
    expect(refused.ok === false && refused.message).toMatch(/Pi has no approval step/);
  });

  it('an agy resume takes only Ask, which is what a resume starts at anyway', () => {
    expect(AGY_RESUME_APPROVAL).toBe('default');
    expect(checkStartApproval('agy', { approval: 'default' }, DEFAULTS, true)).toEqual({ ok: true, permissions: null });
    for (const id of ['plan', 'auto', 'skip-permissions']) {
      expect(checkStartApproval('agy', { approval: id, approvalConfirmed: true }, DEFAULTS, true)).toMatchObject({ ok: false, reason: 'not-offered' });
    }
    // The rule is agy's: a Claude or Codex resume takes any offered approval.
    expect(checkStartApproval('claude', { approval: 'plan' }, DEFAULTS, true)).toEqual({ ok: true, permissions: { permissionMode: 'plan' } });
  });
});

describe("a Claude or Codex resume and the session's own level", () => {
  it('only Claude and Codex resume at their own recorded level', () => {
    expect((['claude', 'codex', 'pi', 'agy'] as const).filter(resumeKeepsApproval)).toEqual(['claude', 'codex']);
  });

  it('no approval named is left to main (its record of the session, else the default)', () => {
    expect(checkStartApproval('claude', {}, DEFAULTS, true)).toEqual({ ok: true, permissions: null });
    expect(checkStartApproval('codex', {}, DEFAULTS, true)).toEqual({ ok: true, permissions: null });
  });

  it('naming the Preferences default on a resume is a choice: its values are explicit, with no confirmation', () => {
    expect(checkStartApproval('claude', { approval: 'auto' }, DEFAULTS, true)).toEqual({ ok: true, permissions: { permissionMode: 'auto' } });
    // Dangerous and the default: still no confirm, as for a new session.
    expect(checkStartApproval('codex', { approval: 'auto-review' }, DEFAULTS, true)).toEqual({
      ok: true,
      permissions: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' },
    });
    expect(checkStartApproval('claude', { approval: 'default' }, ASK_PERMISSIONS, true)).toEqual({ ok: true, permissions: { permissionMode: 'default' } });
    // A stored Codex default that is no preset is named by its own id there (a new session never names it).
    const custom: AgentPermissions = { ...DEFAULTS, codex: { approvalPolicy: 'untrusted', sandbox: 'read-only' } };
    expect(checkStartApproval('codex', { approval: 'custom:untrusted:read-only:user' }, custom, true)).toEqual({
      ok: true,
      permissions: { approvalPolicy: 'untrusted', sandbox: 'read-only' },
    });
    expect(checkStartApproval('codex', { approval: 'custom:untrusted:read-only:user' }, custom, false)).toMatchObject({ ok: false, reason: 'not-offered' });
  });

  it('a dangerous approval that is not the default still needs the confirmation on a resume', () => {
    expect(checkStartApproval('claude', { approval: 'bypassPermissions' }, DEFAULTS, true)).toMatchObject({ ok: false, reason: 'confirm-required' });
    expect(checkStartApproval('codex', { approval: 'full-access' }, DEFAULTS, true)).toMatchObject({ ok: false, reason: 'confirm-required' });
  });

  it('a recorded level that is not dangerous is what the resume starts with, whatever the Preferences default', () => {
    for (const mode of ['default', 'dontAsk', 'acceptEdits', 'auto', 'plan'] as const) {
      for (const defaults of [DEFAULTS, ASK_PERMISSIONS]) {
        expect(resumePermissionsOf('claude', { permissionMode: mode }, defaults)).toEqual({ permissions: { permissionMode: mode }, withheld: null });
      }
    }
    // A two-key Codex record means the user answers, and is never filled in from an Auto-review default.
    expect(resumePermissionsOf('codex', { approvalPolicy: 'on-request', sandbox: 'read-only' }, DEFAULTS)).toEqual({
      permissions: { approvalPolicy: 'on-request', sandbox: 'read-only', approvalsReviewer: 'user' },
      withheld: null,
    });
    expect(resumePermissionsOf('codex', { approvalPolicy: 'untrusted', sandbox: 'workspace-write', approvalsReviewer: 'user' }, DEFAULTS)).toEqual({
      permissions: { approvalPolicy: 'untrusted', sandbox: 'workspace-write', approvalsReviewer: 'user' },
      withheld: null,
    });
  });

  it('a recorded dangerous level is restored only when it is the Preferences default now', () => {
    const autoReview = { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' } as const;
    expect(resumePermissionsOf('codex', autoReview, DEFAULTS)).toEqual({ permissions: autoReview, withheld: null });
    const bypass: AgentPermissions = { ...DEFAULTS, claude: { permissionMode: 'bypassPermissions' } };
    expect(resumePermissionsOf('claude', { permissionMode: 'bypassPermissions' }, bypass)).toEqual({
      permissions: { permissionMode: 'bypassPermissions' },
      withheld: null,
    });
  });

  it('any other recorded dangerous level is not restored: its dangerous values become Ask, and both levels are named', () => {
    expect(resumePermissionsOf('claude', { permissionMode: 'bypassPermissions' }, DEFAULTS)).toEqual({
      permissions: { permissionMode: 'default' },
      withheld: { was: 'Bypass permissions', now: 'Ask' },
    });
    expect(resumePermissionsOf('codex', { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' }, ASK_PERMISSIONS)).toEqual({
      permissions: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'user' },
      withheld: { was: 'Auto-review', now: 'Ask for approval' },
    });
    // Full Access under the shipped Auto-review default: dangerous, and not the default as a whole.
    expect(resumePermissionsOf('codex', { approvalPolicy: 'never', sandbox: 'danger-full-access' }, DEFAULTS)).toEqual({
      permissions: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'user' },
      withheld: { was: 'Full Access', now: 'Ask for approval' },
    });
  });

  it('what is not restored is never looser than the record in any value', () => {
    // Never asks, in a read-only sandbox: only the policy is dangerous, and the sandbox stays read-only (Ask's is wider).
    expect(resumePermissionsOf('codex', { approvalPolicy: 'never', sandbox: 'read-only' }, DEFAULTS)).toEqual({
      permissions: { approvalPolicy: 'on-request', sandbox: 'read-only', approvalsReviewer: 'user' },
      withheld: { was: 'Custom (never, read-only, user)', now: 'Read Only' },
    });
    // No sandbox, asking about every command: the stricter policy is kept.
    expect(resumePermissionsOf('codex', { approvalPolicy: 'untrusted', sandbox: 'danger-full-access' }, DEFAULTS)?.permissions).toEqual({
      approvalPolicy: 'untrusted',
      sandbox: 'workspace-write',
      approvalsReviewer: 'user',
    });
    // A dangerous value the default holds does not carry a record that differs from the default elsewhere.
    const fullAccess: AgentPermissions = { ...DEFAULTS, codex: { approvalPolicy: 'never', sandbox: 'danger-full-access' } };
    expect(resumePermissionsOf('codex', { approvalPolicy: 'never', sandbox: 'workspace-write' }, fullAccess)?.permissions).toEqual({
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
      approvalsReviewer: 'user',
    });
  });

  it("a record that holds no values of the harness is not read as one", () => {
    expect(resumePermissionsOf('claude', { approvalPolicy: 'never', sandbox: 'read-only' }, DEFAULTS)).toBeNull();
    expect(resumePermissionsOf('claude', { permissionMode: 'nope' as never }, DEFAULTS)).toBeNull();
    expect(resumePermissionsOf('codex', { permissionMode: 'auto' }, DEFAULTS)).toBeNull();
    expect(resumePermissionsOf('codex', { approvalPolicy: 'never' }, DEFAULTS)).toBeNull();
  });
});

describe('a named model or effort', () => {
  const choices = { models: [{ id: 'm-1', label: 'Model one' }], efforts: [{ id: 'high', label: 'High' }] };

  it('is accepted only when the harness reported it', () => {
    expect(startChoiceRefusal(choices, {})).toBeNull();
    expect(startChoiceRefusal(choices, { model: 'm-1', effort: 'high' })).toBeNull();
    expect(startChoiceRefusal(choices, { model: 'm-2' })).toMatch(/model is not one/);
    expect(startChoiceRefusal(choices, { model: 'm-1', effort: 'max' })).toMatch(/effort is not one/);
    // A label is not an id.
    expect(startChoiceRefusal(choices, { model: 'Model one' })).toMatch(/model is not one/);
  });

  it('is refused while nothing was reported', () => {
    expect(startChoiceRefusal(NO_START_CHOICES, { model: 'm-1' })).not.toBeNull();
    expect(startChoiceRefusal(NO_START_CHOICES, { effort: 'high' })).not.toBeNull();
    expect(startChoiceRefusal(NO_START_CHOICES, {})).toBeNull();
  });

  it("an effort is the harness's effort setting, or the thinking level of Pi and agy", () => {
    expect(effortSettingOf('claude')).toBe('effort');
    expect(effortSettingOf('codex')).toBe('effort');
    expect(effortSettingOf('pi')).toBe(THINKING_SETTING);
    expect(effortSettingOf('agy')).toBe(THINKING_SETTING);
  });
});
