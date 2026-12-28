/**
 * The folder hint of a strip tab (./tabHints.ts): shown only where it tells two tabs that read alike apart, never
 * as the tab's name, and gone when the tab it told apart closes.
 */
import { describe, expect, it } from 'vitest';
import { tabHints, type HintedTab } from './tabHints';

const tab = (id: string, directory: string | null, over: Partial<HintedTab> = {}): HintedTab => ({
  id,
  type: 'terminal',
  label: 'shell',
  hostId: 'local',
  directory,
  ...over,
});
const hints = (tabs: HintedTab[]): Record<string, string> => Object.fromEntries(tabHints(tabs));

describe('the folder hint', () => {
  it('a tab alone under its name has none', () => {
    expect(hints([tab('a', '/work/api')])).toEqual({});
    expect(hints([tab('a', '/work/api'), tab('b', '/work/web', { label: 'logs' })])).toEqual({});
  });

  it('tabs that read alike in different folders get the last name of each folder', () => {
    expect(hints([tab('a', '/work/api'), tab('b', '/work/web')])).toEqual({ a: 'api', b: 'web' });
  });

  it('tabs that read alike in ONE folder get none: the folder tells nothing apart', () => {
    expect(hints([tab('a', '/work/api'), tab('b', '/work/api/')])).toEqual({});
  });

  it('every tab of a folder gets its hint once another folder is in the group', () => {
    expect(hints([tab('a', '/work/api'), tab('b', '/work/api'), tab('c', '/work/web')])).toEqual({ a: 'api', b: 'api', c: 'web' });
  });

  it('folders that end in the same name are told apart by the shortest tail that differs', () => {
    expect(hints([tab('a', '/work/one/api'), tab('b', '/work/two/api'), tab('c', '/work/web')])).toEqual({ a: 'one/api', b: 'two/api', c: 'web' });
    expect(hints([tab('a', '/x/api'), tab('b', '/api')])).toEqual({ a: 'x/api', b: 'api' });
  });

  it('tabs on different hosts are not told apart by a folder (their host chips do that)', () => {
    expect(hints([tab('a', '/work/api'), tab('b', '/work/web', { hostId: 'host-2' })])).toEqual({});
  });

  it('a terminal and an agent of the same name are not a pair', () => {
    expect(hints([tab('a', '/work/api'), tab('b', '/work/web', { type: 'agent' })])).toEqual({});
    expect(hints([tab('a', '/work/api', { type: 'agent', label: 'Claude' }), tab('b', '/work/web', { type: 'agent', label: 'Claude' })])).toEqual({
      a: 'api',
      b: 'web',
    });
  });

  it('a tab whose folder is not known gets none and does not give the others one', () => {
    expect(hints([tab('a', '/work/api'), tab('b', null)])).toEqual({});
    expect(hints([tab('a', '/work/api'), tab('b', null), tab('c', '/work/web')])).toEqual({ a: 'api', c: 'web' });
  });

  it('goes when the tab it told apart closes', () => {
    const open = [tab('a', '/work/api'), tab('b', '/work/web')];
    expect(hints(open)).toEqual({ a: 'api', b: 'web' });
    expect(hints(open.slice(0, 1))).toEqual({});
  });

  it('the root folder reads as a slash', () => {
    expect(hints([tab('a', '/'), tab('b', '/work')])).toEqual({ a: '/', b: 'work' });
  });
});
