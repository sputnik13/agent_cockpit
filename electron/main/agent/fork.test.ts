import { describe, expect, it } from 'vitest';
import { emptyAgentView, type AgentView } from '@shared/agent/fold';
import type { AgentLink, HarnessId } from '@shared/agent/types';
import { conversationMark, forkSource, forkTitle } from './fork';

const view = (over: { fork?: boolean; state?: AgentView['state']; sessionId?: string; entries?: AgentView['entries'] } = {}): AgentView => ({
  ...emptyAgentView('e'),
  state: over.state ?? 'idle',
  session: { type: 'session', sessionId: over.sessionId ?? 'S1', capabilities: { fork: over.fork ?? true } } as never,
  entries: over.entries ?? ([{ type: 'user', text: 'hi' }] as never),
});

const source = (over: { harness?: HarnessId | null; root?: string; link?: AgentLink; view?: AgentView } = {}) => ({
  harness: over.harness === undefined ? ('claude' as HarnessId) : over.harness,
  root: over.root ?? '/real/r',
  link: over.link ?? ('attached' as AgentLink),
  view: over.view ?? view(),
});

describe('forkSource', () => {
  it('forks an attached, idle Claude or Codex session with a conversation, from its own directory and session', () => {
    expect(forkSource(source(), false)).toEqual({ harness: 'claude', root: '/real/r', sessionId: 'S1' });
    expect(forkSource(source({ harness: 'codex', view: view({ sessionId: 'T' }) }), false)).toEqual({ harness: 'codex', root: '/real/r', sessionId: 'T' });
    expect(forkSource(source({ harness: 'agy', view: view({ sessionId: 'A' }) }), false)).toEqual({ harness: 'agy', root: '/real/r', sessionId: 'A' });
  });

  it.each([
    ['being restored', source(), true, /being started again/],
    ['a Pi session', source({ harness: 'pi' }), false, /A Pi session cannot be forked/],
    ['an unknown harness', source({ harness: null }), false, /This session cannot be forked/],
    ['not attached', source({ link: 'connecting' as AgentLink }), false, /not running/],
    ['a harness that does not report fork', source({ view: view({ fork: false }) }), false, /cannot be forked/],
    ['a running turn', source({ view: view({ state: 'running' }) }), false, /a turn is running/],
    ['an agy session that does not exist yet', source({ harness: 'agy', view: view({ sessionId: 'pending-1' }) }), false, /no conversation/],
    ['a Codex thread that does not exist yet', source({ harness: 'codex', view: view({ sessionId: 'pending-1' }) }), false, /no conversation/],
    ['no conversation', source({ view: view({ entries: [] }) }), false, /no conversation/],
    ['no known directory', source({ root: '' }), false, /directory is not known/],
  ])('refuses %s', (_why, s, restoring, error) => {
    expect(() => forkSource(s, restoring)).toThrow(error);
  });
});

describe('conversationMark', () => {
  it('moves with a new message, a new item or another epoch, never with a notice', () => {
    const base = view({ entries: [{ key: 'u:1', type: 'user', text: 'hi' }] as never });
    const mark = conversationMark(base);
    expect(conversationMark({ ...base, entries: [...base.entries, { key: 'n:2', type: 'notice', level: 'info', code: 'x', text: 'x' }] })).toBe(mark);
    expect(conversationMark({ ...base, entries: [...base.entries, { key: 'u:3', type: 'user', text: 'again' }] })).not.toBe(mark);
    expect(conversationMark({ ...base, entries: [...base.entries, { key: 'i:a', type: 'item', item: {} as never }] })).not.toBe(mark);
    expect(conversationMark({ ...base, epoch: 'other' })).not.toBe(mark);
    // Another session in the view (the one check the fork makes after agy answered covers it too).
    expect(conversationMark(view({ sessionId: 'S2', entries: base.entries }))).not.toBe(mark);
  });
});

describe('forkTitle', () => {
  it('names the fork after its source, once, within the limit', () => {
    expect(forkTitle('  fix   login ', 'Claude')).toBe('fix login (fork)');
    expect(forkTitle('fix login (fork)', 'Claude')).toBe('fix login (fork)');
    expect(forkTitle('   ', 'Codex')).toBe('Codex (fork)');
    expect(forkTitle('x'.repeat(300), 'Claude')).toHaveLength(200);
  });
});
