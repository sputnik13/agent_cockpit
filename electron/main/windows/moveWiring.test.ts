/**
 * Production wiring of the scope `windows:move` works through: taking an agent's split out of a window goes to the
 * scope's own provider as a pane destroy by daemon session id (the view only; nothing stops the agent's session).
 */
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ provider: undefined as unknown }));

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
  updateProject: () => undefined,
}));
vi.mock('../store/sqlite', () => ({ getDb: () => ({}) }));
vi.mock('../store/windows', () => ({ deleteWindowOn: () => undefined, getWindowOn: () => null, listWindowsOn: () => ({ records: [], unreadable: [] }), orphanWindowsOn: () => [] }));
vi.mock('./index', () => ({ scopeSpecFrom: () => () => null }));
vi.mock('./windowsCreateIpc', () => ({ terminalWindowsOf: () => [] }));

import { createWindowMoveDeps } from './moveWiring';

const scopeOf = () => {
  const deps = createWindowMoveDeps({
    hosts: { list: () => [] } as never,
    recorder: { closed: () => undefined, movedIn: () => undefined, ownerOfKey: () => null } as never,
    windowsChanged: () => undefined,
    projectsChanged: () => undefined,
  });
  const scope = deps.move.terminals.scope('p1');
  if (!scope) throw new Error('no scope');
  return scope;
};

describe('the move scope of windows:move', () => {
  it("takes a pane out through the scope's own provider, by its daemon session id", async () => {
    const destroyed: string[] = [];
    h.provider = {
      moveMuxWindow: async () => undefined,
      listMuxTopology: async () => ({ sessions: [] }),
      destroyMuxSession: async (id: string) => void destroyed.push(id),
    };
    await scopeOf().destroyPane('pane-session-7');
    expect(destroyed).toEqual(['pane-session-7']);
  });

  it('a destroy the provider refuses rejects (the move then moves nothing)', async () => {
    h.provider = {
      moveMuxWindow: async () => undefined,
      listMuxTopology: async () => ({ sessions: [] }),
      destroyMuxSession: async () => {
        throw new Error('daemon gone');
      },
    };
    await expect(scopeOf().destroyPane('s')).rejects.toThrow('daemon gone');
  });
});
