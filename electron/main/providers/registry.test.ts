/**
 * The callback hooks a provider is built with (step 4, P4.5): an attachment to another host serves no terminal
 * callback, local or remote (no socket bound or injected, no request handled as the home project).
 */
import { describe, expect, it } from 'vitest';
import { callbackHooksFor } from './registry';

describe('callbackHooksFor', () => {
  const spec = { kind: 'remote' as const, user: 'me', host: 'other', port: 22, remotePath: '/w' };
  const hooks = { handleCallback: () => ({ ok: true }), callbackEnvironment: () => undefined };

  it('gives a home session its hooks', () => {
    expect(callbackHooksFor({ projectId: 'p', spec }, hooks)).toBe(hooks);
    expect(callbackHooksFor({ projectId: 'p', spec, attachment: false }, hooks)).toBe(hooks);
  });

  it('gives an attachment none', () => {
    expect(callbackHooksFor({ projectId: 'p', spec, attachment: true }, hooks)).toEqual({});
  });
});
