import { describe, expect, it } from 'vitest';
import { emptyAgentView } from './fold';
import { ATTENTION_TITLE_LIMIT, attentionOf, isBusy, waitingTitle } from './attention';
import type { AgentPending } from './fold';

const approval = (title: string): AgentPending => ({
  type: 'approval',
  requestId: 'r',
  kind: 'command',
  title,
  detail: 'ls',
  choices: [],
});
const question = (header: string): AgentPending => ({
  type: 'question',
  requestId: 'q',
  blocking: true,
  questions: [{ id: 'a', header, text: 'text', multiSelect: false, isOther: false, isSecret: false }],
});
const view = (state: string, pending: AgentPending[] = []) =>
  ({ ...emptyAgentView(), state, pending }) as never;

describe('attentionOf', () => {
  it('maps a view and a link to the four states', () => {
    expect(attentionOf(view('idle'), 'attached')).toMatchObject({ state: 'idle', pending: 0, title: null });
    expect(attentionOf(view('running'), 'attached').state).toBe('running');
    expect(attentionOf(view('ended'), 'attached').state).toBe('ended');
    expect(attentionOf(view('idle'), 'not-running').state).toBe('ended');
  });

  it('a pending approval or question is needs-you, with the count and the first title', () => {
    const a = attentionOf(view('waiting', [approval('Run rm'), question('Pick')]), 'attached');
    expect(a).toMatchObject({ state: 'needs-you', pending: 2, title: 'Run rm' });
    expect(attentionOf(view('running', [question('Pick one')]), 'attached')).toMatchObject({
      state: 'needs-you',
      title: 'Pick one',
    });
    // What the first waiting request is (the inbox's reason word); unknown without a request.
    expect(a.waiting).toBe('approval');
    expect(attentionOf(view('running', [question('Pick one')]), 'attached').waiting).toBe('question');
    expect(attentionOf({ state: 'waiting' } as never, 'upgrade')).not.toHaveProperty('waiting');
    expect(attentionOf(view('idle'), 'attached')).not.toHaveProperty('waiting');
    // Needs-you wins over running; an ended session has nothing to answer.
    expect(attentionOf(view('ended', [approval('x')]), 'attached').state).toBe('ended');
  });

  it('clips and normalizes the title', () => {
    const long = attentionOf(view('waiting', [approval(`a\n${'b'.repeat(500)}`)]), 'attached').title!;
    expect(long.length).toBe(ATTENTION_TITLE_LIMIT);
    expect(long).not.toContain('\n');
    expect(waitingTitle({ pending: [approval('  ')] })).toBe('Approval');
  });

  it('is unknown while not attached or for another profile, never a need', () => {
    expect(attentionOf(view('waiting', [approval('x')]), 'connecting')).toMatchObject({ state: 'unknown', pending: 0 });
    expect(attentionOf(view('idle'), 'other-profile').state).toBe('unknown');
  });

  it('degrades for an older host: a missing pending list or an unknown state never throws', () => {
    expect(attentionOf({ state: 'idle' } as never, 'upgrade')).toMatchObject({ state: 'idle', pending: 0 });
    expect(attentionOf({ state: 'brand-new-state', pending: [] } as never, 'upgrade').state).toBe('unknown');
    expect(attentionOf({ state: 'waiting' } as never, 'upgrade').state).toBe('needs-you');
  });
});

describe('isBusy', () => {
  it('asks only for a turn or approval, or a host that may be running', () => {
    const at = (state: never, link: never) => ({ state, link });
    expect(isBusy(at('needs-you' as never, 'attached' as never))).toBe(true);
    expect(isBusy(at('running' as never, 'attached' as never))).toBe(true);
    expect(isBusy(at('idle' as never, 'attached' as never))).toBe(false);
    expect(isBusy(at('ended' as never, 'not-running' as never))).toBe(false);
    expect(isBusy(at('unknown' as never, 'connecting' as never))).toBe(true);
    expect(isBusy(at('unknown' as never, 'other-profile' as never))).toBe(false);
    expect(isBusy(null)).toBe(false);
  });
});
