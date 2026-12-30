// @vitest-environment node
/** One writer per grok session (GT16 decision, GT44, GT50): the pure start decision. */
import { describe, expect, it } from 'vitest';
import type { BrokerListing } from '../broker';
import { GROK_CHILD_SESSION, GROK_HELD_OTHER_ROOT, GROK_LIST_FAILED, GROK_NOT_LISTED, grokStartDecision } from './singleWriter';

const S = '0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';
const CHILD = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const broker = (over: Partial<BrokerListing>): BrokerListing =>
  ({ id: 'b1', sessionId: S, projectId: 'p', root: '/w', title: '', trustKeys: null, trustLevel: '', harness: 'grok', startedAt: '2026-01-01T00:00:00Z', pid: 1, live: true, reachable: true, attached: false, exited: false, exitCode: 0, nextSeq: 0, ...over }) as BrokerListing;

describe('grokStartDecision', () => {
  it('a new session launches whatever the listing', () => {
    expect(grokStartDecision(new Error('x'), { root: '/w' })).toEqual({ kind: 'launch' });
  });
  it('a resume with no listing is refused (fail closed)', () => {
    expect(grokStartDecision(new Error('x'), { root: '/w', sessionId: S })).toEqual({ kind: 'refuse', message: GROK_LIST_FAILED });
  });
  it('attaches to the oldest live holder in the same root; another root refuses', () => {
    const list = [broker({ id: 'b2', startedAt: '2026-01-02T00:00:00Z' }), broker({ id: 'b1' }), broker({ id: 'b0', exited: true }), broker({ id: 'bx', harness: 'agy' })];
    expect(grokStartDecision(list, { root: '/w', sessionId: S })).toEqual({ kind: 'attach', id: 'b1' });
    expect(grokStartDecision(list, { root: '/elsewhere', sessionId: S })).toEqual({ kind: 'refuse', message: GROK_HELD_OTHER_ROOT });
    expect(grokStartDecision([], { root: '/w', sessionId: S })).toEqual({ kind: 'launch' });
  });
  it("a child session id attaches to its parent's broker or is refused, never launched", () => {
    const children = new Map([[CHILD, 'b1']]);
    expect(grokStartDecision([broker({})], { root: '/w', sessionId: CHILD, children })).toEqual({ kind: 'attach', id: 'b1' });
    expect(grokStartDecision([], { root: '/w', sessionId: CHILD, children })).toEqual({ kind: 'refuse', message: GROK_CHILD_SESSION });
    expect(grokStartDecision([broker({ exited: true })], { root: '/w', sessionId: CHILD, children })).toEqual({ kind: 'refuse', message: GROK_CHILD_SESSION });
  });
  it('a session the directory list does not hold is refused', () => {
    expect(grokStartDecision([], { root: '/w', sessionId: S, listed: new Set() })).toEqual({ kind: 'refuse', message: GROK_NOT_LISTED });
    expect(grokStartDecision([], { root: '/w', sessionId: S, listed: new Set([S]) })).toEqual({ kind: 'launch' });
  });
  it('an id grok does not make is refused', () => {
    expect(grokStartDecision([], { root: '/w', sessionId: 'remote-turn-x' }).kind).toBe('refuse');
  });
});
