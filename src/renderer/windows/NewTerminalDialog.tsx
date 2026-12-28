/**
 * "New terminal in another folder…" (docs/design/unified-tabs.md "Creating a tab"): the shared Host and Folder
 * controls with no agent fields. Defaults are the active tab's host and folder, so ↵ at once equals ⌘T.
 *
 * The dialog only asks: `onCreate` sends the request (`windows:create`; main checks the path, connects the host and
 * creates the terminal) and resolves to a sentence when it was refused, which stays in the dialog. A folder that the
 * check found missing or unreadable keeps Open disabled; a folder on a host that cannot be asked now (not connected,
 * an older helper, no answer in time) is checked by main at the create.
 */
import { useEffect, useRef, useState } from 'react';
import { Button, Dialog } from '../ui';
import { ipcErrorText } from '../providerClient/ipcError';
import {
  HostFolderControl,
  folderUsable,
  useFolderCheck,
  type HostChoice,
  type HostFolder,
} from '../folders/HostFolderControl';
import { trimFolder } from '../folders/folderPath';

export interface NewTerminalDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  /** The active tab's host and folder (the project's own when there is no tab). */
  defaults: HostFolder;
  hosts: readonly HostChoice[];
  tabFolder: HostFolder | null;
  projectFolders: readonly HostFolder[];
  /** Ask main for the terminal. Resolves to why it was refused, or null once its tab is opening. */
  onCreate: (hostId: string, directory: string) => Promise<string | null>;
  /** The dialog closed after a create: the keyboard is the caller's to place (it is not returned to where it was). */
  onOpened?: () => void;
}

export function NewTerminalDialog({
  open,
  onOpenChange,
  projectId,
  defaults,
  hosts,
  tabFolder,
  projectFolders,
  onCreate,
  onOpened,
}: NewTerminalDialogProps): JSX.Element {
  const [value, setValue] = useState<HostFolder>(defaults);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** ↵ pressed while the folder was still being checked: the create runs once the check allows it. */
  const [queued, setQueued] = useState(false);
  const fieldRef = useRef<HTMLInputElement | null>(null);
  const listOpenRef = useRef(false);
  /** This opening ended in a create. */
  const createdRef = useRef(false);
  // Each opening starts from the active tab again.
  useEffect(() => {
    if (!open) return;
    setValue(defaults);
    setError(null);
    setBusy(false);
    setQueued(false);
    createdRef.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on the open edge
  }, [open]);
  const check = useFolderCheck(open, projectId, value);
  const usable = folderUsable(check);
  const hostName = hosts.find((h) => h.hostId === value.hostId)?.name ?? 'the host';

  const create = (): void => {
    if (busy) return;
    if (check?.state === 'checking') {
      setQueued(true);
      return;
    }
    if (!usable) return;
    setQueued(false);
    setBusy(true);
    setError(null);
    void onCreate(value.hostId, trimFolder(value.path))
      .then((refusal) => {
        if (refusal) setError(refusal);
        else {
          createdRef.current = true;
          onOpenChange(false);
        }
      })
      .catch((e: unknown) => setError(ipcErrorText(e)))
      .finally(() => setBusy(false));
  };
  const createRef = useRef(create);
  createRef.current = create;
  useEffect(() => {
    if (!queued || check?.state === 'checking') return;
    setQueued(false);
    if (usable) createRef.current();
  }, [queued, check?.state, usable]);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy || next) onOpenChange(next);
      }}
      title="New terminal"
      description="Open a terminal on a host, in a folder there."
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        fieldRef.current?.focus();
        fieldRef.current?.select();
      }}
      onCloseAutoFocus={(e) => {
        if (!createdRef.current || !onOpened) return;
        // The new terminal takes the keyboard, not the tab the dialog was opened from.
        e.preventDefault();
        onOpened();
      }}
      onEscapeKeyDown={(e) => {
        // The folder field's open list takes Esc first.
        if (listOpenRef.current) e.preventDefault();
      }}
      footer={
        <>
          <Button onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={create}
            disabled={busy || (!usable && check?.state !== 'checking')}
            title={check?.state === 'refused' ? check.message : undefined}
          >
            {busy ? `Opening on ${hostName}…` : 'Open'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-[12px]" data-new-terminal-dialog>
        <HostFolderControl
          value={value}
          onChange={(next) => {
            setValue(next);
            setQueued(false);
            setError(null);
          }}
          hosts={hosts}
          tabFolder={tabFolder}
          projectFolders={projectFolders}
          check={check}
          onSubmit={create}
          listOpenRef={listOpenRef}
          inputRef={fieldRef}
          disabled={busy}
        />
        {error ? (
          <p role="alert" className="text-[12px] text-removed" data-new-terminal-error>
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
