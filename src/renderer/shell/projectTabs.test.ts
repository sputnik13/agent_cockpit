// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { remoteProjectLabel } from './ProjectTabs';

describe('remoteProjectLabel (8l84: remote project label defaults to basename)', () => {
  it('uses bare basename when no conflict', () => {
    expect(remoteProjectLabel('myrepo', [])).toBe('myrepo');
  });

  it('uses bare basename when existing projects have different labels', () => {
    const existing = [{ label: 'other-repo' }, { label: 'something' }];
    expect(remoteProjectLabel('myrepo', existing)).toBe('myrepo');
  });

  it('disambiguates a taken basename with a counter, never with user@host', () => {
    const existing = [{ label: 'myrepo' }];
    const label = remoteProjectLabel('myrepo', existing);
    expect(label).toBe('myrepo (2)');
    expect(label).not.toContain('@');
  });

  it('keeps incrementing the counter until unique', () => {
    const existing = [{ label: 'repo' }, { label: 'repo (2)' }, { label: 'repo (3)' }];
    expect(remoteProjectLabel('repo', existing)).toBe('repo (4)');
  });

  it('leaves an older saved `name (user@host)` label alone and counts past the bare name', () => {
    // A label saved by an older build is never rewritten; it only takes its own name.
    const existing = [{ label: 'repo' }, { label: 'repo (alice@h)' }];
    expect(remoteProjectLabel('repo', existing)).toBe('repo (2)');
  });
});
