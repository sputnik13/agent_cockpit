/**
 * IPC of first-class hosts (docs/ARCHITECTURE.md "Hosts (first-class, derived from projects)"; Add host
 * and address edits). The renderer names a host by its id; main maps it to
 * the projects it owns and never takes a command line from the renderer. The one
 * address the renderer sends is what the user typed in Add host or Edit address, as
 * fields that main validates (`normalizeHostAddress`), the same trust as a project's
 * own Add and Edit. An edit applies only with the token of the preview the user
 * confirmed. A removal names the address the user confirmed; main re-checks that
 * nothing uses the host. `evt:hosts-changed` tells the renderer to re-read the list when a host's
 * state, name or address changes.
 */
import { ipcMain } from 'electron';
import { Channels } from '@shared/ipc/channels';
import { logger } from '../logger';
import type { HostsService } from './hostsService';
import { noteHosts } from './hostIndex';

export interface HostsIpcDeps {
  service: Pick<
    HostsService,
    'list' | 'connect' | 'disconnect' | 'rename' | 'add' | 'previewEdit' | 'editAddress' | 'remove' | 'onChanged'
  >;
  /** Forward a change to the windows (`evt:hosts-changed`): the main window and the Logs window. */
  send: (payload: { at: string }) => void;
}

/** A host id: `local` or a stored UUID; at most 512 characters (anything else is refused). */
function hostIdOf(v: unknown): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 512) throw new Error('invalid hostId');
  return v;
}

export function registerHostsIpc(deps: HostsIpcDeps): () => void {
  const { service } = deps;
  const off = service.onChanged(() => deps.send({ at: new Date().toISOString() }));

  ipcMain.handle(Channels.hostsList, () => {
    const hosts = service.list();
    // Log entries about a project name its host by id from this answer (hostIndex.ts).
    noteHosts(hosts);
    return { hosts };
  });

  ipcMain.handle(Channels.hostsConnect, async (_e, req: { hostId?: unknown } | undefined) => {
    const hostId = hostIdOf(req?.hostId);
    const result = await service.connect(hostId);
    for (const f of result.failures) {
      logger.error(`hostsConnect: project ${f.projectId} failed to connect: ${f.message}`, {
        context: 'ipc',
        event: 'connection.connect.failed',
        scope: { project: f.projectId },
      });
    }
    return { result };
  });

  ipcMain.handle(Channels.hostsDisconnect, async (_e, req: { hostId?: unknown } | undefined) => ({
    result: await service.disconnect(hostIdOf(req?.hostId)),
  }));

  ipcMain.handle(Channels.hostsRename, (_e, req: { hostId?: unknown; name?: unknown } | undefined) => ({
    host: service.rename(hostIdOf(req?.hostId), req?.name),
  }));

  ipcMain.handle(Channels.hostsAdd, (_e, req: { name?: unknown; address?: unknown } | undefined) => {
    const host = service.add(req?.name, req?.address);
    logger.info(`hostsAdd: added host ${host.hostId} (${host.address ?? ''}); nothing was connected`, {
      context: 'ipc',
      event: 'hosts.added',
    });
    return { host };
  });

  ipcMain.handle(Channels.hostsPreviewEdit, (_e, req: { hostId?: unknown; address?: unknown } | undefined) => ({
    preview: service.previewEdit(hostIdOf(req?.hostId), req?.address),
  }));

  ipcMain.handle(
    Channels.hostsEdit,
    async (_e, req: { hostId?: unknown; address?: unknown; confirm?: unknown } | undefined) => {
      const hostId = hostIdOf(req?.hostId);
      const result = await service.editAddress(hostId, req?.address, req?.confirm);
      logger.info(
        `hostsEdit: host ${hostId} now at ${result.host.address ?? ''}; ` +
          `${result.projectIds.length} project(s) rewritten, ${result.disconnected.length} disconnected first`,
        { context: 'ipc', event: 'hosts.address-edited' },
      );
      return { result };
    },
  );

  ipcMain.handle(Channels.hostsRemove, (_e, req: { hostId?: unknown; address?: unknown } | undefined) => {
    const hostId = hostIdOf(req?.hostId);
    service.remove(hostId, req?.address);
    logger.info(`hostsRemove: removed host ${hostId} (${String(req?.address)}); no project, window or note used it`, {
      context: 'ipc',
      event: 'hosts.removed',
    });
    return { hostId };
  });

  return off;
}
