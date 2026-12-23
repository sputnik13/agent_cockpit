import { describe, it, expect } from 'vitest';
import {
  AGENT_IDLE_DEFAULT,
  AGENT_IDLE_MAX_MIN,
  AGENT_IDLE_NEVER,
  AGENT_IDLE_OPTIONS,
  DEFAULT_SETTINGS,
  MUX_SCROLLBACK_LINES_MAX,
  SESSION_IDLE_TIMEOUT_MAX_MIN,
  STRUCTURED_FOLD_MAX_MB_MAX,
  STRUCTURED_FOLD_MAX_MB_MIN,
  WORKGRAPH_COLUMNS_SOFT_CAP_MAX,
  legacyThemeFor,
  normalizeSettings,
  structuredFoldReadMaxBytes,
} from './settings';

describe('normalizeSettings — muxPersistScrollback', () => {
  it('defaults to durable recovery and accepts only an explicit false privacy choice', () => {
    expect(normalizeSettings({}).muxPersistScrollback).toBe(true);
    expect(DEFAULT_SETTINGS.muxPersistScrollback).toBe(true);
    expect(normalizeSettings({ muxPersistScrollback: false }).muxPersistScrollback).toBe(false);
    expect(
      normalizeSettings({ muxPersistScrollback: 'false' as unknown as boolean })
        .muxPersistScrollback,
    ).toBe(true);
  });
});

describe('normalizeSettings — muxScrollbackLines', () => {
  it('defaults to 10,000 and keeps the live history target finite', () => {
    expect(normalizeSettings({}).muxScrollbackLines).toBe(10_000);
    expect(normalizeSettings({ muxScrollbackLines: 12_345.9 }).muxScrollbackLines).toBe(12_345);
    expect(normalizeSettings({ muxScrollbackLines: 0 }).muxScrollbackLines).toBe(10_000);
    expect(
      normalizeSettings({ muxScrollbackLines: MUX_SCROLLBACK_LINES_MAX + 1 }).muxScrollbackLines,
    ).toBe(MUX_SCROLLBACK_LINES_MAX);
  });
});

describe('normalizeSettings — workgraphColumnsSoftCap bounds', () => {
  it('defaults to 2 when absent', () => {
    expect(normalizeSettings({}).workgraphColumnsSoftCap).toBe(2);
    expect(DEFAULT_SETTINGS.workgraphColumnsSoftCap).toBe(2);
  });
  it('keeps a valid value and floors fractionals', () => {
    expect(normalizeSettings({ workgraphColumnsSoftCap: 3 }).workgraphColumnsSoftCap).toBe(3);
    expect(normalizeSettings({ workgraphColumnsSoftCap: 3.9 }).workgraphColumnsSoftCap).toBe(3);
  });
  it('clamps above the max and rejects < 1 / non-numbers to the default', () => {
    expect(normalizeSettings({ workgraphColumnsSoftCap: 99 }).workgraphColumnsSoftCap).toBe(
      WORKGRAPH_COLUMNS_SOFT_CAP_MAX,
    );
    expect(normalizeSettings({ workgraphColumnsSoftCap: 0 }).workgraphColumnsSoftCap).toBe(2);
    expect(
      normalizeSettings({ workgraphColumnsSoftCap: '3' as unknown as number })
        .workgraphColumnsSoftCap,
    ).toBe(2);
  });
});

describe('normalizeSettings — structuredFoldMaxMb bounds', () => {
  it('defaults to 10 when absent', () => {
    expect(normalizeSettings({}).structuredFoldMaxMb).toBe(10);
    expect(DEFAULT_SETTINGS.structuredFoldMaxMb).toBe(10);
  });

  it('keeps a valid value and floors fractionals', () => {
    expect(normalizeSettings({ structuredFoldMaxMb: 25 }).structuredFoldMaxMb).toBe(25);
    expect(normalizeSettings({ structuredFoldMaxMb: 25.9 }).structuredFoldMaxMb).toBe(25);
  });

  it('clamps above the max', () => {
    expect(normalizeSettings({ structuredFoldMaxMb: 500 }).structuredFoldMaxMb).toBe(
      STRUCTURED_FOLD_MAX_MB_MAX,
    );
    expect(
      normalizeSettings({ structuredFoldMaxMb: STRUCTURED_FOLD_MAX_MB_MAX }).structuredFoldMaxMb,
    ).toBe(STRUCTURED_FOLD_MAX_MB_MAX);
  });

  it('rejects < MIN -> default (deliberate asymmetry: NOT clamped up to MIN, unlike the above-MAX case)', () => {
    expect(normalizeSettings({ structuredFoldMaxMb: 0 }).structuredFoldMaxMb).toBe(10);
    expect(
      normalizeSettings({ structuredFoldMaxMb: STRUCTURED_FOLD_MAX_MB_MIN - 1 })
        .structuredFoldMaxMb,
    ).toBe(10);
  });

  it('keeps the exact MIN value verbatim', () => {
    expect(
      normalizeSettings({ structuredFoldMaxMb: STRUCTURED_FOLD_MAX_MB_MIN }).structuredFoldMaxMb,
    ).toBe(STRUCTURED_FOLD_MAX_MB_MIN);
  });

  it('rejects non-numbers, NaN, Infinity, and a missing field -> default', () => {
    expect(
      normalizeSettings({ structuredFoldMaxMb: '25' as unknown as number }).structuredFoldMaxMb,
    ).toBe(10);
    expect(normalizeSettings({ structuredFoldMaxMb: NaN }).structuredFoldMaxMb).toBe(10);
    expect(normalizeSettings({ structuredFoldMaxMb: Infinity }).structuredFoldMaxMb).toBe(10);
    expect(normalizeSettings({}).structuredFoldMaxMb).toBe(10);
  });

  it('round-trips through normalizeSettings: the field appears in the return object and survives a full-settings pass unchanged', () => {
    const once = normalizeSettings({ structuredFoldMaxMb: 42 });
    expect(once).toHaveProperty('structuredFoldMaxMb', 42);
    // Feeding an already-normalized settings object back through must
    // preserve the field verbatim — a genuine round trip, not just a
    // single-field construction.
    expect(normalizeSettings(once).structuredFoldMaxMb).toBe(42);
  });
});

// local_repo_explorer-ftbq: the read-cap override that makes the
// structural-fold size degrade actually reachable — see the function's own
// doc comment in settings.ts for the full rationale.
describe('structuredFoldReadMaxBytes', () => {
  it('is exactly 2x the threshold, in bytes', () => {
    expect(structuredFoldReadMaxBytes(1)).toBe(2 * 1024 * 1024);
    expect(structuredFoldReadMaxBytes(10)).toBe(20 * 1024 * 1024);
    expect(structuredFoldReadMaxBytes(100)).toBe(200 * 1024 * 1024);
  });

  it('is strictly greater than the threshold it is derived from (bytes)', () => {
    for (const mb of [STRUCTURED_FOLD_MAX_MB_MIN, 10, STRUCTURED_FOLD_MAX_MB_MAX]) {
      expect(structuredFoldReadMaxBytes(mb)).toBeGreaterThan(mb * 1024 * 1024);
    }
  });

  it('is a pure function: same input always yields the same output, no hidden state', () => {
    expect(structuredFoldReadMaxBytes(7)).toBe(structuredFoldReadMaxBytes(7));
  });
});

describe('normalizeSettings — tmuxPauseMode', () => {
  it('defaults to false (opt-in)', () => {
    expect(normalizeSettings({}).tmuxPauseMode).toBe(false);
    expect(DEFAULT_SETTINGS.tmuxPauseMode).toBe(false);
  });
  it('is true only for an exact boolean true', () => {
    expect(normalizeSettings({ tmuxPauseMode: true }).tmuxPauseMode).toBe(true);
    expect(normalizeSettings({ tmuxPauseMode: 'yes' as unknown as boolean }).tmuxPauseMode).toBe(
      false,
    );
  });
});

describe('normalizeSettings — tmuxFormatSubscriptions', () => {
  it('defaults to false (opt-in)', () => {
    expect(normalizeSettings({}).tmuxFormatSubscriptions).toBe(false);
    expect(DEFAULT_SETTINGS.tmuxFormatSubscriptions).toBe(false);
  });
  it('is true only for an exact boolean true', () => {
    expect(normalizeSettings({ tmuxFormatSubscriptions: true }).tmuxFormatSubscriptions).toBe(true);
    expect(
      normalizeSettings({ tmuxFormatSubscriptions: 1 as unknown as boolean })
        .tmuxFormatSubscriptions,
    ).toBe(false);
  });
});

describe('normalizeSettings — wrapLines', () => {
  it('defaults to false (horizontal scroll)', () => {
    expect(normalizeSettings({}).wrapLines).toBe(false);
    expect(DEFAULT_SETTINGS.wrapLines).toBe(false);
  });
  it('is true only for an exact boolean true', () => {
    expect(normalizeSettings({ wrapLines: true }).wrapLines).toBe(true);
    expect(normalizeSettings({ wrapLines: 'on' as unknown as boolean }).wrapLines).toBe(false);
  });
});

describe('normalizeSettings — diagramWidth', () => {
  it('defaults to centered', () => {
    expect(normalizeSettings({}).diagramWidth).toBe('centered');
    expect(DEFAULT_SETTINGS.diagramWidth).toBe('centered');
  });
  it('accepts centered, fit and natural; coerces anything else to centered', () => {
    expect(normalizeSettings({ diagramWidth: 'centered' }).diagramWidth).toBe('centered');
    expect(normalizeSettings({ diagramWidth: 'fit' }).diagramWidth).toBe('fit');
    expect(normalizeSettings({ diagramWidth: 'natural' }).diagramWidth).toBe('natural');
    for (const bad of ['wide', '', 1, null, true, {}]) {
      expect(normalizeSettings({ diagramWidth: bad as unknown as 'fit' }).diagramWidth).toBe(
        'centered',
      );
    }
  });
});

describe('normalizeSettings — renderedDiffHighlighting', () => {
  it('defaults to true (unlike the other opt-in booleans, so upgrading preserves always-on diff highlighting)', () => {
    expect(normalizeSettings({}).renderedDiffHighlighting).toBe(true);
    expect(DEFAULT_SETTINGS.renderedDiffHighlighting).toBe(true);
  });
  it('is false only for an exact boolean false', () => {
    expect(normalizeSettings({ renderedDiffHighlighting: false }).renderedDiffHighlighting).toBe(
      false,
    );
    expect(
      normalizeSettings({ renderedDiffHighlighting: 'off' as unknown as boolean })
        .renderedDiffHighlighting,
    ).toBe(true);
  });
});

describe('normalizeSettings — sessionIdleTimeoutMin bounds', () => {
  it('defaults to 20 when absent', () => {
    expect(normalizeSettings({}).sessionIdleTimeoutMin).toBe(20);
    expect(DEFAULT_SETTINGS.sessionIdleTimeoutMin).toBe(20);
  });

  it('keeps 0 (disabled) verbatim', () => {
    expect(normalizeSettings({ sessionIdleTimeoutMin: 0 }).sessionIdleTimeoutMin).toBe(0);
  });

  it('keeps a valid in-range value', () => {
    expect(normalizeSettings({ sessionIdleTimeoutMin: 45 }).sessionIdleTimeoutMin).toBe(45);
  });

  it('floors fractional values to an integer', () => {
    expect(normalizeSettings({ sessionIdleTimeoutMin: 12.9 }).sessionIdleTimeoutMin).toBe(12);
  });

  it('clamps to the upper sanity bound', () => {
    expect(normalizeSettings({ sessionIdleTimeoutMin: 99999 }).sessionIdleTimeoutMin).toBe(
      SESSION_IDLE_TIMEOUT_MAX_MIN,
    );
  });

  it('rejects negatives -> default', () => {
    expect(normalizeSettings({ sessionIdleTimeoutMin: -5 }).sessionIdleTimeoutMin).toBe(20);
  });

  it('rejects non-numbers -> default', () => {
    expect(
      normalizeSettings({ sessionIdleTimeoutMin: '30' as unknown as number }).sessionIdleTimeoutMin,
    ).toBe(20);
    expect(normalizeSettings({ sessionIdleTimeoutMin: NaN }).sessionIdleTimeoutMin).toBe(20);
    expect(normalizeSettings({ sessionIdleTimeoutMin: Infinity }).sessionIdleTimeoutMin).toBe(20);
  });
});

describe('normalizeSettings — showRunPanel', () => {
  it('defaults to false when absent', () => {
    expect(normalizeSettings({}).showRunPanel).toBe(false);
    expect(DEFAULT_SETTINGS.showRunPanel).toBe(false);
  });

  it('keeps true verbatim', () => {
    expect(normalizeSettings({ showRunPanel: true }).showRunPanel).toBe(true);
  });

  it('coerces non-true (incl. truthy non-boolean) to false', () => {
    expect(normalizeSettings({ showRunPanel: false }).showRunPanel).toBe(false);
    expect(normalizeSettings({ showRunPanel: 1 as unknown as boolean }).showRunPanel).toBe(false);
    expect(normalizeSettings({ showRunPanel: 'yes' as unknown as boolean }).showRunPanel).toBe(
      false,
    );
  });
});

describe('normalizeSettings — byobuKeybindings', () => {
  it('defaults to true when absent', () => {
    expect(normalizeSettings({}).byobuKeybindings).toBe(true);
    expect(DEFAULT_SETTINGS.byobuKeybindings).toBe(true);
  });

  it('keeps true verbatim', () => {
    expect(normalizeSettings({ byobuKeybindings: true }).byobuKeybindings).toBe(true);
  });

  it('keeps an explicit false and enables non-false legacy values', () => {
    expect(normalizeSettings({ byobuKeybindings: false }).byobuKeybindings).toBe(false);
    expect(normalizeSettings({ byobuKeybindings: 1 as unknown as boolean }).byobuKeybindings).toBe(
      true,
    );
  });
});

describe('normalizeSettings — devEnv', () => {
  it('defaults to systemd-scope at 32768 MB when absent', () => {
    expect(normalizeSettings({}).devEnv).toEqual({ mode: 'systemd-scope', memoryMaxMb: 32768, tasksMax: 4096 });
    expect(DEFAULT_SETTINGS.devEnv).toEqual({ mode: 'systemd-scope', memoryMaxMb: 32768, tasksMax: 4096 });
  });

  it('keeps a valid mode + memory', () => {
    expect(normalizeSettings({ devEnv: { mode: 'tmux', memoryMaxMb: 8192 } }).devEnv).toEqual({
      mode: 'tmux',
      memoryMaxMb: 8192,
      tasksMax: 4096,
    });
  });

  it('falls back the mode on an unknown value (incl. reserved devcontainer)', () => {
    expect(normalizeSettings({ devEnv: { mode: 'devcontainer' } }).devEnv.mode).toBe(
      'systemd-scope',
    );
    expect(normalizeSettings({ devEnv: { mode: 'nonsense' } }).devEnv.mode).toBe('systemd-scope');
  });

  it('rejects an out-of-range / non-numeric memory cap and floors fractions', () => {
    expect(
      normalizeSettings({ devEnv: { mode: 'systemd-scope', memoryMaxMb: 0 } }).devEnv.memoryMaxMb,
    ).toBe(32768);
    expect(
      normalizeSettings({ devEnv: { mode: 'systemd-scope', memoryMaxMb: 10 } }).devEnv.memoryMaxMb,
    ).toBe(32768);
    expect(
      normalizeSettings({
        devEnv: { mode: 'systemd-scope', memoryMaxMb: 'lots' as unknown as number },
      }).devEnv.memoryMaxMb,
    ).toBe(32768);
    expect(
      normalizeSettings({ devEnv: { mode: 'systemd-scope', memoryMaxMb: 4096.7 } }).devEnv
        .memoryMaxMb,
    ).toBe(4096);
  });
});

describe('normalizeSettings — terminalRenderer', () => {
  it('defaults to dom when absent or unknown', () => {
    expect(normalizeSettings({}).terminalRenderer).toBe('dom');
    expect(normalizeSettings({ terminalRenderer: 'nope' as never }).terminalRenderer).toBe('dom');
    expect(DEFAULT_SETTINGS.terminalRenderer).toBe('dom');
  });
  it('preserves dom / webgl (xterm adapter) and accepts wterm', () => {
    expect(normalizeSettings({ terminalRenderer: 'dom' }).terminalRenderer).toBe('dom');
    expect(normalizeSettings({ terminalRenderer: 'webgl' }).terminalRenderer).toBe('webgl');
    expect(normalizeSettings({ terminalRenderer: 'wterm' }).terminalRenderer).toBe('wterm');
  });
  it('keeps renderer selection independent from the Cockpit mux backend', () => {
    const normalized = normalizeSettings({
      terminalBackend: 'cockpit-mux',
      terminalRenderer: 'dom',
    });
    expect(normalized.terminalBackend).toBe('cockpit-mux');
    expect(normalized.terminalRenderer).toBe('dom');
  });
});

describe('normalizeSettings — Cockpit-mux default promotion', () => {
  it('uses a caller-supplied backend default only when no explicit backend exists', () => {
    expect(normalizeSettings({}, { defaultTerminalBackend: 'cockpit-mux' }).terminalBackend).toBe(
      'cockpit-mux',
    );
    expect(
      normalizeSettings(
        { terminalBackend: 'control-mode' },
        { defaultTerminalBackend: 'cockpit-mux' },
      ).terminalBackend,
    ).toBe('control-mode');
  });

  it('ignores the legacy migration flag without changing the selected backend', () => {
    const normalized = normalizeSettings({
      terminalBackend: 'session-per-tab',
      terminalBackendMigration: 'pending',
    });

    expect(normalized.terminalBackend).toBe('session-per-tab');
    expect(normalized).not.toHaveProperty('terminalBackendMigration');
  });
});

describe('normalizeSettings — contentMode', () => {
  it('defaults to null when absent', () => {
    expect(normalizeSettings({}).contentMode).toBeNull();
    expect(DEFAULT_SETTINGS.contentMode).toBeNull();
  });

  it('accepts each of the three valid mode strings verbatim', () => {
    expect(normalizeSettings({ contentMode: 'diff' }).contentMode).toBe('diff');
    expect(normalizeSettings({ contentMode: 'rendered' }).contentMode).toBe('rendered');
    expect(normalizeSettings({ contentMode: 'raw' }).contentMode).toBe('raw');
  });

  it('falls back to null for an invalid/unrecognized string', () => {
    expect(
      normalizeSettings({ contentMode: 'nonsense' as unknown as never }).contentMode,
    ).toBeNull();
    expect(normalizeSettings({ contentMode: 'image' as unknown as never }).contentMode).toBeNull();
  });

  it('falls back to null for a malformed (non-string) value', () => {
    expect(normalizeSettings({ contentMode: 42 as unknown as never }).contentMode).toBeNull();
    expect(normalizeSettings({ contentMode: true as unknown as never }).contentMode).toBeNull();
    expect(normalizeSettings({ contentMode: {} as unknown as never }).contentMode).toBeNull();
  });

  it('null is explicitly preserved (not treated as malformed)', () => {
    expect(normalizeSettings({ contentMode: null }).contentMode).toBeNull();
  });
});

describe('normalizeSettings — followTerminalCwd', () => {
  it('defaults to false when absent', () => {
    expect(normalizeSettings({}).followTerminalCwd).toBe(false);
    expect(DEFAULT_SETTINGS.followTerminalCwd).toBe(false);
  });

  it('keeps true verbatim', () => {
    expect(normalizeSettings({ followTerminalCwd: true }).followTerminalCwd).toBe(true);
  });

  it('coerces non-true (incl. truthy non-boolean) to false', () => {
    expect(normalizeSettings({ followTerminalCwd: false }).followTerminalCwd).toBe(false);
    expect(
      normalizeSettings({ followTerminalCwd: 1 as unknown as boolean }).followTerminalCwd,
    ).toBe(false);
    expect(
      normalizeSettings({ followTerminalCwd: 'yes' as unknown as boolean }).followTerminalCwd,
    ).toBe(false);
  });
});

describe('devEnv.tasksMax', () => {
  it('accepts a valid value, floors it, and falls back otherwise', () => {
    const t = (v: unknown) =>
      normalizeSettings({ devEnv: { mode: 'systemd-scope', memoryMaxMb: 32768, tasksMax: v } }).devEnv.tasksMax;
    expect(t(8192.7)).toBe(8192);
    expect(t(10)).toBe(4096);
    expect(t('x')).toBe(4096);
    expect(t(undefined)).toBe(4096);
  });
});

describe('agentNotify', () => {
  it('is off by default and for an older settings file (additive key)', () => {
    expect(DEFAULT_SETTINGS.agentNotify).toBe(false);
    expect(normalizeSettings({}).agentNotify).toBe(false);
    expect(normalizeSettings({ theme: 'solarized-dark' }).agentNotify).toBe(false);
  });

  it('keeps true verbatim; anything else is off', () => {
    expect(normalizeSettings({ agentNotify: true }).agentNotify).toBe(true);
    expect(normalizeSettings({ agentNotify: 1 as unknown as boolean }).agentNotify).toBe(false);
    expect(normalizeSettings({ agentNotify: 'true' as unknown as boolean }).agentNotify).toBe(false);
  });
});

describe('normalizeSettings — agentIdleMinutes (how long an idle agent session is kept)', () => {
  it("defaults to the helper's own period: a profile saved before the setting behaves as before", () => {
    expect(DEFAULT_SETTINGS.agentIdleMinutes).toBe(AGENT_IDLE_DEFAULT);
    expect(normalizeSettings({}).agentIdleMinutes).toBe(AGENT_IDLE_DEFAULT);
    expect(AGENT_IDLE_DEFAULT).toBe(0); // never sent to the helper
  });

  it('keeps never and a whole number of minutes in bounds', () => {
    for (const v of [AGENT_IDLE_NEVER, 1, 120, AGENT_IDLE_MAX_MIN]) expect(normalizeSettings({ agentIdleMinutes: v }).agentIdleMinutes).toBe(v);
  });

  it('reads anything else as the default: never a value the helper would refuse a start for', () => {
    for (const v of [-2, 0.5, 90.5, AGENT_IDLE_MAX_MIN + 1, Number.NaN, Number.POSITIVE_INFINITY, '120', null, true, {}]) {
      expect(normalizeSettings({ agentIdleMinutes: v as never }).agentIdleMinutes).toBe(AGENT_IDLE_DEFAULT);
    }
  });

  it('every Preferences choice is a value the setting keeps, and both the default and never are offered', () => {
    const values = AGENT_IDLE_OPTIONS.map((o) => Number(o.value));
    for (const v of values) expect(normalizeSettings({ agentIdleMinutes: v }).agentIdleMinutes).toBe(v);
    expect(values).toContain(AGENT_IDLE_DEFAULT);
    expect(values).toContain(AGENT_IDLE_NEVER);
    expect(new Set(values).size).toBe(values.length);
  });
});

describe('normalizeSettings — colour scheme (additive keys beside the legacy theme)', () => {
  it('defaults to the tuned Solarized Dark with "Match the system" off', () => {
    expect(normalizeSettings({})).toMatchObject({
      theme: 'solarized-dark',
      colorScheme: 'solarized-dark',
      matchSystemScheme: false,
      lightScheme: 'solarized-light',
      darkScheme: 'solarized-dark',
    });
  });

  it("takes an older build's file (theme only) to the scheme of the same name", () => {
    expect(normalizeSettings({ theme: 'solarized-light' }).colorScheme).toBe('solarized-light');
    expect(normalizeSettings({ theme: 'solarized-dark' }).colorScheme).toBe('solarized-dark');
    expect(normalizeSettings({ theme: 'nonsense' as never }).colorScheme).toBe('solarized-dark');
  });

  it('prefers a known colorScheme over the legacy theme, and falls back to theme for an unknown one', () => {
    expect(normalizeSettings({ theme: 'solarized-light', colorScheme: 'nord' }).colorScheme).toBe('nord');
    expect(
      normalizeSettings({ theme: 'solarized-light', colorScheme: 'user-made' as never }).colorScheme,
    ).toBe('solarized-light');
  });

  it('rewrites the legacy theme as the kind of the scheme, so an older build reads the nearest of its two', () => {
    expect(normalizeSettings({ colorScheme: 'github-light' }).theme).toBe('solarized-light');
    expect(normalizeSettings({ colorScheme: 'high-contrast' }).theme).toBe('solarized-dark');
    expect(normalizeSettings({ theme: 'solarized-light', colorScheme: 'gruvbox-dark' }).theme).toBe(
      'solarized-dark',
    );
    expect(legacyThemeFor('solarized-dark-classic')).toBe('solarized-dark');
    expect(legacyThemeFor('solarized-light')).toBe('solarized-light');
  });

  it('keeps only true for matchSystemScheme and only known ids for the light and dark choices', () => {
    expect(normalizeSettings({ matchSystemScheme: 'yes' as never }).matchSystemScheme).toBe(false);
    expect(normalizeSettings({ matchSystemScheme: true }).matchSystemScheme).toBe(true);
    expect(normalizeSettings({ lightScheme: 'github-light', darkScheme: 'nord' })).toMatchObject({
      lightScheme: 'github-light',
      darkScheme: 'nord',
    });
    expect(normalizeSettings({ lightScheme: 'x' as never, darkScheme: 7 as never })).toMatchObject({
      lightScheme: 'solarized-light',
      darkScheme: 'solarized-dark',
    });
  });
});
