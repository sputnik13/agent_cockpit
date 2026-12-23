import { describe, expect, it } from 'vitest';
import { matchCommands, refusedCommand } from './commandMatch';

const cmd = (name: string) => ({ name, description: '', argumentHint: '' });
const all = [cmd('review'), cmd('git-workflow'), cmd('propose'), cmd('plugin:pre')];
const names = (draft: string) => matchCommands(all, draft).map((c) => c.name);

describe('matchCommands', () => {
  it('offers names that start with the word before names that contain it', () => {
    expect(names('/pr')).toEqual(['propose', 'plugin:pre']);
    expect(names('/')).toHaveLength(4);
    expect(names('/FLOW')).toEqual(['git-workflow']);
  });

  it('offers nothing unless the draft is a lone slash word', () => {
    for (const draft of ['', 'review', ' /review', '/review ', '/review x', '/a\nb']) expect(names(draft)).toEqual([]);
  });
});

describe('refusedCommand', () => {
  const list = [cmd('learn'), { ...cmd('goal'), refused: 'not from the pane' }];
  it('refuses a refused command at any line start, in any case, after any white space', () => {
    for (const draft of ['/goal x', '/goal', 'fix it\n/goal x', '/GOAL x', '/Goal', '\u00a0/goal x', '\u3000/goal', '\ufeff/goal x', ' \t/goal']) {
      expect(refusedCommand(list, draft)).toBe('not from the pane');
    }
  });
  it('lets anything else go', () => {
    for (const draft of ['/goals are words', 'my /goal', '/learn x', 'goal', '/goal-setter']) expect(refusedCommand(list, draft)).toBeNull();
  });
});
