import { describe, expect, it } from 'vitest';
import { HARNESS_STATUS_MAX_BYTES, parseHarnessStatus } from './harnessStatus';

const good = `
version: 1
claude:
  colors: true
  separator: " | "
  lines:
    - [project-name, git-branch, model, context-used]
    - [five-hour-limit, weekly-limit]
codex:
  colors: false
  separator: " · "
  lines:
    - [model-with-reasoning, approval-mode, task-progress]
`;

describe('parseHarnessStatus', () => {
  it('reads both harness sections, mapping approval-mode to permission-mode', () => {
    const { config, notices } = parseHarnessStatus(good);
    expect(notices).toEqual([]);
    expect(config?.claude).toEqual({
      colors: true,
      separator: ' | ',
      lines: [['project-name', 'git-branch', 'model', 'context-used'], ['five-hour-limit', 'weekly-limit']],
    });
    expect(config?.codex).toEqual({ colors: false, separator: ' · ', lines: [['model-with-reasoning', 'permission-mode', 'task-progress']] });
  });

  it('drops unknown items with a notice, and falls back from wrong types', () => {
    const { config, notices } = parseHarnessStatus(
      'version: 1\nclaude:\n  colors: "yes"\n  separator: 5\n  lines:\n    - [model, nope, 7]\n    - oops\n',
    );
    expect(config?.claude).toEqual({ colors: true, separator: ' | ', lines: [['model']] });
    expect(notices.join('\n')).toContain('unknown item "nope"');
    expect(notices.join('\n')).toContain('lines[1]');
  });

  it('ignores unknown top-level keys, and a missing section stays absent', () => {
    const { config } = parseHarnessStatus('version: 1\nfuture: {a: 1}\ncodex:\n  lines: [[model]]\n');
    expect(config).toEqual({ codex: { colors: true, separator: ' | ', lines: [['model']] } });
  });

  it('refuses a file that is oversized, invalid, the wrong version, or not a mapping', () => {
    expect(parseHarnessStatus('a'.repeat(HARNESS_STATUS_MAX_BYTES + 1)).config).toBeNull();
    expect(parseHarnessStatus('version: [1\n').config).toBeNull();
    expect(parseHarnessStatus('version: 2\nclaude: {}\n').config).toBeNull();
    expect(parseHarnessStatus('- a\n- b\n').config).toBeNull();
    expect(parseHarnessStatus('').config).toBeNull();
  });

  it('does not expand aliases or construct custom tags', () => {
    expect(parseHarnessStatus('version: 1\na: &x [model]\nclaude:\n  lines: [*x]\n').config).toBeNull();
    // An unknown tag is not resolved to anything executable: it stays the plain text it tags.
    expect(parseHarnessStatus('version: 1\nclaude:\n  lines: [[!!js/function model]]\n').config?.claude?.lines).toEqual([['model']]);
  });

  it('caps lines, items per line and the separator', () => {
    const many = Array.from({ length: 20 }, () => '[model]').join(', ');
    const { config } = parseHarnessStatus(`version: 1\nclaude:\n  separator: "123456789"\n  lines: [${many}]\n`);
    expect(config?.claude?.lines).toHaveLength(6);
    expect(config?.claude?.separator).toBe(' | ');
  });
});

describe('parseHarnessStatus: the pi section', () => {
  it('reads a pi section with the same shape and rules as the others', () => {
    const { config, notices } = parseHarnessStatus('version: 1\npi:\n  colors: false\n  lines:\n    - [context-used, cost, weekly-limit, nope]\n');
    expect(config?.pi).toEqual({ colors: false, separator: ' | ', lines: [['context-used', 'cost', 'weekly-limit']] });
    expect(notices).toEqual(['pi: unknown item "nope" ignored']);
  });

  it('a pi section beside the others leaves them as they were; without one, pi stays absent', () => {
    const both = parseHarnessStatus('version: 1\nclaude:\n  lines: [[cost]]\npi:\n  lines: [[cost]]\n').config;
    expect(both).toEqual({ claude: { colors: true, separator: ' | ', lines: [['cost']] }, pi: { colors: true, separator: ' | ', lines: [['cost']] } });
    expect(parseHarnessStatus('version: 1\nclaude:\n  lines: [[cost]]\n').config).not.toHaveProperty('pi');
  });

  it('a pi section that is not a mapping is ignored with a notice', () => {
    const { config, notices } = parseHarnessStatus('version: 1\npi: [cost]\n');
    expect(config).toEqual({});
    expect(notices).toEqual(['pi: expected a mapping, ignored']);
  });

  it('a mis-indented pi section (unindented lines:) is YAML null: no section and no notice', () => {
    const { config, notices } = parseHarnessStatus('version: 1\npi:\nlines:\n  - [cost]\n');
    expect(config).toEqual({});
    expect(notices).toEqual([]);
  });
});

describe('parseHarnessStatus: the agy section (wave A3)', () => {
  it('reads an agy section with the same shape and rules; beside the others it changes nothing of theirs', () => {
    const { config, notices } = parseHarnessStatus('version: 1\npi:\n  lines: [[cost]]\nagy:\n  colors: false\n  lines:\n    - [five-hour-limit, weekly-limit, nope]\n');
    expect(config?.agy).toEqual({ colors: false, separator: ' | ', lines: [['five-hour-limit', 'weekly-limit']] });
    expect(config?.pi).toEqual({ colors: true, separator: ' | ', lines: [['cost']] });
    expect(notices).toEqual(['agy: unknown item "nope" ignored']);
    expect(parseHarnessStatus('version: 1\npi:\n  lines: [[cost]]\n').config).not.toHaveProperty('agy');
    expect(parseHarnessStatus('version: 1\nagy: [cost]\n').notices).toEqual(['agy: expected a mapping, ignored']);
  });
});
