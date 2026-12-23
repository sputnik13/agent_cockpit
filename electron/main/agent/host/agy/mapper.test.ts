// @vitest-environment node
/** agy's `session/update`s as transcript items (shapes from P0, placeholder content). */
import { describe, expect, it } from 'vitest';
import type { AgentEvent, AgentItem } from '@shared/agent/types';
import { AgyMapper, mergeTool, plainLine } from './mapper';

const items = (ev: AgentEvent[]): AgentItem[] => ev.flatMap((e) => (e.type === 'item' ? [e.item] : []));

describe('AgyMapper', () => {
  it('message chunks of one message id are one item per segment; a repeated id in the next segment is a new item', () => {
    const m = new AgyMapper('p.');
    const a = m.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a' }, messageId: 'step-1' });
    const b = m.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'b' }, messageId: 'step-1' });
    expect(items(a)).toHaveLength(1);
    expect(items(b)).toHaveLength(0);
    const done = items(m.segment());
    expect(done).toEqual([expect.objectContaining({ kind: 'message', status: 'completed', output: 'ab' })]);
    const c = items(m.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'c' }, messageId: 'step-1' }));
    expect(c[0]!.id).not.toBe(done[0]!.id);
  });

  it('thought chunks are reasoning; user chunks are user events', () => {
    const m = new AgyMapper('p.');
    expect(items(m.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 't' } }))[0]!.kind).toBe('reasoning');
    expect(m.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'u' } })).toEqual([{ type: 'user', text: 'u' }]);
  });

  it('execute is a command with its command line and output; edit a file change with paths and diff; other a tool', () => {
    const m = new AgyMapper('p.');
    m.update({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'execute', title: 'x', status: 'in_progress', rawInput: { CommandLine: 'echo hi' } });
    const cmd = items(m.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawOutput: { output: 'hi\n' } }))[0]!;
    expect(cmd).toMatchObject({ kind: 'command', title: 'echo hi', input: 'echo hi', output: 'hi\n', status: 'completed' });
    const edit = items(m.update({ sessionUpdate: 'tool_call', toolCallId: 't2', kind: 'edit', status: 'failed', content: [{ type: 'diff', path: '/w/a', newText: 'n', oldText: 'o' }] }))[0]!;
    expect(edit).toMatchObject({ kind: 'file-change', paths: ['/w/a'], status: 'failed' });
    expect(edit.output).toContain('+ n');
    const tool = items(m.update({ sessionUpdate: 'tool_call', toolCallId: 't3', kind: 'other', name: 'update_steps', status: 'in_progress', rawInput: { a: 1 } }))[0]!;
    expect(tool).toMatchObject({ kind: 'tool', title: 'update_steps', status: 'running' });
    const interrupted = items(m.settle(true));
    expect(interrupted).toEqual([expect.objectContaining({ id: tool.id, status: 'interrupted' })]);
  });

  it('a completed update carries output, and an exit code when agy names one (not seen in P0)', () => {
    const m = new AgyMapper('p.');
    m.update({ sessionUpdate: 'tool_call', toolCallId: 'e', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'false' } });
    const done = items(m.update({ sessionUpdate: 'tool_call_update', toolCallId: 'e', status: 'failed', rawOutput: { output: 'no', exitCode: 1 } }))[0]!;
    expect(done).toMatchObject({ status: 'failed', output: 'no', meta: { exitCode: 1 } });
  });

  it('merges paths from locations and input', () => {
    const t = mergeTool(undefined, { toolCallId: 'x', locations: [{ path: '/a' }], rawInput: { Path: '/b' } })!;
    expect(t.paths).toEqual(['/a', '/b']);
    expect(mergeTool(undefined, {})).toBeNull();
  });

  it('plainLine removes control and format characters and bounds the length', () => {
    expect(plainLine('a\u0007b\u202ec\nd')).toBe('a b c d');
    expect(plainLine('x'.repeat(300))).toHaveLength(200);
  });
});
