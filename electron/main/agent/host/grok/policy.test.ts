// @vitest-environment node
/** grok's pure rules: tool classification and the watched set (GT39), the `/` list (GT42), held and rate-limit reads. */
import { describe, expect, it } from 'vitest';
import { acpKindOf, grokCommandsOf, heldBy, isGrokReminder, isOwnReadFrame, rateLimitText, toolClassOf, watchesTool } from './policy';

const cls = (name: string, kind: string, readOnly: unknown, namespace = 'grok_build') =>
  toolClassOf({ _meta: { 'x.ai/tool': { name, kind, namespace, read_only: readOnly } } });

describe('the watched set', () => {
  it('only an explicit read_only true is read-only', () => {
    expect(cls('read_file', 'read', true)!.readOnly).toBe(true);
    for (const v of [false, 'true', 1, null, undefined]) expect(cls('x', 'read', v)!.readOnly).toBe(false);
    expect(toolClassOf({})).toBeNull();
  });
  it('watches everything that is not read-only, but search_tool and spawn_subagent of grok_build', () => {
    expect(watchesTool(null, 'other', false)).toBe(true);
    expect(watchesTool(cls('run_terminal_command', 'execute', false), 'execute', false)).toBe(true);
    expect(watchesTool(cls('read_file', 'read', true), 'read', false)).toBe(false);
    expect(watchesTool(cls('search_tool', 'search_tool', false), 'other', false)).toBe(false);
    expect(watchesTool(cls('spawn_subagent', 'task', false), 'other', false)).toBe(false);
    expect(watchesTool(cls('search_tool', 'search_tool', false, 'mcp'), 'other', false)).toBe(true);
    expect(watchesTool(cls('spawn_subagent', 'execute', false), 'other', false)).toBe(true);
    expect(watchesTool(cls('use_tool', 'use_tool', false), 'other', false)).toBe(true);
  });
  it('after allow-edits-session a file change is not watched, a command still is', () => {
    expect(watchesTool(cls('write', 'write', false), 'edit', true)).toBe(false);
    expect(watchesTool(cls('run_terminal_command', 'execute', false), 'execute', true)).toBe(true);
  });
  it("grok's own kind decides what a file change is; ACP's kind only when grok gives none", () => {
    expect(watchesTool(cls('run_terminal_command', 'execute', false), 'edit', true)).toBe(true);
    expect(watchesTool(cls('write', 'write', false), 'other', true)).toBe(false);
    expect(watchesTool(null, 'edit', true)).toBe(false);
    expect(watchesTool(null, 'execute', true)).toBe(true);
  });
  it("grok's read of its own output is not watched, only with no classification", () => {
    expect(watchesTool(null, 'other', false, true)).toBe(false);
    expect(watchesTool(cls('run_terminal_command', 'execute', false), 'other', false, true)).toBe(true);
  });
  it('maps grok kinds to ACP kinds', () => {
    expect(acpKindOf(cls('w', 'write', false))).toBe('edit');
    expect(acpKindOf(cls('r', 'execute', false))).toBe('execute');
    expect(acpKindOf(null)).toBe('other');
  });
});

describe("grok's own-read shape (get_command_or_subagent_output, as grok 2.0.31 sends it)", () => {
  const input = { task_ids: ['task-1'], timeout_ms: 0 };
  const first = { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'get_command_or_subagent_output', rawInput: input };
  const later = { sessionUpdate: 'tool_call_update', toolCallId: 'c1', kind: 'other', status: 'completed', title: 'get_command_or_subagent_output', rawInput: input, rawOutput: { type: 'TaskOutput', Result: { task_id: 'task-1', status: 'completed', exit_code: 0, output: 'placeholder' } } };
  it('reads the frames grok sends for it', () => {
    expect(isOwnReadFrame(first, true)).toBe(true);
    expect(isOwnReadFrame({ ...later, status: undefined, locations: [] }, false)).toBe(true);
    expect(isOwnReadFrame(later, false)).toBe(true);
    expect(isOwnReadFrame({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' }, false)).toBe(true);
  });
  it.each<[string, Record<string, unknown>, boolean]>([
    ['another title', { ...first, title: 'get_command_output' }, true],
    ['no title on the first frame', { ...first, title: undefined }, true],
    ['no input on the first frame', { ...first, rawInput: undefined }, true],
    ['an input key it does not take', { ...first, rawInput: { ...input, command: 'rm -rf x' } }, true],
    ['task ids that are not strings', { ...first, rawInput: { task_ids: [1] } }, true],
    ['a timeout that is not a number', { ...first, rawInput: { task_ids: ['t'], timeout_ms: '0' } }, true],
    ['input that is not an object', { ...first, rawInput: ['task-1'] }, true],
    ['a kind other than other', { ...first, kind: 'execute' }, true],
    ['a grok classification', { ...first, _meta: { 'x.ai/tool': { name: 'get_command_or_subagent_output', read_only: false } } }, true],
    ['a later frame with another title', { ...later, title: 'Execute `x`' }, false],
    ['a later frame with kind execute', { ...later, kind: 'execute' }, false],
    ['a later frame with another input', { ...later, rawInput: { command: 'x' } }, false],
  ])('is not it: %s', (_name, frame, isFirst) => {
    expect(isOwnReadFrame(frame, isFirst)).toBe(false);
  });
});

describe('reads', () => {
  it('the / list leaves out configuration commands and carries no agy hint', () => {
    const list = grokCommandsOf([{ name: 'compact', description: 'c' }, { name: 'always-approve', description: 'x', input: { hint: 'on|off' } }, { name: 'goal' }, { name: '/hooks-add' }]);
    expect(list).toEqual([
      { name: 'compact', description: 'c', argumentHint: '' },
      { name: 'goal', description: '', argumentHint: '' },
    ]);
    expect(grokCommandsOf('nope')).toBeNull();
  });
  it('held and rate-limit refusals', () => {
    expect(heldBy({ code: 'held_by_other_process', heldBy: 'other_window' })).toBe('other_window');
    expect(heldBy({ code: 'other' })).toBeNull();
    expect(rateLimitText(-32003, { message: 'limit' })).toBe('limit');
    expect(rateLimitText(-32000, { message: 'limit' })).toBeNull();
    expect(isGrokReminder('  <system-reminder> x')).toBe(true);
    expect(isGrokReminder('hello <system-reminder>')).toBe(false);
  });
});
