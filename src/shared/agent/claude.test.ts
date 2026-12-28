import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CLAUDE_MIN_VERSION, claudeVersionAtLeast, parseClaudeVersion } from './claude';

describe('the Claude CLI floor', () => {
  it("is the bundled SDK's claudeCodeVersion (an SDK update fails here until the floor moves)", () => {
    // By file path: the SDK's package.json is not in its exports, so it cannot be required.
    const sdk = JSON.parse(
      readFileSync(join(process.cwd(), 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json'), 'utf8'),
    ) as { claudeCodeVersion?: unknown };
    expect(typeof sdk.claudeCodeVersion).toBe('string');
    expect(CLAUDE_MIN_VERSION).toBe(sdk.claudeCodeVersion);
  });

  it('compares the first line of `claude --version` numerically', () => {
    expect(parseClaudeVersion('2.1.335 (Claude Code)')).toEqual([2, 1, 335]);
    expect(claudeVersionAtLeast('2.1.335 (Claude Code)')).toBe(true);
    expect(claudeVersionAtLeast('2.1.1000 (Claude Code)')).toBe(true);
    expect(claudeVersionAtLeast('3.0.0')).toBe(true);
    expect(claudeVersionAtLeast('2.1.334 (Claude Code)')).toBe(false);
    expect(claudeVersionAtLeast('2.0.999')).toBe(false);
    expect(claudeVersionAtLeast('Claude Code')).toBe(false);
    expect(claudeVersionAtLeast('')).toBe(false);
  });
});
