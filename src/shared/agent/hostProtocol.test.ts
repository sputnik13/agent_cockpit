import { describe, expect, it } from 'vitest';
import { parseCommand } from './hostProtocol';
import { AGENT_TEXT_LIMIT } from './types';
import { AGENT_IMAGE_MAX_BYTES, AGENT_IMAGES_MAX } from './images';
import { pngImage, pngOfSize, TEXT_FILE } from './fixtures/images';

describe('parseCommand', () => {
  it('rebuilds setting and MCP commands from their own fields only', () => {
    expect(parseCommand({ id: 1, op: 'setting', setting: 'effort', value: 'high', extra: 1 })).toEqual({ id: 1, op: 'setting', setting: 'effort', value: 'high' });
    expect(parseCommand({ id: 2, op: 'mcp', server: 'gmail', action: 'enable' })).toEqual({ id: 2, op: 'mcp', server: 'gmail', action: 'enable' });
  });

  it('rebuilds a queue cancel from its queued message id only', () => {
    expect(parseCommand({ id: 3, op: 'queue-cancel', queueId: 'q2', text: 'x' })).toEqual({ id: 3, op: 'queue-cancel', queueId: 'q2' });
    expect(parseCommand({ id: 3, op: 'queue-cancel' })).toBeNull();
    expect(parseCommand({ id: 4, op: 'queue-send-now', queueId: 'q2' })).toEqual({ id: 4, op: 'queue-send-now', queueId: 'q2' });
    expect(parseCommand({ id: 4, op: 'queue-send-now' })).toBeNull();
    // Rebuilt from its op alone: a field it does not have is dropped.
    expect(parseCommand({ id: 5, op: 'queue-send-all-now', queueId: 'q2' })).toEqual({ id: 5, op: 'queue-send-all-now' });
    expect(parseCommand({ id: 3, op: 'queue-cancel', queueId: '' })).toBeNull();
    expect(parseCommand({ id: 3, op: 'queue-cancel', queueId: 7 })).toBeNull();
  });

  it('rebuilds a /cd move from an absolute, checked directory only', () => {
    expect(parseCommand({ id: 9, op: 'cd', path: '/work/other', extra: 1 })).toEqual({ id: 9, op: 'cd', path: '/work/other' });
    expect(parseCommand({ id: 9, op: 'cd', path: 'C:\\work' })).toEqual({ id: 9, op: 'cd', path: 'C:\\work' });
    // Relative: it would resolve against wherever the harness is now, not where main resolved it.
    expect(parseCommand({ id: 9, op: 'cd', path: 'other' })).toBeNull();
    expect(parseCommand({ id: 9, op: 'cd', path: '~/other' })).toBeNull();
    expect(parseCommand({ id: 9, op: 'cd', path: '' })).toBeNull();
    expect(parseCommand({ id: 9, op: 'cd', path: '/a\nb' })).toBeNull();
    expect(parseCommand({ id: 9, op: 'cd', path: '/a\u202eb' })).toBeNull();
    expect(parseCommand({ id: 9, op: 'cd' })).toBeNull();
    // Taken as sent or not at all: trimming would name another directory than the one main resolved and checked.
    expect(parseCommand({ id: 9, op: 'cd', path: '/work/other ' })).toBeNull();
    expect(parseCommand({ id: 9, op: 'cd', path: ' /work/other' })).toBeNull();
    expect(parseCommand({ id: 9, op: 'cd', path: '/work/other\t' })).toBeNull();
  });

  it('rebuilds a subagent stop from its item id only', () => {
    expect(parseCommand({ id: 7, op: 'subagent-stop', itemId: 'a', taskId: 't' })).toEqual({ id: 7, op: 'subagent-stop', itemId: 'a' });
    expect(parseCommand({ id: 7, op: 'subagent-stop' })).toBeNull();
    expect(parseCommand({ id: 8, op: 'task-stop', itemId: 'a', taskId: 't' })).toEqual({ id: 8, op: 'task-stop', itemId: 'a' });
    expect(parseCommand({ id: 8, op: 'task-stop' })).toBeNull();
    expect(parseCommand({ id: 8, op: 'task-stop', itemId: '' })).toBeNull();
    expect(parseCommand({ id: 9, op: 'background-stop', itemId: 'a' })).toEqual({ id: 9, op: 'background-stop' });
    expect(parseCommand({ id: 10, op: 'send-now-withdraw', sendId: 's', text: 'x' })).toEqual({ id: 10, op: 'send-now-withdraw', sendId: 's' });
    expect(parseCommand({ id: 10, op: 'send-now-withdraw' })).toBeNull();
    expect(parseCommand({ id: 10, op: 'send-now-withdraw', sendId: 7 })).toBeNull();
    expect(parseCommand({ id: 8, op: 'files', query: 'src/ap' })).toEqual({ id: 8, op: 'files', query: 'src/ap' });
    expect(parseCommand({ id: 8, op: 'files', query: '' })).toEqual({ id: 8, op: 'files', query: '' });
    expect(parseCommand({ id: 8, op: 'files', query: 'a'.repeat(201) })).toBeNull();
    expect(parseCommand({ id: 8, op: 'files', query: 3 })).toBeNull();
    expect(parseCommand({ id: 8, op: 'files' })).toBeNull();
    expect(parseCommand({ id: 9, op: 'mcp', server: 'linear', action: 'sign-in' })).toEqual({ id: 9, op: 'mcp', server: 'linear', action: 'sign-in' });
    expect(parseCommand({ id: 7, op: 'subagent-stop', itemId: '' })).toBeNull();
    expect(parseCommand({ id: 7, op: 'subagent-stop', itemId: 7 })).toBeNull();
  });

  it('rebuilds a shell command from one plain line only (checked again on the host)', () => {
    expect(parseCommand({ id: 8, op: 'shell', command: '  ls -la ', confirmed: true, extra: 1 })).toEqual({ id: 8, op: 'shell', command: 'ls -la' });
    expect(parseCommand({ id: 8, op: 'shell', command: 'ls', excludeFromContext: true })).toEqual({ id: 8, op: 'shell', command: 'ls', excludeFromContext: true });
    expect(parseCommand({ id: 8, op: 'shell', command: 'ls', excludeFromContext: false })).toEqual({ id: 8, op: 'shell', command: 'ls' });
    expect(parseCommand({ id: 8, op: 'shell', command: 'ls', excludeFromContext: 'yes' })).toBeNull();
    expect(parseCommand({ id: 8, op: 'shell' })).toBeNull();
    expect(parseCommand({ id: 8, op: 'shell', command: '' })).toBeNull();
    expect(parseCommand({ id: 8, op: 'shell', command: 'ls\nrm -rf x' })).toBeNull();
    expect(parseCommand({ id: 8, op: 'shell', command: 'echo \u001b[2J' })).toBeNull();
    expect(parseCommand({ id: 8, op: 'shell', command: 'rm​ -rf x' })).toBeNull();
    expect(parseCommand({ id: 8, op: 'shell', command: 'x'.repeat(4097) })).toBeNull();
  });

  it('rebuilds a rewind from its point, mode and (for an apply) the outcome it must still find', () => {
    expect(parseCommand({ id: 8, op: 'rewind', point: 'u-1', mode: 'preview', expect: {} })).toEqual({ id: 8, op: 'rewind', point: 'u-1', mode: 'preview' });
    const files = { kind: 'files', files: ['/r/a'], insertions: 2, deletions: 0, other: 1 };
    expect(parseCommand({ id: 8, op: 'rewind', point: 'u-1', mode: 'apply', expect: files })).toEqual({
      id: 8,
      op: 'rewind',
      point: 'u-1',
      mode: 'apply',
      expect: { kind: 'files', files: ['/r/a'], insertions: 2, deletions: 0 },
    });
    expect(parseCommand({ id: 8, op: 'rewind', point: 'T', mode: 'apply', expect: { kind: 'history', turns: 3 } })).toMatchObject({ expect: { kind: 'history', turns: 3 } });
    // An apply names what the user confirmed; without it, or with anything else, it is no command.
    expect(parseCommand({ id: 8, op: 'rewind', point: 'u-1', mode: 'apply' })).toBeNull();
    expect(parseCommand({ id: 8, op: 'rewind', point: 'u-1', mode: 'apply', expect: { kind: 'files', files: [7] } })).toBeNull();
    expect(parseCommand({ id: 8, op: 'rewind', point: 'u-1', mode: 'apply', expect: { kind: 'history', turns: -1 } })).toBeNull();
    expect(parseCommand({ id: 8, op: 'rewind', point: 'u-1', mode: 'apply', expect: { kind: 'all' } })).toBeNull();
    expect(parseCommand({ id: 8, op: 'rewind', point: 'u-1', mode: 'now' })).toBeNull();
    expect(parseCommand({ id: 8, op: 'rewind', point: '../x', mode: 'preview' })).toBeNull();
    expect(parseCommand({ id: 8, op: 'rewind', point: '', mode: 'preview' })).toBeNull();
    expect(parseCommand({ id: 8, op: 'rewind', mode: 'preview' })).toBeNull();
  });

  it('rebuilds a rename from a trimmed, non-empty name only', () => {
    expect(parseCommand({ id: 4, op: 'rename', name: '  fix login  ', extra: 1 })).toEqual({ id: 4, op: 'rename', name: 'fix login' });
    expect(parseCommand({ id: 4, op: 'rename', name: '   ' })).toBeNull();
    expect(parseCommand({ id: 4, op: 'rename' })).toBeNull();
    expect(parseCommand({ id: 4, op: 'rename', name: 'x'.repeat(201) })).toBeNull();
  });

  it('rebuilds an earlier-history command from its op alone', () => {
    expect(parseCommand({ id: 7, op: 'earlier-history', cursor: 'x', rows: [] })).toEqual({ id: 7, op: 'earlier-history' });
  });

  it('rebuilds a compact and a goal command from their own fields only', () => {
    expect(parseCommand({ id: 5, op: 'compact', text: 'x' })).toEqual({ id: 5, op: 'compact' });
    expect(parseCommand({ id: 5, op: 'compact', instructions: '  keep the plan  ' })).toEqual({ id: 5, op: 'compact', instructions: 'keep the plan' });
    expect(parseCommand({ id: 5, op: 'compact', instructions: '   ' })).toEqual({ id: 5, op: 'compact' });
    expect(parseCommand({ id: 5, op: 'compact', instructions: 7 })).toBeNull();
    expect(parseCommand({ id: 5, op: 'compact', instructions: 'x'.repeat(AGENT_TEXT_LIMIT + 1) })).toBeNull();
    expect(parseCommand({ id: 6, op: 'goal', action: 'set', objective: '  ship it  ', extra: 1 })).toEqual({ id: 6, op: 'goal', action: 'set', objective: 'ship it' });
    expect(parseCommand({ id: 6, op: 'goal', action: 'clear', objective: 'x' })).toEqual({ id: 6, op: 'goal', action: 'clear' });
    expect(parseCommand({ id: 6, op: 'goal', action: 'get' })).toEqual({ id: 6, op: 'goal', action: 'get' });
    // A resume carries no objective: the goal's own stays.
    expect(parseCommand({ id: 6, op: 'goal', action: 'resume', objective: 'x', status: 'complete' })).toEqual({ id: 6, op: 'goal', action: 'resume' });
    expect(parseCommand({ id: 6, op: 'goal', action: 'set', objective: '   ' })).toBeNull();
    expect(parseCommand({ id: 6, op: 'goal', action: 'set' })).toBeNull();
    expect(parseCommand({ id: 6, op: 'goal', action: 'set', objective: 'x'.repeat(AGENT_TEXT_LIMIT + 1) })).toBeNull();
    expect(parseCommand({ id: 6, op: 'goal', action: 'pause' })).toBeNull();
    expect(parseCommand({ id: 6, op: 'goal' })).toBeNull();
  });

  it('refuses a malformed one', () => {
    expect(parseCommand({ id: 1, op: 'setting', setting: 'effort' })).toBeNull();
    expect(parseCommand({ id: 1, op: 'setting', setting: '', value: 'x' })).toBeNull();
    expect(parseCommand({ id: 1, op: 'mcp', server: 'gmail', action: 'delete' })).toBeNull();
    expect(parseCommand({ id: 1, op: 'mcp', action: 'enable' })).toBeNull();
  });
});

describe('parseCommand: images in a prompt', () => {
  it('rebuilds a send with images from their own fields; a send without them is unchanged', () => {
    expect(parseCommand({ id: 1, op: 'send', text: 'hi' })).toEqual({ id: 1, op: 'send', text: 'hi' });
    expect(parseCommand({ id: 1, op: 'send', text: 'hi', images: [] })).toEqual({ id: 1, op: 'send', text: 'hi' });
    expect(parseCommand({ id: 1, op: 'send', text: 'hi', images: [{ ...pngImage(), path: '/etc/hosts' }] })).toEqual({
      id: 1,
      op: 'send',
      text: 'hi',
      images: [pngImage()],
    });
  });

  it('refuses the whole command for an image that is not one, too many or too large', () => {
    expect(parseCommand({ id: 1, op: 'send', text: 'hi', images: [{ mimeType: 'image/png', data: TEXT_FILE }] })).toBeNull();
    expect(parseCommand({ id: 1, op: 'send', text: 'hi', images: Array.from({ length: AGENT_IMAGES_MAX + 1 }, () => pngImage()) })).toBeNull();
    expect(parseCommand({ id: 1, op: 'send', text: 'hi', images: [{ mimeType: 'image/png', data: pngOfSize(AGENT_IMAGE_MAX_BYTES + 1) }] })).toBeNull();
    expect(parseCommand({ id: 1, op: 'send', text: 'hi', images: 'x' })).toBeNull();
    expect(parseCommand({ id: 1, op: 'send', text: '', images: [pngImage()] })).toBeNull();
  });
});
