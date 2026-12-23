// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { piHistoryEvents, piItemKind, piTakesImages, plainText, projectModel, toolNames, type PiStoredMessage } from './mapper';

describe('Pi mapping helpers', () => {
  it('kinds: bash is a command, edit and write change files, the rest are tools', () => {
    expect(['bash', 'edit', 'write', 'read', 'my_ext_tool'].map(piItemKind)).toEqual(['command', 'file-change', 'file-change', 'tool', 'tool']);
  });

  it('a model keeps id, provider, name and window only', () => {
    expect(projectModel({ id: 'm', provider: 'p', name: 'N', contextWindow: 9, baseUrl: 'https://x', headers: { a: 'b' }, cost: {} })).toEqual({
      id: 'm',
      provider: 'p',
      name: 'N',
      contextWindow: 9,
    });
    expect(projectModel({ provider: 'p' })).toBeNull();
  });

  it('toolsAdded holds Tool objects or names', () => {
    expect(toolNames([{ name: 'read' }, 'bash', { other: 1 }, 3])).toEqual(['read', 'bash']);
    expect(toolNames(undefined)).toEqual([]);
  });
});

describe('piHistoryEvents', () => {
  const msg = (type: string, uuid: string, message: Record<string, unknown>): PiStoredMessage => ({ type, uuid, message });

  it('rebuilds users, answers and tool results; a call with no result is interrupted', () => {
    const events = piHistoryEvents(
      [
        msg('user', 'a', { role: 'user', content: 'Q', timestamp: 1 }),
        msg('assistant', 'b', {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'f' } },
            { type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'ls' } },
          ],
          stopReason: 'toolUse',
          timestamp: 2,
        }),
        msg('toolResult', 'c', { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'out' }], isError: false, timestamp: 3 }),
        msg('assistant', 'd', { role: 'assistant', content: [{ type: 'text', text: 'A' }], stopReason: 'stop', timestamp: 4 }),
      ],
      4,
      true,
      'h',
    );
    expect(events[0]).toEqual({ type: 'user', text: 'Q' });
    const last = (id: string) => events.filter((e) => e.type === 'item' && e.item.id === id).at(-1);
    expect(last('c1')).toMatchObject({ item: { status: 'completed', output: 'out', kind: 'tool' } });
    expect(last('c2')).toMatchObject({ item: { status: 'interrupted', kind: 'command', input: 'ls' } });
    expect(events.some((e) => e.type === 'item' && e.item.kind === 'message' && e.item.output === 'A')).toBe(true);
    expect(events.some((e) => e.type === 'notice')).toBe(false);
  });

  it('says how many earlier messages are not shown', () => {
    const one = [msg('user', 'a', { role: 'user', content: 'Q', timestamp: 1 })];
    expect(piHistoryEvents(one, 5, true, 'h')[0]).toMatchObject({ type: 'notice', text: '4 earlier messages are not shown' });
    expect(piHistoryEvents(one, 5, false, 'h')[0]).toMatchObject({ type: 'notice', text: 'At least 4 earlier messages are not shown' });
  });
});

describe('plainText reads a bounded prefix', () => {
  it('a text shorter than the room is cleaned whole and clipped to max', () => {
    expect(plainText('\u001b[31mred\u001b[0m and plain', 200)).toBe('red and plain');
    expect(plainText('x'.repeat(300), 200)).toBe(`${'x'.repeat(199)}…`);
  });

  it('only max * 8 raw characters are read: what lies past them is never shown, and a cut text ends with "…"', () => {
    expect(plainText(`${'\u0001'.repeat(2000)}tail`, 200)).toBe('');
    expect(plainText(`a${'\u0001'.repeat(2000)}tail`, 200)).toBe('a…');
    expect(Array.from(plainText('y'.repeat(5_000_000), 200))).toHaveLength(200);
  });

  it('a cut that splits a surrogate pair drops its lone half', () => {
    expect(plainText(`a${'\u0001'.repeat(14)}\u{1F600}zz`, 2)).toBe('a…');
  });
});

describe('Pi images (gap 24)', () => {
  it('reads only whether a model lists `image` in its input', () => {
    expect(piTakesImages({ id: 'v', input: ['text', 'image'] })).toBe(true);
    expect(piTakesImages({ id: 't', input: ['text'] })).toBe(false);
    expect(piTakesImages({ id: 'x' })).toBe(false);
    expect(piTakesImages(null)).toBe(false);
  });

  it('replays a stored image as a placeholder with the text', () => {
    const events = piHistoryEvents(
      [{ type: 'user', uuid: 'u', message: { role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image', data: 'AAAA', mimeType: 'image/gif' }], timestamp: 1 } }] as PiStoredMessage[],
      1,
      true,
      'h',
    );
    expect(events).toEqual([{ type: 'user', text: 'see', images: [{ mimeType: 'image/gif' }] }]);
  });
});
