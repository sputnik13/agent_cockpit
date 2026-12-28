/**
 * Production wiring of `projects:rename` (through the real `registerWindowMoveIpc` and `createWindowMoveDeps`): a
 * rename stores only the label and touches no session. A name is not a connection, so the home session and every
 * attachment stay open (the session manager is a recorder: any call on it other than a read fails the test).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';

const h = vi.hoisted(() => ({
  provider: undefined as unknown,
  calls: [] as unknown[][],
  handlers: new Map<string, (e: unknown, req?: unknown) => unknown>(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (e: unknown, req?: unknown) => unknown) => void h.handlers.set(channel, fn) },
}));

vi.mock('../agent', () => ({
  agentManager: {},
  agentPanes: {},
  agentWindows: { list: () => [], get: () => undefined },
  attentionLedger: {},
  forgetOrphanAgentTab: () => undefined,
  moveAgentTab: () => undefined,
}));
vi.mock('../agent/muxPanes', () => ({ destroyMuxWindowChecked: async () => undefined }));
vi.mock('../config', () => ({ loadSettings: () => ({ terminalBackend: 'cockpit-mux' }) }));
vi.mock('../logger', () => ({ logger: { warn: () => undefined, info: () => undefined, error: () => undefined } }));
vi.mock('../providers', () => ({
  callbackBroker: { setMuxPaneOwner: () => undefined },
  sessionManager: {
    close: (...a: unknown[]) => void h.calls.push(['close', ...a]),
    closeAttachments: (...a: unknown[]) => void h.calls.push(['closeAttachments', ...a]),
    closeAll: (...a: unknown[]) => void h.calls.push(['closeAll', ...a]),
    detach: (...a: unknown[]) => void h.calls.push(['detach', ...a]),
    get: () => h.provider,
    homeLocationOf: () => ({ hostId: 'local', root: '/p' }),
    attachmentSpec: () => undefined,
    statusOf: () => ({ state: 'connected', since: '' }),
  },
}));
vi.mock('../store/modelMeta', () => ({ getModelMetaJsonOn: () => null, MODEL_META_KEYS: {}, setModelMetaOn: () => undefined }));
vi.mock('../store/projectMeta', () => ({
  createHomelessProjectOn: () => undefined,
  deleteHomelessProjectOn: () => undefined,
  demoteToHomelessProjectOn: () => false,
  getProjectMetaOn: () => null,
  listHomelessProjectsOn: () => [],
  promoteHomelessProjectOn: () => undefined,
  renameHomelessProjectOn: () => false,
}));
vi.mock('../store/projects', () => ({
  getProject: () => ({ id: 'p1', connection: { kind: 'local', rootPath: '/p' } }),
  removeProject: () => undefined,
  updateProject: (...a: unknown[]) => void h.calls.push(['updateProject', ...a]),
}));
vi.mock('../store/sqlite', () => ({ getDb: () => ({}) }));
vi.mock('../store/windows', () => ({ deleteWindowOn: () => undefined, getWindowOn: () => null, listWindowsOn: () => ({ records: [], unreadable: [] }), orphanWindowsOn: () => [] }));
vi.mock('./index', () => ({ scopeSpecFrom: () => () => null }));
vi.mock('./windowsCreateIpc', () => ({ terminalWindowsOf: () => [] }));

import { createWindowMoveDeps } from './moveWiring';
import { registerWindowMoveIpc } from './moveIpc';

beforeEach(() => {
  h.calls.length = 0;
  h.handlers.clear();
  registerWindowMoveIpc(
    createWindowMoveDeps({
      hosts: { list: () => [] } as never,
      recorder: { closed: () => undefined, movedIn: () => undefined, ownerOfKey: () => null } as never,
      windowsChanged: () => undefined,
      projectsChanged: () => h.calls.push(['projectsChanged']),
    }),
  );
});

describe('projects:rename in production wiring', () => {
  it('stores the label only and closes, detaches and activates no session', async () => {
    const out = await h.handlers.get(Channels.projectsRename)!({}, { projectId: 'p1', label: 'New name' });
    expect(out).toEqual({ result: { ok: true, label: 'New name' } });
    expect(h.calls).toEqual([['updateProject', 'p1', { label: 'New name' }], ['projectsChanged']]);
  });
});
