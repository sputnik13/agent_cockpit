import { describe, expect, it } from 'vitest';
import { tmuxCommand } from './tmux';

describe('remote session-per-tab tmuxCommand start directory', () => {
  it("escapes '#' (tmux format-expands -c) before shell quoting", () => {
    const cmd = tmuxCommand('s1', "/home/u/C#/#S/#(touch x)/it's here");
    expect(cmd).toContain(`-c '/home/u/C##/##S/##(touch x)/it'\\''s here'`);
  });
  it('omits -c without a directory', () => {
    expect(tmuxCommand('s1', undefined)).not.toContain(' -c ');
  });
});
