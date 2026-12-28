import { useEffect, useRef, useState } from 'react';
import { HOST_NAME_MAX, hostRemovable, hostRemoveBlock, type HostInfo } from '@shared/hosts';
import { hostProblemsFilter, useProjectsStore } from '../providerClient';
import { Button, Dialog, openLogs, SHOW_IN_LOGS, StateBlock } from '../ui';
import { AddHostForm, EditAddressForm } from './HostAddressForms';
import { HostChip, hostStateText } from './HostChip';
import { HostDisconnectNote, HostProjectsLine, hostProjectNames, useHostConnectAction } from './HostConnectAction';
import { useHostsStore } from './hostsStore';
import { RemoveHostConfirm } from './RemoveHostConfirm';
import { ipcErrorText } from '../providerClient/ipcError';

/** What a row can open: its rename, its address edit, or the confirm of its removal. */
type RowField = 'rename' | 'address' | 'remove';

/** The one field open in the dialog at a time: a row's field, or Add host. */
type OpenField = { kind: RowField; hostId: string } | { kind: 'add' } | null;

/**
 * The Hosts dialog (docs/design/ui-host-project-model.md "Hosts dialog", as built in step 3c and package H5): every
 * host a project uses or that was added here, with its chip, name, address, state and duration, the projects on it,
 * and the one action its state calls for. Projects stay 1:1 with a host, so a host's Connect connects all of its
 * projects (without switching to one) and Disconnect, after saying what it does, disconnects them; sessions keep
 * running on the host. A remote host can be renamed (Enter saves, Escape cancels; an empty name restores the
 * default) and its address edited (a preview of what changes, then a confirm). "Add host…" lists a host without a
 * project; nothing connects. Remove (only on a host added here) takes a host added by mistake off the list (a
 * deliberate confirm); it is disabled, saying why, while a project, window, pin or note uses the host. This computer has no action.
 */
export function HostsDialog(): JSX.Element {
  const open = useHostsStore((s) => s.dialogOpen);
  const setOpen = useHostsStore((s) => s.setDialogOpen);
  const hosts = useHostsStore((s) => s.hosts);
  const load = useHostsStore((s) => s.load);
  const error = useHostsStore((s) => s.error);
  const refresh = useHostsStore((s) => s.refresh);
  /** An open field takes Escape itself (cancels the field, keeps the dialog). */
  const [field, setField] = useState<OpenField>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const focusAdd = useRef(false);
  useEffect(() => {
    if (focusAdd.current && field === null) {
      focusAdd.current = false;
      addRef.current?.focus();
    }
  });
  /** The outcome of the last action, announced politely. */
  const [announcement, setAnnouncement] = useState('');
  /** Re-render once a minute so durations move. */
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!open) return;
    setField(null);
    setAnnouncement('');
    void refresh();
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, [open, refresh]);

  let body: JSX.Element;
  if (load === 'error' && hosts.length === 0) {
    body = (
      <StateBlock
        kind="error"
        title="Could not read the hosts"
        detail={error ?? undefined}
        actions={[{ label: 'Retry', onAction: () => void refresh(), primary: true }]}
      />
    );
  } else if (load !== 'ready' && hosts.length === 0) {
    body = <StateBlock kind="loading" title="Reading hosts…" />;
  } else if (hosts.length === 0) {
    body =
      field?.kind === 'add' ? (
        <></>
      ) : (
        <StateBlock
          kind="empty"
          title="No hosts yet"
          detail="A host is listed here once a project uses it or you add it."
          actions={[{ label: 'Add host…', onAction: () => setField({ kind: 'add' }), primary: true }]}
        />
      );
  } else {
    body = (
      <ul aria-label="Hosts" className="flex flex-col gap-[8px]">
        {hosts.map((host) => (
          <HostRow
            key={host.hostId}
            host={host}
            now={now}
            field={field && field.kind !== 'add' && field.hostId === host.hostId ? field.kind : null}
            onField={(kind) => setField(kind ? { kind, hostId: host.hostId } : null)}
            announce={setAnnouncement}
            onRemoved={() => {
              focusAdd.current = true;
              setField(null);
            }}
          />
        ))}
      </ul>
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      title="Hosts"
      onEscapeKeyDown={(e) => {
        if (field !== null) e.preventDefault();
      }}
      footer={<Button onClick={() => setOpen(false)}>Done</Button>}
    >
      <div className="flex flex-col gap-[8px]">
        <div className="flex items-start gap-[8px]">
          <p className="min-w-0 flex-1 text-dim">
            Each project runs on one host. Projects on the same host share its connection.
          </p>
          {field?.kind !== 'add' && hosts.length > 0 ? (
            <Button ref={addRef} size="sm" onClick={() => setField({ kind: 'add' })}>
              Add host…
            </Button>
          ) : null}
        </div>
        {field?.kind === 'add' ? (
          <AddHostForm
            onDone={(added) => {
              focusAdd.current = true;
              setField(null);
              if (added) setAnnouncement(`Added ${added.name}. It is not connected.`);
            }}
          />
        ) : null}
        {load === 'error' && hosts.length > 0 ? (
          <p role="alert" className="text-removed">
            Could not refresh the hosts: {error}
          </p>
        ) : null}
        {body}
        <span aria-live="polite" aria-atomic="true" className="sr-only" data-hosts-announcement>
          {announcement}
        </span>
      </div>
    </Dialog>
  );
}

function HostRow({
  host,
  now,
  field,
  onField,
  announce,
  onRemoved,
}: {
  host: HostInfo;
  now: number;
  /** The field open in this row, if any. */
  field: RowField | null;
  onField: (kind: RowField | null) => void;
  announce: (text: string) => void;
  /** The host was removed (its row goes away). */
  onRemoved: () => void;
}): JSX.Element {
  const renaming = field === 'rename';
  const editing = field === 'address';
  const removing = field === 'remove';
  // Re-read names when projects change (the list itself is main's).
  useProjectsStore((s) => s.projects);
  // Focus follows the control that replaced the one that had it (rename done, edit done, remove kept).
  // The action and its confirm move focus themselves (useHostConnectAction).
  const focusNext = useRef<'rename' | 'edit' | 'remove' | null>(null);
  const rowRef = useRef<HTMLLIElement>(null);
  const renameRef = useRef<HTMLButtonElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const removeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const target = focusNext.current;
    if (!target) return;
    const el = { rename: renameRef, edit: editRef, remove: removeRef }[target].current;
    if (el) {
      el.focus();
      focusNext.current = null;
    }
  });
  const names = hostProjectNames(host.projectIds);
  const remote = host.kind === 'remote';
  const { action, confirming, setConfirming, problem, setProblem } = useHostConnectAction(host, {
    announce,
    rowRef,
    offered: field === null,
  });
  /** Remove is offered only for a host added here; one listed through its projects leaves with its last project. */
  const removable = hostRemovable(host);
  /** Why this host cannot be removed (null: it can). */
  const removeBlock = removable ? hostRemoveBlock(host) : null;
  const removeHelpId = `host-remove-help-${host.hostId}`;

  const stateText = remote ? hostStateText(host, now) : 'Always available';
  return (
    <li
      ref={rowRef}
      aria-label={`${host.name}, ${stateText}`}
      data-host-row={host.hostId}
      className="flex flex-col gap-[4px] rounded border border-edge bg-bg px-[8px] py-[8px] text-[12px]"
    >
      <div className="flex min-w-0 items-center gap-[8px]">
        <HostChip host={host} />
        {renaming ? (
          <RenameField
            host={host}
            onDone={(name) => {
              focusNext.current = 'rename';
              onField(null);
              if (name !== null) announce(`Renamed to ${name}`);
            }}
          />
        ) : (
          <>
            <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-fg-strong">{host.name}</span>
            {remote && !editing && !removing ? (
              <>
                <Button
                  ref={renameRef}
                  size="sm"
                  variant="ghost"
                  onClick={() => onField('rename')}
                  aria-label={`Rename ${host.name}`}
                >
                  Rename
                </Button>
                <Button
                  ref={editRef}
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setConfirming(false);
                    onField('address');
                  }}
                  aria-label={`Edit the address of ${host.name}`}
                >
                  Edit address
                </Button>
                {removable ? (
                  <>
                    <Button
                      ref={removeRef}
                      size="sm"
                      variant="ghost"
                      // Disabled while in use, but focusable and explained (a disabled button would hide why).
                      aria-disabled={removeBlock !== null ? true : undefined}
                      className={removeBlock !== null ? 'opacity-50' : undefined}
                      aria-describedby={removeBlock !== null ? removeHelpId : undefined}
                      title={removeBlock !== null ? `Cannot remove: ${removeBlock}` : undefined}
                      onClick={() => {
                        if (removeBlock !== null) return;
                        setConfirming(false);
                        setProblem(null);
                        onField('remove');
                      }}
                      aria-label={`Remove ${host.name}`}
                      data-host-remove
                    >
                      Remove
                    </Button>
                    {removeBlock !== null ? (
                      <span id={removeHelpId} className="sr-only">
                        Cannot remove: {removeBlock}
                      </span>
                    ) : null}
                  </>
                ) : null}
              </>
            ) : null}
          </>
        )}
      </div>
      <div className="flex min-w-0 items-center gap-[8px]">
        <span className="min-w-0 flex-1 truncate text-dim" data-host-state-text>
          {stateText}
        </span>
        {/* The Logs window on this host's errors and warnings (package 15); the dialog stays open. */}
        <Button
          size="sm"
          variant="ghost"
          aria-label={`${SHOW_IN_LOGS}: ${host.name}`}
          onClick={() => openLogs(hostProblemsFilter(host.hostId, host.name))}
        >
          {SHOW_IN_LOGS}
        </Button>
        {action}
      </div>
      {removing && host.address !== null ? (
        <RemoveHostConfirm
          host={{ ...host, address: host.address }}
          onDone={(outcome) => {
            if (outcome.kind === 'removed') {
              announce(`Removed ${host.name}.`);
              onRemoved();
              return;
            }
            focusNext.current = 'remove';
            onField(null);
            if (outcome.kind === 'refused') {
              setProblem(`Could not remove ${host.name}: ${outcome.message}`);
              announce(`${host.name} was not removed`);
            }
          }}
        />
      ) : null}
      {editing ? (
        <EditAddressForm
          host={host}
          onDone={(result) => {
            focusNext.current = 'edit';
            onField(null);
            if (result) {
              const moved = result.host.hostId !== host.hostId ? ` (now on ${result.host.name})` : '';
              announce(`Address changed to ${result.host.address ?? ''}${moved}. Connect when ready.`);
            }
          }}
        />
      ) : host.address ? (
        <div className="min-w-0 truncate font-mono text-[11px] text-dim" title={host.address}>
          {host.address}
          {host.target && host.target !== host.address ? ` → ${host.target}` : ''}
          {host.identityFile ? ` · key ${host.identityFile}` : ''}
        </div>
      ) : null}
      <HostProjectsLine names={names} />
      {confirming ? <HostDisconnectNote count={names.length} /> : null}
      {problem ? (
        <p role="alert" className="text-removed">
          {problem}
        </p>
      ) : null}
    </li>
  );
}

function RenameField({
  host,
  onDone,
}: {
  host: HostInfo;
  /** The saved name (null: cancelled). */
  onDone: (name: string | null) => void;
}): JSX.Element {
  const rename = useHostsStore((s) => s.rename);
  const [value, setValue] = useState(host.named ? host.name : '');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  const id = `host-name-${host.hostId}`;

  const save = async (): Promise<void> => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const renamed = await rename(host.hostId, value);
      onDone(renamed.name);
    } catch (err) {
      setError(ipcErrorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-[4px]">
      <label htmlFor={id} className="sr-only">
        Name for {host.name}
      </label>
      <div className="flex min-w-0 items-center gap-[4px]">
        <input
          ref={input}
          id={id}
          value={value}
          maxLength={HOST_NAME_MAX}
          placeholder={host.address?.split('@')[1]?.replace(/:\d+$/, '') ?? host.name}
          aria-describedby={`${id}-help`}
          {...(error ? { 'aria-invalid': true } : {})}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void save();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              onDone(null);
            }
          }}
          className="h-[24px] min-w-0 flex-1 rounded border border-control-edge bg-bg px-[6px] text-[12px] text-fg outline-none focus-ring aria-[invalid=true]:border-removed"
        />
        <Button size="sm" variant="primary" disabled={saving} onClick={() => void save()}>
          Save
        </Button>
        <Button size="sm" disabled={saving} onClick={() => onDone(null)}>
          Cancel
        </Button>
      </div>
      <span id={`${id}-help`} className={error ? 'text-removed' : 'text-dim'} {...(error ? { role: 'alert' } : {})}>
        {error ?? 'Leave empty to use the address as typed.'}
      </span>
    </div>
  );
}
