import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, normalizeSettings } from '../settings';
import {
  CODEX_PRESETS,
  codexChoiceOf,
  codexCustomLabel,
  codexPermissionChoice,
  codexPermissionsDangerous,
  codexPermissionsLabel,
  codexPermissionsOfChoice,
  codexPermissionsTone,
  codexPresetOf,
  isDangerousPermissionChoice,
  CODEX_APPROVAL_POLICIES,
  CODEX_SANDBOXES,
  type CodexPermissions,
  DEFAULT_AGENT_PERMISSIONS,
  hasDangerous,
  isDangerousPermission,
  normalizeAgentPermissions,
  parseAgentPermissions,
  permissionTone,
  startPermissionsFor,
  codexReviewerOf,
  CODEX_REVIEWERS,
  PERMISSION_LABELS,
  newlyDangerous,
  codexDefaultReviewer,
  type AgentPermissions,
} from './permissions';

describe('agent permission values', () => {
  it("defaults to today's behaviour", () => {
    expect(DEFAULT_AGENT_PERMISSIONS).toEqual({
      claude: { permissionMode: 'default' },
      codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
      agy: { agyLevel: 'default' },
    });
    expect(DEFAULT_SETTINGS.agentPermissions).toEqual(DEFAULT_AGENT_PERMISSIONS);
    expect(normalizeSettings({}).agentPermissions).toEqual(DEFAULT_AGENT_PERMISSIONS);
  });

  it('parses only complete, known values', () => {
    const ok = { claude: { permissionMode: 'auto' }, codex: { approvalPolicy: 'never', sandbox: 'read-only' }, agy: { agyLevel: 'plan' } };
    expect(parseAgentPermissions(ok)).toEqual(ok);
    // agy is optional in a patch (absent: Ask, the safe default).
    const { agy: _agy, ...twoKeys } = ok;
    expect(parseAgentPermissions(twoKeys)).toEqual({ ...twoKeys, agy: { agyLevel: 'default' } });
    for (const bad of [
      null,
      {},
      { ...ok, claude: { permissionMode: 'delegate' } },
      { ...ok, codex: { approvalPolicy: 'on-failure', sandbox: 'read-only' } },
      { ...ok, codex: { approvalPolicy: 'never', sandbox: 'everywhere' } },
      { ...ok, codex: { approvalPolicy: 'never' } },
      { ...ok, extra: 1 },
      { ...ok, claude: { permissionMode: 'auto', allow: true } },
      // agy: only a level Preferences offers, under its one key (Auto is withheld; a Claude mode name is no level).
      { ...ok, agy: { agyLevel: 'auto' } },
      { ...ok, agy: { agyLevel: 'acceptEdits' } },
      { ...ok, agy: { agyLevel: 'plan', extra: 1 } },
      { ...ok, agy: { permissionMode: 'plan' } },
      { ...ok, agy: 'plan' },
    ]) {
      expect(parseAgentPermissions(bad)).toBeNull();
    }
  });

  it('normalizes a stored value field by field, falling back to the default', () => {
    expect(normalizeAgentPermissions({ claude: { permissionMode: 'plan' }, codex: { approvalPolicy: 'bogus', sandbox: 'read-only' } })).toEqual({
      claude: { permissionMode: 'plan' },
      codex: { approvalPolicy: 'on-request', sandbox: 'read-only' },
      agy: { agyLevel: 'default' },
    });
    expect(normalizeAgentPermissions({ agy: { agyLevel: 'skip-permissions' } }).agy).toEqual({ agyLevel: 'skip-permissions' });
    // A stored Auto (withheld) or an unknown level falls back to Ask, never kept.
    expect(normalizeAgentPermissions({ agy: { agyLevel: 'auto' } }).agy).toEqual({ agyLevel: 'default' });
    expect(normalizeAgentPermissions({ agy: { agyLevel: 'bogus' } }).agy).toEqual({ agyLevel: 'default' });
    expect(normalizeSettings({ agentPermissions: 'x' }).agentPermissions).toEqual(DEFAULT_AGENT_PERMISSIONS);
  });

  it('marks the dangerous values and the changed ones', () => {
    expect(['bypassPermissions', 'never', 'danger-full-access'].every(isDangerousPermission)).toBe(true);
    expect(['default', 'auto', 'acceptEdits', 'plan', 'untrusted', 'on-request', 'read-only', 'workspace-write'].some(isDangerousPermission)).toBe(false);
    expect(permissionTone('permissionMode', 'default')).toBeUndefined();
    expect(permissionTone('permissionMode', 'auto')).toBe('changed');
    expect(permissionTone('permissionMode', 'bypassPermissions')).toBe('danger');
    expect(hasDangerous({ approvalPolicy: 'on-request', sandbox: 'danger-full-access' })).toBe(true);
    expect(startPermissionsFor('codex', DEFAULT_AGENT_PERMISSIONS)).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write' });
    expect(startPermissionsFor('claude', DEFAULT_AGENT_PERMISSIONS)).toEqual({ permissionMode: 'default' });
  });

  it("treats Codex's auto-review reviewer as dangerous", () => {
    expect(isDangerousPermission('auto_review')).toBe(true);
    expect(isDangerousPermission('user')).toBe(false);
    expect(hasDangerous({ approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' })).toBe(true);
    expect(codexReviewerOf('guardian_subagent')).toBe('auto_review');
    expect(codexReviewerOf('auto_review')).toBe('auto_review');
    expect(codexReviewerOf('someone')).toBeNull();
    expect(CODEX_REVIEWERS).toEqual(['user', 'auto_review']);
    expect(PERMISSION_LABELS['auto_review']).toBe('Approve for me');
  });
});

describe('Codex reviewer Preferences default (opt-in)', () => {
  const autoReview: AgentPermissions = {
    claude: { permissionMode: 'default' },
    codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' },
    agy: { agyLevel: 'default' },
  };

  it('a config with no reviewer starts Codex with the user answering, and never carries the key', () => {
    expect(DEFAULT_AGENT_PERMISSIONS.codex).not.toHaveProperty('approvalsReviewer');
    expect(codexDefaultReviewer(DEFAULT_AGENT_PERMISSIONS)).toBe('user');
    expect(startPermissionsFor('codex', DEFAULT_AGENT_PERMISSIONS)).not.toHaveProperty('approvalsReviewer');
    const stored = { claude: { permissionMode: 'plan' }, codex: { approvalPolicy: 'never', sandbox: 'read-only' }, agy: { agyLevel: 'default' } };
    expect(normalizeAgentPermissions(stored)).toEqual(stored);
    expect(normalizeSettings({ agentPermissions: stored }).agentPermissions).toEqual(stored);
    expect(parseAgentPermissions(stored)).toEqual(stored);
  });

  it('a stored auto_review round-trips through the normalizers and reaches the start values', () => {
    expect(normalizeAgentPermissions(autoReview)).toEqual(autoReview);
    expect(normalizeSettings({ agentPermissions: autoReview }).agentPermissions).toEqual(autoReview);
    expect(normalizeSettings(JSON.parse(JSON.stringify(normalizeSettings({ agentPermissions: autoReview })))).agentPermissions).toEqual(autoReview);
    expect(parseAgentPermissions(autoReview)).toEqual(autoReview);
    expect(startPermissionsFor('codex', autoReview)).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' });
    expect(hasDangerous(startPermissionsFor('codex', autoReview))).toBe(true);
    // Claude and Pi are unaffected by the Codex reviewer.
    expect(startPermissionsFor('claude', autoReview)).toEqual({ permissionMode: 'default' });
    expect(startPermissionsFor('pi', autoReview)).toEqual({ toolAccess: 'tools-configured' });
  });

  it('an explicit user reviewer is the default: stored as absent', () => {
    const explicit = { ...autoReview, codex: { ...autoReview.codex, approvalsReviewer: 'user' } };
    expect(normalizeAgentPermissions(explicit).codex).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write' });
    expect(parseAgentPermissions(explicit)?.codex).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write' });
  });

  it.each([['someone'], ['guardian_subagent'], [7], [null], ['']])(
    'an invalid stored reviewer (%o) falls back to the default, keeping the other values; a patch naming it is refused',
    (bad) => {
      const stored = { claude: { permissionMode: 'acceptEdits' }, codex: { approvalPolicy: 'never', sandbox: 'read-only', approvalsReviewer: bad } };
      expect(normalizeAgentPermissions(stored)).toEqual({
        claude: { permissionMode: 'acceptEdits' },
        codex: { approvalPolicy: 'never', sandbox: 'read-only' },
        agy: { agyLevel: 'default' },
      });
      expect(codexDefaultReviewer(normalizeAgentPermissions(stored))).toBe('user');
      expect(parseAgentPermissions(stored)).toBeNull();
    },
  );

  it('choosing auto_review as a new default needs a confirm; keeping or leaving it does not', () => {
    expect(newlyDangerous(autoReview, DEFAULT_AGENT_PERMISSIONS)).toEqual(['auto_review']);
    expect(newlyDangerous(autoReview, autoReview)).toEqual([]);
    expect(newlyDangerous({ ...autoReview, claude: { permissionMode: 'plan' } }, autoReview)).toEqual([]);
    expect(newlyDangerous(DEFAULT_AGENT_PERMISSIONS, autoReview)).toEqual([]);
  });

  it("offers Claude's dontAsk as a stricter mode: changed, never dangerous, a valid Preferences default", () => {
    expect(isDangerousPermission('dontAsk')).toBe(false);
    expect(permissionTone('permissionMode', 'dontAsk')).toBe('changed');
    expect(PERMISSION_LABELS['dontAsk']).toBe("Don't ask");
    const prefs = { claude: { permissionMode: 'dontAsk' }, codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write' }, agy: { agyLevel: 'default' } };
    expect(parseAgentPermissions(prefs)).toEqual(prefs);
    expect(hasDangerous(startPermissionsFor('claude', prefs as never))).toBe(false);
  });
});

describe('Codex permission presets', () => {
  const triple = (approvalPolicy: string, sandbox: string, approvalsReviewer: string) =>
    ({ approvalPolicy, sandbox, approvalsReviewer }) as CodexPermissions;

  it("are Codex 0.178's /permissions presets, in its order, with the exact values each sets", () => {
    expect(CODEX_PRESETS.map((p) => [p.id, p.label, p.approvalPolicy, p.sandbox, p.approvalsReviewer])).toEqual([
      ['ask', 'Ask for approval', 'on-request', 'workspace-write', 'user'],
      ['auto-review', 'Auto-review', 'on-request', 'workspace-write', 'auto_review'],
      ['full-access', 'Full Access', 'never', 'danger-full-access', 'user'],
      ['read-only', 'Read Only', 'on-request', 'read-only', 'user'],
    ]);
    // Today's default is the Ask for approval preset.
    expect(codexPresetOf({ ...DEFAULT_AGENT_PERMISSIONS.codex, approvalsReviewer: 'user' })?.id).toBe('ask');
  });

  it('maps every combination of values to its preset or to a custom value, and back, losslessly', () => {
    let presets = 0;
    for (const a of CODEX_APPROVAL_POLICIES) {
      for (const s of CODEX_SANDBOXES) {
        for (const r of ['user', 'auto_review'] as const) {
          const p = triple(a, s, r);
          const id = codexChoiceOf(p);
          expect(codexPermissionsOfChoice(id)).toEqual(p);
          const preset = codexPresetOf(p);
          if (preset) {
            presets += 1;
            expect(id).toBe(preset.id);
            expect(codexPermissionsLabel(p)).toBe(preset.label);
          } else {
            // Never a preset's id or name: every value named.
            expect(id).toBe(`custom:${a}:${s}:${r}`);
            expect(codexPermissionsLabel(p)).toBe(`Custom (${a}, ${s}, ${r})`);
            expect(codexPermissionChoice(p).description).toMatch(/Matches no Codex preset/);
          }
        }
      }
    }
    expect(presets).toBe(4);
  });

  it('refuses a choice that is neither a preset nor a valid custom value', () => {
    for (const bad of [
      undefined,
      null,
      7,
      '',
      'auto',
      'custom:',
      'custom:never:workspace-write',
      'custom:never:workspace-write:user:x',
      'custom:on-failure:workspace-write:user',
      'custom:on-request:everywhere:user',
      'custom:on-request:workspace-write:guardian_subagent',
      'approvalPolicy',
    ]) {
      expect(codexPermissionsOfChoice(bad)).toBeNull();
    }
  });

  it('is dangerous when any value takes the user out of approvals or removes the sandbox', () => {
    expect(codexPermissionsDangerous(triple('on-request', 'workspace-write', 'user'))).toBe(false);
    expect(codexPermissionsDangerous(triple('untrusted', 'read-only', 'user'))).toBe(false);
    expect(codexPermissionsDangerous(triple('never', 'read-only', 'user'))).toBe(true);
    expect(codexPermissionsDangerous(triple('on-request', 'danger-full-access', 'user'))).toBe(true);
    expect(codexPermissionsDangerous(triple('untrusted', 'read-only', 'auto_review'))).toBe(true);
    // No reviewer (a Preferences pair) means the user.
    expect(codexPermissionsDangerous({ approvalPolicy: 'on-request', sandbox: 'workspace-write' })).toBe(false);
    expect(CODEX_PRESETS.map((p) => [p.id, codexPermissionsTone(p)])).toEqual([
      ['ask', undefined],
      ['auto-review', 'danger'],
      ['full-access', 'danger'],
      ['read-only', 'changed'],
    ]);
    expect(codexPermissionsTone(triple('untrusted', 'workspace-write', 'user'))).toBe('changed');
    expect(codexCustomLabel({ approvalPolicy: 'untrusted', sandbox: 'workspace-write' })).toBe('Custom (untrusted, workspace-write)');
  });

  it('gates a choice in main: Claude by its mode, Codex by every value its choice stands for, unknown ones as dangerous', () => {
    expect(isDangerousPermissionChoice('permissionMode', 'bypassPermissions')).toBe(true);
    expect(isDangerousPermissionChoice('permissionMode', 'auto')).toBe(false);
    expect(isDangerousPermissionChoice('permissions', 'ask')).toBe(false);
    expect(isDangerousPermissionChoice('permissions', 'read-only')).toBe(false);
    expect(isDangerousPermissionChoice('permissions', 'auto-review')).toBe(true);
    expect(isDangerousPermissionChoice('permissions', 'full-access')).toBe(true);
    expect(isDangerousPermissionChoice('permissions', 'custom:untrusted:read-only:user')).toBe(false);
    expect(isDangerousPermissionChoice('permissions', 'custom:on-request:danger-full-access:user')).toBe(true);
    expect(isDangerousPermissionChoice('permissions', 'bogus')).toBe(true);
    expect(isDangerousPermissionChoice('effort', 'never')).toBe(false);
  });
});
