/**
 * IPC of the attention inbox (docs/design/ui-host-project-model.md "Attention inbox"). The ledger is main's; the
 * renderer reads its snapshot, dismisses and clears items by their own id, and says which agent tab of which project
 * is on screen (explicitly addressed: nothing here resolves through "the active project").
 */
import { ipcMain } from 'electron';
import { Channels } from '@shared/ipc/channels';
import type { InboxSnapshot } from '@shared/agent/inbox';
import type { AttentionLedger } from './attentionLedger';

export interface AttentionIpcDeps {
  ledger: Pick<
    AttentionLedger,
    'snapshot' | 'dismiss' | 'clearFinished' | 'markSeen' | 'setVisible' | 'setPublisher'
  >;
  /** Forward a change to the main window (`evt:attention`). */
  send: (snapshot: InboxSnapshot) => void;
}

/** An id of at most 512 printable characters (ids are main's own; anything else is refused). */
function idOf(v: unknown, name: string): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 512) throw new Error(`invalid ${name}`);
  return v;
}

/** An optional id: null (or absent) means none. */
function optionalId(v: unknown, name: string): string | null {
  return v === null || v === undefined ? null : idOf(v, name);
}

export function registerAttentionIpc(deps: AttentionIpcDeps): void {
  const { ledger } = deps;
  ledger.setPublisher(deps.send);

  ipcMain.handle(Channels.attentionList, () => ({ snapshot: ledger.snapshot() }));

  ipcMain.handle(Channels.attentionDismiss, (_e, req: { id?: unknown }) => ({
    dismissed: ledger.dismiss(idOf(req?.id, 'id')),
  }));

  ipcMain.handle(Channels.attentionClearFinished, (_e, req: { projectId?: unknown } | undefined) => {
    ledger.clearFinished(optionalId(req?.projectId, 'projectId'));
    return { ok: true as const };
  });

  ipcMain.handle(Channels.attentionMarkSeen, () => {
    ledger.markSeen();
    return { ok: true as const };
  });

  ipcMain.handle(Channels.attentionSetVisible, (_e, req: { projectId?: unknown; agentId?: unknown } | undefined) => {
    const projectId = optionalId(req?.projectId, 'projectId');
    const agentId = optionalId(req?.agentId, 'agentId');
    ledger.setVisible(projectId && agentId ? { projectId, agentId } : null);
    return { ok: true as const };
  });
}
