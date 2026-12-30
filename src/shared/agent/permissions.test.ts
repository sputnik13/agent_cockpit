import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, normalizeSettings } from '../settings';
import { AGY_AUTO_TONE, AGY_FALLBACK_LEVEL, agyLevelDangerous, DEFAULT_AGY_LEVEL } from './agy';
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
  ASK_PERMISSIONS,
  convertOldPermissionDefaults,
  AGY_DEFAULT_CHOICES,
  dangerousDefaults,
  DEFAULT_AGENT_PERMISSIONS,
  DEFAULT_PI_TOOL_ACCESS,
  isAgyDefaultLevel,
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
  it('ships Auto on every harness: Claude auto, Codex Auto-review, agy Auto; Pi has no entry and starts with its configured tools', () => {
    expect(DEFAULT_AGENT_PERMISSIONS).toEqual({
      claude: { permissionMode: 'auto' },
      codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' },
      agy: { agyLevel: 'auto' },
    });
    expect(DEFAULT_AGY_LEVEL).toBe('auto');
    expect(codexPresetOf({ ...DEFAULT_AGENT_PERMISSIONS.codex, approvalsReviewer: codexDefaultReviewer(DEFAULT_AGENT_PERMISSIONS) })?.id).toBe('auto-review');
    expect(DEFAULT_AGENT_PERMISSIONS).not.toHaveProperty('pi');
    expect(DEFAULT_PI_TOOL_ACCESS).toBe('tools-configured');
    expect(DEFAULT_SETTINGS.agentPermissions).toEqual(DEFAULT_AGENT_PERMISSIONS);
    // A new session's start values, per harness.
    expect(startPermissionsFor('claude', DEFAULT_AGENT_PERMISSIONS)).toEqual({ permissionMode: 'auto' });
    expect(startPermissionsFor('codex', DEFAULT_AGENT_PERMISSIONS)).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' });
    expect(startPermissionsFor('agy', DEFAULT_AGENT_PERMISSIONS)).toEqual({ agyLevel: 'auto' });
    expect(startPermissionsFor('pi', DEFAULT_AGENT_PERMISSIONS)).toEqual({ toolAccess: 'tools-configured' });
  });

  it('every fallback is Ask, a constant of its own that the shipped default cannot move', () => {
    expect(ASK_PERMISSIONS).toEqual({
      claude: { permissionMode: 'default' },
      codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
      agy: { agyLevel: 'default' },
    });
    expect(AGY_FALLBACK_LEVEL).toBe('default');
    expect(codexDefaultReviewer(ASK_PERMISSIONS)).toBe('user');
    expect(dangerousDefaults(ASK_PERMISSIONS)).toEqual([]);
  });

  describe('persisted data: what a profile stored is kept exactly; what is not stored reads as Ask, never the shipped Auto', () => {
    const askStored = { claude: { permissionMode: 'default' }, codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write' }, agy: { agyLevel: 'default' } };

    it('a value that is not stored, or has a shape this build cannot read, is Ask on every harness (an older build erasing the key never loosens a profile)', () => {
      for (const nothing of [undefined, null, {}, 'x', 7, [], { claude: null, codex: null, agy: null }, { claude: {}, codex: {}, agy: {} }, { claude: 'auto', codex: 'auto-review', agy: 'auto' }]) {
        expect(normalizeAgentPermissions(nothing)).toEqual(ASK_PERMISSIONS);
      }
      expect(normalizeSettings({}).agentPermissions).toEqual(ASK_PERMISSIONS);
      expect(normalizeSettings({ agentPermissions: 'x' }).agentPermissions).toEqual(ASK_PERMISSIONS);
      expect(normalizeSettings({ agentPermissions: null }).agentPermissions).toEqual(ASK_PERMISSIONS);
      // The shipped default is in force only where it is written: stored, it reads back exactly.
      expect(normalizeAgentPermissions(JSON.parse(JSON.stringify(DEFAULT_AGENT_PERMISSIONS)))).toEqual(DEFAULT_AGENT_PERMISSIONS);
      expect(normalizeSettings({}).agentPermissions).not.toEqual(DEFAULT_AGENT_PERMISSIONS);
    });

    it("an older build's stored Ask stays Ask on every harness: never filled in from the shipped default", () => {
      expect(normalizeAgentPermissions(askStored)).toEqual(askStored);
      expect(normalizeSettings({ agentPermissions: askStored }).agentPermissions).toEqual(askStored);
      // The stored Codex pair has no reviewer: the user answers, and the key is not added.
      expect(normalizeAgentPermissions(askStored).codex).not.toHaveProperty('approvalsReviewer');
      expect(startPermissionsFor('claude', normalizeAgentPermissions(askStored))).toEqual({ permissionMode: 'default' });
      expect(startPermissionsFor('codex', normalizeAgentPermissions(askStored))).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write' });
      expect(startPermissionsFor('agy', normalizeAgentPermissions(askStored))).toEqual({ agyLevel: 'default' });
      // Written back and read again (a save, a restart): still exactly what was stored.
      expect(normalizeSettings(JSON.parse(JSON.stringify(normalizeSettings({ agentPermissions: askStored })))).agentPermissions).toEqual(askStored);
    });

    it('each harness is judged on its own: one that is not stored (an older build dropped it) is Ask beside one that stored a value', () => {
      // What a build from before agy had a default writes back: Claude and Codex kept, agy gone. agy reads Ask.
      const { agy: _agy, ...twoHarnesses } = askStored;
      expect(normalizeAgentPermissions(twoHarnesses)).toEqual(askStored);
      const auto = JSON.parse(JSON.stringify(DEFAULT_AGENT_PERMISSIONS)) as Record<string, unknown>;
      const { agy: _a, ...autoWithoutAgy } = auto;
      expect(normalizeAgentPermissions(autoWithoutAgy)).toEqual({ ...DEFAULT_AGENT_PERMISSIONS, agy: { agyLevel: 'default' } });
      expect(normalizeAgentPermissions({ agy: { agyLevel: 'plan' } })).toEqual({ ...ASK_PERMISSIONS, agy: { agyLevel: 'plan' } });
      expect(normalizeAgentPermissions({ agy: { agyLevel: 'auto' } })).toEqual({ ...ASK_PERMISSIONS, agy: { agyLevel: 'auto' } });
      expect(normalizeAgentPermissions({ claude: { permissionMode: 'plan' } })).toEqual({ ...ASK_PERMISSIONS, claude: { permissionMode: 'plan' } });
      expect(normalizeAgentPermissions({ codex: { approvalPolicy: 'on-request', sandbox: 'read-only' } }).codex).toEqual({ approvalPolicy: 'on-request', sandbox: 'read-only' });
      // A stored reviewer alone is kept beside the Ask pair; it is never added where it is not stored.
      expect(normalizeAgentPermissions({ codex: { approvalsReviewer: 'auto_review' } }).codex).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' });
    });

    it('a stored value this build cannot read is Ask, never the shipped default', () => {
      expect(normalizeAgentPermissions({ claude: { permissionMode: 'a-newer-mode' } }).claude).toEqual({ permissionMode: 'default' });
      expect(normalizeAgentPermissions({ claude: { permissionMode: null } }).claude).toEqual({ permissionMode: 'default' });
      expect(normalizeAgentPermissions({ agy: { agyLevel: 'bogus' } }).agy).toEqual({ agyLevel: 'default' });
      // Codex is one value: once any field is stored, a missing or invalid one is the Ask pair's and the reviewer the user.
      expect(normalizeAgentPermissions({ codex: { approvalPolicy: 'bogus' } }).codex).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write' });
      expect(normalizeAgentPermissions({ codex: { sandbox: 'read-only' } }).codex).toEqual({ approvalPolicy: 'on-request', sandbox: 'read-only' });
      expect(normalizeAgentPermissions({ codex: { approvalPolicy: 'never', sandbox: 'read-only', approvalsReviewer: 'someone' } }).codex).toEqual({ approvalPolicy: 'never', sandbox: 'read-only' });
    });

    describe('the one-time conversion of the earlier default (convertOldPermissionDefaults)', () => {
      it('converts a stored Ask to Auto on every harness, and reports which', () => {
        expect(convertOldPermissionDefaults(askStored)).toEqual({ permissions: DEFAULT_AGENT_PERMISSIONS, converted: ['claude', 'codex', 'agy'] });
        // An explicit `user` reviewer is the earlier default too.
        expect(convertOldPermissionDefaults({ ...askStored, codex: { ...askStored.codex, approvalsReviewer: 'user' } })?.permissions).toEqual(DEFAULT_AGENT_PERMISSIONS);
      });

      it('converts each harness on its own and keeps every other stored value exactly', () => {
        const mixed = { claude: { permissionMode: 'plan' }, codex: { approvalPolicy: 'on-request', sandbox: 'read-only' }, agy: { agyLevel: 'default' } };
        expect(convertOldPermissionDefaults(mixed)).toEqual({ permissions: { ...mixed, agy: { agyLevel: 'auto' } }, converted: ['agy'] });
        expect(convertOldPermissionDefaults({ ...askStored, agy: { agyLevel: 'accept-edits' } })).toEqual({
          permissions: { ...DEFAULT_AGENT_PERMISSIONS, agy: { agyLevel: 'accept-edits' } },
          converted: ['claude', 'codex'],
        });
      });

      it('converts nothing that is not the earlier default: every other mode, preset, level, and a value that is not stored', () => {
        const kept: unknown[] = [
          undefined,
          null,
          {},
          'x',
          { claude: {}, codex: {}, agy: {} },
          JSON.parse(JSON.stringify(DEFAULT_AGENT_PERMISSIONS)),
          { claude: { permissionMode: 'plan' }, codex: { approvalPolicy: 'never', sandbox: 'danger-full-access' }, agy: { agyLevel: 'plan' } },
          { claude: { permissionMode: 'dontAsk' }, codex: { approvalPolicy: 'on-request', sandbox: 'read-only' }, agy: { agyLevel: 'skip-permissions' } },
          { claude: { permissionMode: 'acceptEdits' }, codex: { approvalPolicy: 'untrusted', sandbox: 'workspace-write' }, agy: { agyLevel: 'accept-edits' } },
          { claude: { permissionMode: 'bypassPermissions' }, codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' }, agy: { agyLevel: 'auto' } },
          // Half of the earlier Codex pair is not the earlier default; a reviewer that is not `user` is not either.
          { codex: { approvalPolicy: 'on-request' } },
          { codex: { sandbox: 'workspace-write' } },
          { codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'guardian_subagent' } },
          { claude: { permissionMode: 'a-newer-mode' }, agy: { agyLevel: 'bogus' } },
        ];
        for (const stored of kept) expect(convertOldPermissionDefaults(stored)).toBeNull();
      });

      it('a harness with nothing stored stays Ask when another converts: only what was stored as the earlier default becomes Auto', () => {
        expect(convertOldPermissionDefaults({ claude: { permissionMode: 'default' } })).toEqual({
          permissions: { ...ASK_PERMISSIONS, claude: { permissionMode: 'auto' } },
          converted: ['claude'],
        });
      });
    });

    it('a patch names everything it means: what it leaves out is the strict reading, never the shipped default', () => {
      const { agy: _agy, ...twoHarnesses } = askStored;
      expect(parseAgentPermissions(twoHarnesses)).toEqual(askStored);
    });
  });

  it('parses only complete, known values', () => {
    const ok = { claude: { permissionMode: 'auto' }, codex: { approvalPolicy: 'never', sandbox: 'read-only' }, agy: { agyLevel: 'plan' } };
    expect(parseAgentPermissions(ok)).toEqual(ok);
    // agy is optional in a patch (absent: Ask, the safe default).
    const { agy: _agy, ...twoKeys } = ok;
    expect(parseAgentPermissions(twoKeys)).toEqual({ ...twoKeys, agy: { agyLevel: 'default' } });
    // Auto is a level Preferences offers and stores, with Plan, Ask, Accept edits and Skip permissions.
    expect(parseAgentPermissions({ ...ok, agy: { agyLevel: 'auto' } })?.agy).toEqual({ agyLevel: 'auto' });
    expect(AGY_DEFAULT_CHOICES).toEqual(['plan', 'default', 'accept-edits', 'auto', 'skip-permissions']);
    expect(AGY_DEFAULT_CHOICES.every(isAgyDefaultLevel)).toBe(true);
    for (const bad of [
      null,
      {},
      { ...ok, claude: { permissionMode: 'delegate' } },
      { ...ok, codex: { approvalPolicy: 'on-failure', sandbox: 'read-only' } },
      { ...ok, codex: { approvalPolicy: 'never', sandbox: 'everywhere' } },
      { ...ok, codex: { approvalPolicy: 'never' } },
      { ...ok, extra: 1 },
      { ...ok, claude: { permissionMode: 'auto', allow: true } },
      // agy: only a level Preferences offers, under its one key (a Claude mode name is no level).
      { ...ok, agy: { agyLevel: 'acceptEdits' } },
      { ...ok, agy: { agyLevel: 'plan', extra: 1 } },
      { ...ok, agy: { permissionMode: 'plan' } },
      { ...ok, agy: 'plan' },
    ]) {
      expect(parseAgentPermissions(bad)).toBeNull();
    }
  });

  it('normalizes a stored value field by field', () => {
    expect(
      normalizeAgentPermissions({ claude: { permissionMode: 'plan' }, codex: { approvalPolicy: 'bogus', sandbox: 'read-only' }, agy: { agyLevel: 'default' } }),
    ).toEqual({
      claude: { permissionMode: 'plan' },
      codex: { approvalPolicy: 'on-request', sandbox: 'read-only' },
      agy: { agyLevel: 'default' },
    });
    expect(normalizeAgentPermissions({ agy: { agyLevel: 'skip-permissions' } }).agy).toEqual({ agyLevel: 'skip-permissions' });
    // A stored Auto is kept (a level Preferences offers); an unknown level is Ask, never kept.
    expect(normalizeAgentPermissions({ agy: { agyLevel: 'auto' } }).agy).toEqual({ agyLevel: 'auto' });
    expect(normalizeAgentPermissions({ agy: { agyLevel: 'bogus' } }).agy).toEqual({ agyLevel: 'default' });
  });

  it('marks the dangerous values and the changed ones', () => {
    expect(['bypassPermissions', 'never', 'danger-full-access'].every(isDangerousPermission)).toBe(true);
    expect(['default', 'auto', 'acceptEdits', 'plan', 'untrusted', 'on-request', 'read-only', 'workspace-write'].some(isDangerousPermission)).toBe(false);
    // The badge is measured against Ask, never the shipped default: Auto keeps `changed` although sessions start in it.
    expect(permissionTone('permissionMode', 'default')).toBeUndefined();
    expect(permissionTone('permissionMode', 'auto')).toBe('changed');
    expect(permissionTone('permissionMode', 'bypassPermissions')).toBe('danger');
    expect(codexPermissionsTone({ approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'user' })).toBeUndefined();
    expect(hasDangerous({ approvalPolicy: 'on-request', sandbox: 'danger-full-access' })).toBe(true);
    expect(startPermissionsFor('codex', ASK_PERMISSIONS)).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write' });
    expect(startPermissionsFor('claude', ASK_PERMISSIONS)).toEqual({ permissionMode: 'default' });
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

describe('Codex reviewer Preferences default', () => {
  const autoReview: AgentPermissions = {
    claude: { permissionMode: 'default' },
    codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' },
    agy: { agyLevel: 'default' },
  };

  it('a config with no reviewer starts Codex with the user answering, and never carries the key', () => {
    expect(ASK_PERMISSIONS.codex).not.toHaveProperty('approvalsReviewer');
    expect(codexDefaultReviewer(ASK_PERMISSIONS)).toBe('user');
    expect(startPermissionsFor('codex', ASK_PERMISSIONS)).not.toHaveProperty('approvalsReviewer');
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
      const stored = {
        claude: { permissionMode: 'acceptEdits' },
        codex: { approvalPolicy: 'never', sandbox: 'read-only', approvalsReviewer: bad },
        agy: { agyLevel: 'default' },
      };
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
    expect(newlyDangerous(autoReview, ASK_PERMISSIONS)).toEqual(['auto_review']);
    expect(newlyDangerous(autoReview, autoReview)).toEqual([]);
    expect(newlyDangerous({ ...autoReview, claude: { permissionMode: 'plan' } }, autoReview)).toEqual([]);
    expect(newlyDangerous(ASK_PERMISSIONS, autoReview)).toEqual([]);
  });

  it('the shipped default needs no confirm where it is in force, and one again (a Reset included) once the profile moved off it', () => {
    // A fresh profile: the shipped default is what is in force, so nothing in it is new.
    expect(newlyDangerous(DEFAULT_AGENT_PERMISSIONS, DEFAULT_AGENT_PERMISSIONS)).toEqual([]);
    // Another change on a fresh profile (Claude to Plan) asks for nothing either.
    expect(newlyDangerous({ ...DEFAULT_AGENT_PERMISSIONS, claude: { permissionMode: 'plan' } }, DEFAULT_AGENT_PERMISSIONS)).toEqual([]);
    // A profile that stored Ask going to the shipped default (the row's Reset): Auto-review is new and dangerous.
    expect(newlyDangerous(DEFAULT_AGENT_PERMISSIONS, ASK_PERMISSIONS)).toEqual(['auto_review']);
    // Claude Auto and agy Auto are not dangerous: only Codex's reviewer asks for the confirm.
    expect(newlyDangerous({ ...ASK_PERMISSIONS, claude: { permissionMode: 'auto' }, agy: { agyLevel: 'auto' } }, ASK_PERMISSIONS)).toEqual([]);
    expect(newlyDangerous({ ...ASK_PERMISSIONS, agy: { agyLevel: 'skip-permissions' } }, ASK_PERMISSIONS)).toEqual(['skip-permissions']);
  });

  it('settings:set is given every dangerous value a default holds, the shipped Auto-review included', () => {
    expect(dangerousDefaults(DEFAULT_AGENT_PERMISSIONS)).toEqual(['auto_review']);
    expect(dangerousDefaults({ ...ASK_PERMISSIONS, claude: { permissionMode: 'auto' }, agy: { agyLevel: 'auto' } })).toEqual([]);
    expect(dangerousDefaults({ claude: { permissionMode: 'bypassPermissions' }, codex: { approvalPolicy: 'never', sandbox: 'danger-full-access' }, agy: { agyLevel: 'skip-permissions' } })).toEqual([
      'bypassPermissions',
      'never',
      'danger-full-access',
      'skip-permissions',
    ]);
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

  // GT20: grok has one level, Ask. Nothing is stored for it; a stored value is kept only when it is that level.
  it('grok: no entry in the shipped default or the Ask fallback, and every start value is Ask (GT20)', () => {
    expect('grok' in DEFAULT_AGENT_PERMISSIONS).toBe(false);
    expect('grok' in ASK_PERMISSIONS).toBe(false);
    expect(startPermissionsFor('grok', DEFAULT_AGENT_PERMISSIONS)).toEqual({ grokLevel: 'ask' });
    expect(startPermissionsFor('grok', ASK_PERMISSIONS)).toEqual({ grokLevel: 'ask' });
    // Another harness's stored level, however loose, never reaches grok's start values, nor grok's theirs.
    const loose: AgentPermissions = {
      claude: { permissionMode: 'bypassPermissions' },
      codex: { approvalPolicy: 'never', sandbox: 'danger-full-access' },
      agy: { agyLevel: 'skip-permissions' },
    };
    expect(startPermissionsFor('grok', loose)).toEqual({ grokLevel: 'ask' });
    const withGrok: AgentPermissions = { ...ASK_PERMISSIONS, grok: { grokLevel: 'ask' } };
    expect(startPermissionsFor('agy', withGrok)).toEqual({ agyLevel: 'default' });
    expect(startPermissionsFor('claude', withGrok)).toEqual({ permissionMode: 'default' });
  });

  it('grok: a stored value is kept only as exactly a grok level; a patch naming anything else is refused (GT20)', () => {
    const ok = { claude: { permissionMode: 'auto' }, codex: { approvalPolicy: 'never', sandbox: 'read-only' }, agy: { agyLevel: 'plan' } };
    // Absent stays absent: a save writes no grok key into a profile that stored none.
    expect(parseAgentPermissions(ok)).toEqual(ok);
    expect(normalizeAgentPermissions(ok)).toEqual(ok);
    expect('grok' in normalizeAgentPermissions(ok)).toBe(false);
    expect(parseAgentPermissions({ ...ok, grok: { grokLevel: 'ask' } })).toEqual({ ...ok, grok: { grokLevel: 'ask' } });
    expect(normalizeAgentPermissions({ ...ok, grok: { grokLevel: 'ask' } }).grok).toEqual({ grokLevel: 'ask' });
    for (const bad of [{ grokLevel: 'auto' }, { grokLevel: 'always-approve' }, { agyLevel: 'default' }, { permissionMode: 'default' }, 'ask', null]) {
      expect(parseAgentPermissions({ ...ok, grok: bad })).toBeNull();
      // Read from storage, it is dropped (Ask where it is used), never kept and never read as Auto.
      const read = normalizeAgentPermissions({ ...ok, grok: bad });
      expect('grok' in read).toBe(false);
      expect(startPermissionsFor('grok', read)).toEqual({ grokLevel: 'ask' });
    }
    // A patch is exact (an extra key refuses it); a stored value is read field by field (the extra key is dropped).
    expect(parseAgentPermissions({ ...ok, grok: { grokLevel: 'ask', extra: 1 } })).toBeNull();
    expect(normalizeAgentPermissions({ ...ok, grok: { grokLevel: 'ask', extra: 1 } }).grok).toEqual({ grokLevel: 'ask' });
  });

  it('grok: only Ask is a level; any other value for its setting is held to the gate (GT20)', () => {
    expect(isDangerousPermissionChoice('grokLevel', 'ask')).toBe(false);
    for (const v of ['auto', 'default', 'always-approve', 'bypassPermissions', 'skip-permissions', 'bogus']) expect(isDangerousPermissionChoice('grokLevel', v)).toBe(true);
  });

  it('agy: Auto is a pick with no confirm (its tone is not danger); Skip permissions and an unknown level are held to the gate', () => {
    expect(AGY_AUTO_TONE).toBe('changed');
    expect(agyLevelDangerous('auto')).toBe(false);
    expect(agyLevelDangerous('skip-permissions')).toBe(true);
    for (const level of ['plan', 'default', 'accept-edits', 'auto']) expect(isDangerousPermissionChoice('agyLevel', level)).toBe(false);
    expect(isDangerousPermissionChoice('agyLevel', 'skip-permissions')).toBe(true);
    expect(isDangerousPermissionChoice('agyLevel', 'bogus')).toBe(true);
    // An agy `auto` is never judged as Claude's value-keyed `auto`, nor the reverse.
    expect(isDangerousPermission('auto')).toBe(false);
  });
});
