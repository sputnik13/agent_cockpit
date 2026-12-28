import { describe, expect, it } from 'vitest';
import { claudeHelperTooOld, claudeNotFound, claudeRefusal, claudeTooOld, claudeVersionUnreadable } from './refusal';

describe("the helper's Claude refusals as the tab's words", () => {
  it('maps each fixed word, naming the host', () => {
    expect(claudeRefusal('agent-start: claude-refused: not-found', 'host-a')).toBe(claudeNotFound('host-a'));
    expect(claudeRefusal('agent-start: claude-refused: version-unreadable', 'host-a')).toBe(claudeVersionUnreadable('host-a'));
    expect(claudeRefusal('agent-start: claude-refused: too-old 2.0.12 2.1.335', 'host-a')).toBe(claudeTooOld('host-a', '2.0.12', '2.1.335'));
    expect(claudeTooOld('host-a', '2.0.12', '2.1.335')).toBe(
      'Claude Code 2.0.12 on host-a is older than this app supports. It needs 2.1.335 or newer. Update Claude Code on host-a, then start again.',
    );
    expect(claudeNotFound('This computer')).toMatch(/`claude` is on the login PATH there/);
  });

  it('says "this host" when the name is not known', () => {
    expect(claudeRefusal('claude-refused: not-found', null)).toBe(claudeNotFound('this host'));
    expect(claudeRefusal('claude-refused: not-found', '  ')).toBe(claudeNotFound('this host'));
  });

  it("maps an older helper's refusal of the floor to how to update it", () => {
    expect(claudeRefusal('agent-start: agent spec: tool access and a minimum version belong to pi', 'host-a')).toBe(claudeHelperTooOld('host-a'));
    expect(claudeRefusal('agent-start: agent spec: unknown field "minVersion"', 'host-a')).toBe(claudeHelperTooOld('host-a'));
  });

  it('leaves anything else alone, Pi words and other refusals included', () => {
    for (const other of ['pi-refused: not-found', 'agent spec: a minimum version belongs to pi and claude', 'agent spec: unknown field "forkFrom"', 'exec: "claude": executable file not found in $PATH']) {
      expect(claudeRefusal(other, 'host-a')).toBeNull();
    }
  });

  it('names no path and never says "home"', () => {
    for (const s of [claudeNotFound('host-a'), claudeVersionUnreadable('host-a'), claudeTooOld('host-a', '1.0.0', '2.0.0'), claudeHelperTooOld('host-a')]) {
      expect(s).not.toMatch(/\/|home/i);
    }
  });
});
