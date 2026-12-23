// @vitest-environment node
/** The host's environment scrub: an outer agy session's identity never reaches a new harness (the same names as Go). */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { OUTER_SESSION_ENV, scrubHostEnv } from './hostEnv';

describe('scrubHostEnv', () => {
  it('removes every ANTIGRAVITY_* name the helper removes (remote-helper/agent_spec.go), and keeps the rest', () => {
    const go = readFileSync(resolve(__dirname, '../../../remote-helper/agent_spec.go'), 'utf8');
    const goNames = [...new Set([...go.matchAll(/"(ANTIGRAVITY_[A-Z_]+)"/g)].map((m) => m[1]!))].sort();
    expect(goNames).toHaveLength(10);
    expect(OUTER_SESSION_ENV.filter((n) => n.startsWith('ANTIGRAVITY_')).sort()).toEqual(goNames);
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin', HOME: '/h' };
    for (const n of goNames) env[n] = 'outer';
    scrubHostEnv(env);
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/h' });
  });
});
