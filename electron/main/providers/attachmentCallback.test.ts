/**
 * The production provider factories (step 4, P4.5): a project's attachment to another host is built with no terminal
 * callback, remote (no `callback.bind` handler, so nothing is bound on the host's helper or handled as the home
 * project) and local (no callback environment injected), while a home session keeps both.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/nonexistent', isPackaged: false },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  dialog: {},
}));

vi.mock('../config', async () => {
  const { DEFAULT_SETTINGS } = await vi.importActual<typeof import('@shared/settings')>('@shared/settings');
  return { loadSettings: () => DEFAULT_SETTINGS, saveSettings: () => DEFAULT_SETTINGS, onSettingsSaved: () => () => undefined };
});

import { providerRegistry } from './index';

const REMOTE = { kind: 'remote' as const, user: 'me', host: 'other.invalid', port: 22, remotePath: '/w' };
const LOCAL = { kind: 'local' as const, rootPath: '/tmp/w' };
const hooksOf = (provider: unknown) =>
  provider as { handleCallback?: unknown; callbackEnvironment?: unknown };

describe('provider factories and attachments (P4.5)', () => {
  it('a remote attachment handles no callback; a remote home session does', () => {
    expect(hooksOf(providerRegistry.create({ projectId: 'p', spec: REMOTE })).handleCallback).toBeTypeOf('function');
    expect(hooksOf(providerRegistry.create({ projectId: 'p', spec: REMOTE, attachment: true })).handleCallback).toBeUndefined();
  });

  it('a local attachment injects no callback environment; a local home session does', () => {
    expect(hooksOf(providerRegistry.create({ projectId: 'p', spec: LOCAL })).callbackEnvironment).toBeDefined();
    expect(
      hooksOf(providerRegistry.create({ projectId: 'p', spec: LOCAL, attachment: true })).callbackEnvironment,
    ).toBeUndefined();
  });
});
