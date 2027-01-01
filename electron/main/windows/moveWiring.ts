/**
 * Production deps of `windows:move` and of projects as names: the store, the session manager, the
 * agent registry and tab memory, and the terminal recorder. Built once in main's `whenReady`, after the store is open.
 */
import { parseTerminalScopeId } from '@shared/hostProject/scope';
import { agentManager, agentPanes, agentWindows, attentionLedger, forgetOrphanAgentTab, moveAgentTab, namedAgentWindowInfos } from '../agent';
import { destroyMuxWindowChecked } from '../agent/muxPanes';
import { logger } from '../logger';
import { callbackBroker, sessionManager } from '../providers';
import type { ConnectionSpec, WorkspaceProvider } from '../providers/types';
import type { MuxWindowMoved } from '../providers/remote/muxTerminal';
import { getModelMetaJsonOn, MODEL_META_KEYS, setModelMetaOn } from '../store/modelMeta';
import {
  createHomelessProjectOn,
  deleteHomelessProjectOn,
  demoteToHomelessProjectOn,
  getProjectMetaOn,
  listHomelessProjectsOn,
  promoteHomelessProjectOn,
  renameHomelessProjectOn,
} from '../store/projectMeta';
import { getProject, removeProject, updateProject } from '../store/projects';
import { getDb } from '../store/sqlite';
import { deleteWindowOn, getWindowOn, listWindowsOn, orphanWindowsOn, type WindowRecord } from '../store/windows';
import type { HostsService } from '../hosts';
import { scopeSpecFrom } from './index';
import type { MoveScope, MoveWindowDeps } from './moveWindow';
import { moveWindow } from './moveWindow';
import type { ProjectLifecycleDeps } from './projectLifecycle';
import { closeProjectWindow, forgetOrphanRecord, listProjectWindows, muxPaneOwner, recordKeptHomeWindows } from './moveWiringCore';
import type { TerminalRecorder } from './terminalRecords';
import type { WindowMoveIpcDeps } from './moveIpc';
import { terminalWindowsOf } from './windowsCreateIpc';

type MuxMover = WorkspaceProvider & { moveMuxWindow(windowId: string, targetProjectId: string): Promise<MuxWindowMoved> };
const canMove = (p: WorkspaceProvider | undefined): p is MuxMover =>
  !!p && typeof (p as Partial<MuxMover>).moveMuxWindow === 'function';

const rootOf = (spec: ConnectionSpec | null | undefined): string | null =>
  !spec ? null : spec.kind === 'local' ? spec.rootPath : spec.kind === 'remote' ? spec.remotePath : null;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function createWindowMoveDeps(opts: {
  hosts: Pick<HostsService, 'list'>;
  recorder: TerminalRecorder;
  windowsChanged: (projectId: string) => void;
  projectsChanged: () => void;
}): WindowMoveIpcDeps {
  const warn = (message: string): void => logger.warn(message, 'windows');
  const specFor = scopeSpecFrom(opts.hosts);
  const homeHostOf = (projectId: string): string | null => {
    try {
      return getProject(projectId) ? (sessionManager.homeLocationOf(projectId)?.hostId ?? null) : null;
    } catch {
      return null;
    }
  };
  const isNameOnly = (projectId: string): boolean => getProjectMetaOn(getDb(), projectId)?.homeless === true;
  const connected = (scopeId: string): boolean => sessionManager.statusOf(scopeId)?.state === 'connected';
  const specOfScope = (scopeId: string, projectId: string): ConnectionSpec | null =>
    sessionManager.attachmentSpec(scopeId) ?? (getProject(projectId)?.connection as ConnectionSpec | undefined) ?? null;

  const move: MoveWindowDeps = {
    homeHostOf,
    isNameOnly,
    promote: (projectId, hostId, directory) => {
      const spec = specFor(projectId, hostId, directory);
      if (!spec) throw new Error(`no address is known for host ${hostId}`);
      promoteHomelessProjectOn(getDb(), projectId, spec);
    },
    demote: (projectId) => {
      try {
        return demoteToHomelessProjectOn(getDb(), projectId);
      } catch (err) {
        warn(`a located project was not made name-only again: ${errorText(err)}`);
        return false;
      }
    },
    agents: {
      record: (agentId) => agentWindows.get(agentId),
      moveRecord: (agentId, toProjectId) => agentWindows.move(agentId, toProjectId),
      moveTab: moveAgentTab,
      moveView: (ref, toProjectId) => agentManager.moveView(ref, toProjectId),
      reconcile: (projectId) => {
        // Only a connected project's panes: a reconcile of one with no session would publish "unsupported".
        if (!connected(projectId)) return;
        void agentPanes.reconcile(projectId).catch((err: unknown) => warn(`agent panes not reconciled after a move: ${errorText(err)}`));
      },
    },
    terminals: {
      scope: (scopeId): MoveScope | null => {
        const parsed = parseTerminalScopeId(scopeId);
        const provider = sessionManager.get(scopeId);
        if (!parsed || !canMove(provider)) return null;
        const hostId = parsed.hostId ?? sessionManager.homeLocationOf(parsed.projectId)?.hostId ?? null;
        if (hostId === null) return null;
        const spec = specOfScope(scopeId, parsed.projectId);
        return {
          projectId: parsed.projectId,
          hostId,
          connected: connected(scopeId),
          directory: rootOf(spec) ?? '/',
          spec,
          listMuxTopology: () => provider.listMuxTopology(),
          destroyPane: (sessionId) => provider.destroyMuxSession(sessionId),
          moveMuxWindow: (windowId, target) => provider.moveMuxWindow(windowId, target),
        };
      },
      movedOut: (scopeId, keys) => opts.recorder.movedOut(scopeId, keys),
      movedIn: (projectId, hostId, spec, directory, paneKey) => opts.recorder.movedIn(projectId, hostId, spec, directory, paneKey),
    },
    windowsChanged: opts.windowsChanged,
    projectsChanged: opts.projectsChanged,
    warn,
  };

  const windowsOf = (projectId: string) =>
    listProjectWindows(
      {
        agentWindowIds: (id) => [...agentWindows.list(id), ...namedAgentWindowInfos(id)].map((r) => r.id),
        homeTopology: async (id) => {
          const home = sessionManager.homeLocationOf(id);
          if (!home) throw new Error('the project has no home');
          // The home's windows are known only from its daemon: connect it (a failure refuses the delete).
          await sessionManager.attach(id, home.hostId, rootOf(getProject(id)?.connection as ConnectionSpec) ?? '/');
          const provider = sessionManager.get(id);
          if (!provider) throw new Error('the project is not connected');
          return provider.listMuxTopology();
        },
        offHomeRecords: (id) => terminalWindowsOf({ recorder: opts.recorder, homeOf: (pid) => sessionManager.homeLocationOf(pid) }, id),
      },
      projectId,
    );

  const lifecycle: ProjectLifecycleDeps = {
    isListed: (projectId) => getProject(projectId) !== null,
    isNameOnly,
    createNameOnly: (label) => {
      const meta = createHomelessProjectOn(getDb(), label);
      return { id: meta.projectId, label: meta.label ?? label, sortOrder: meta.sortOrder ?? 0 };
    },
    listNameOnly: () =>
      listHomelessProjectsOn(getDb()).map((m) => ({ id: m.projectId, label: m.label ?? '', sortOrder: m.sortOrder ?? 0 })),
    removeNameOnly: (projectId) => void deleteHomelessProjectOn(getDb(), projectId),
    // Only the stored name, never the connection, so no session is closed (a name is not a connection).
    rename: (projectId, label) => {
      if (getProject(projectId)) {
        updateProject(projectId, { label });
        return true;
      }
      return renameHomelessProjectOn(getDb(), projectId, label);
    },
    openRecordCount: (projectId) => {
      const listing = listWindowsOn(getDb(), { projectId });
      return listing.records.filter((r) => r.closedAt === null).length + listing.unreadable.length + namedAgentWindowInfos(projectId).length;
    },
    removeListed: async (projectId) => {
      // As projects:remove: sessions closed in the app, attachments closed, records kept.
      if (sessionManager.get(projectId)) await sessionManager.close(projectId);
      await sessionManager.closeAttachments(projectId);
      removeProject(projectId);
      attentionLedger.removeProject(projectId);
    },
    windowsOf,
    move: (req) => moveWindow(move, req),
    close: closeProjectWindow({
      closeAgent: (ref) => agentPanes.close(ref),
      provider: (scopeId) => sessionManager.get(scopeId),
      connected,
      topology: (provider) => provider.listMuxTopology(),
      destroyWindow: (provider, projectId, sessionId, windowId, destroyed) =>
        destroyMuxWindowChecked(provider, agentPanes, projectId, sessionId, windowId, (win) => destroyed(win.panes.map((p) => p.key))),
      recordClosed: (scopeId, keys) => opts.recorder.closed(scopeId, keys),
    }),
    recordHomeWindows: (projectId, windows) => {
      if (namedAgentWindowInfos(projectId).length > 0) throw new Error('Close this project’s named agent windows before removing the project.');
      recordKeptHomeWindows({
        homeOf: (id) => sessionManager.homeLocationOf(id),
        specOf: (id) => (getProject(id)?.connection as ConnectionSpec | undefined) ?? null,
        recorder: opts.recorder,
      })(projectId, windows);
    },
    orphanRecords: () => {
      const db = getDb();
      return orphanWindowsOn(db)
        .map((o) => getWindowOn(db, o.id))
        .filter((r): r is WindowRecord => r !== null);
    },
    forgetRecord: forgetOrphanRecord({ forgetTab: forgetOrphanAgentTab, deleteRecord: (id) => deleteWindowOn(getDb(), id), warn }),
    acknowledged: () => {
      const v = getModelMetaJsonOn(getDb(), MODEL_META_KEYS.orphansAcknowledged);
      return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    },
    setAcknowledged: (ids) => setModelMetaOn(getDb(), MODEL_META_KEYS.orphansAcknowledged, JSON.stringify([...ids])),
    projectsChanged: opts.projectsChanged,
    warn,
  };
  // `cockpit open` from a shell of a moved window: attributed by its pane key to the project its record is in now, when
  // that project's home is the same host (the window cannot be anywhere else).
  callbackBroker.setMuxPaneOwner(muxPaneOwner({ homeHostOf, ownerOfKey: (hostId, key) => opts.recorder.ownerOfKey(hostId, key) }));
  return { move, lifecycle };
}
