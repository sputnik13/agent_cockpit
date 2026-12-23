import { useEffect, useRef, useState } from 'react';
import { HOST_ADDRESS_FIELD_MAX, HOST_NAME_MAX, type HostAddress, type HostEditPreview, type HostEditResult, type HostInfo } from '@shared/hosts';
import { useProjectsStore } from '../providerClient';
import { Button, Field } from '../ui';
import { useHostsStore } from './hostsStore';

/**
 * The Hosts dialog's address forms (docs/ARCHITECTURE.md "Hosts (first-class, derived from projects)"; docs/design/ui-host-project-
 * model.md "Hosts dialog"): Add host… (a record only: nothing connects) and Edit address (a preview of every project
 * that changes and what disconnects, then an explicit confirm). Main validates every field and owns the outcome; the
 * form checks only what it can say at once (required fields, the port's range).
 */

const field =
  'h-[28px] w-full rounded border border-control-edge bg-bg px-[8px] text-[13px] text-fg outline-none focus-ring aria-[invalid=true]:border-removed';

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A port as typed: empty means 22; otherwise a whole number from 1 to 65535. */
function portOf(text: string): { port: number; error: string | null } {
  const port = text.trim() === '' ? 22 : Number(text);
  return Number.isInteger(port) && port >= 1 && port <= 65535
    ? { port, error: null }
    : { port, error: 'Use a number, 1 to 65535.' };
}

interface AddressState {
  host: string;
  user: string;
  port: string;
}

/** Host, user and port, labelled, with the port checked as typed. */
function AddressFields({
  value,
  onChange,
  firstRef,
}: {
  value: AddressState;
  onChange: (next: AddressState) => void;
  firstRef?: React.Ref<HTMLInputElement>;
}): JSX.Element {
  const { error: portError } = portOf(value.port);
  return (
    <>
      <Field label="Host" help="A host name, or an alias from your SSH config.">
        {(control) => (
          <input
            {...control}
            ref={firstRef}
            className={field}
            placeholder="build-box.example.com"
            autoComplete="off"
            spellCheck={false}
            maxLength={HOST_ADDRESS_FIELD_MAX.host}
            value={value.host}
            onChange={(e) => onChange({ ...value, host: e.target.value })}
          />
        )}
      </Field>
      <Field label="User" help="The account to sign in as on that host.">
        {(control) => (
          <input
            {...control}
            className={field}
            placeholder="me"
            autoComplete="off"
            spellCheck={false}
            maxLength={HOST_ADDRESS_FIELD_MAX.user}
            value={value.user}
            onChange={(e) => onChange({ ...value, user: e.target.value })}
          />
        )}
      </Field>
      <Field label="Port" hint="optional" help="Leave empty to use 22." error={portError}>
        {(control) => (
          <input
            {...control}
            className={field}
            inputMode="numeric"
            placeholder="22"
            value={value.port}
            onChange={(e) => onChange({ ...value, port: e.target.value })}
          />
        )}
      </Field>
    </>
  );
}

function addressReady(value: AddressState): boolean {
  return value.host.trim() !== '' && value.user.trim() !== '' && portOf(value.port).error === null;
}

function addressFrom(value: AddressState): Pick<HostAddress, 'user' | 'host' | 'port'> {
  return { user: value.user.trim(), host: value.host.trim(), port: portOf(value.port).port };
}

/**
 * How long the confirm of an address edit stays inert after its preview appears. The Enter that asked for the preview
 * (or a second one right after it) must never be the one that applies it.
 */
export const CONFIRM_ARM_MS = 400;

/** Keys of a form: Enter submits (from a field), Escape cancels. A held key's repeats do nothing. */
function formKeys(submit: () => void, cancel: () => void): (e: React.KeyboardEvent) => void {
  return (e) => {
    if (e.repeat) {
      if (e.key === 'Enter') e.preventDefault();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cancel();
    } else if (e.key === 'Enter' && e.target instanceof HTMLInputElement) {
      e.preventDefault();
      submit();
    }
  };
}

/** Add host…: name, address and an optional key file. The host is listed; nothing connects. */
export function AddHostForm({ onDone }: { onDone: (added: HostInfo | null) => void }): JSX.Element {
  const add = useHostsStore((s) => s.add);
  const [name, setName] = useState('');
  const [address, setAddress] = useState<AddressState>({ host: '', user: '', port: '' });
  const [identityPath, setIdentityPath] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);
  const ready = addressReady(address);

  const save = async (): Promise<void> => {
    if (!ready || saving) return;
    setSaving(true);
    setError(null);
    try {
      const host = await add(name.trim() === '' ? null : name, {
        ...addressFrom(address),
        ...(identityPath.trim() !== '' ? { identityPath: identityPath.trim() } : {}),
      });
      onDone(host);
    } catch (err) {
      setError(message(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      aria-label="Add host"
      className="flex flex-col gap-[8px] rounded border border-edge bg-bg px-[8px] py-[8px] text-[12px]"
      onKeyDown={formKeys(() => void save(), () => onDone(null))}
    >
      <h3 className="text-[13px] font-semibold text-fg-strong">Add host</h3>
      <AddressFields value={address} onChange={setAddress} firstRef={first} />
      <Field label="Key file" hint="optional" help="An SSH identity file; otherwise your SSH agent and config decide.">
        {(control) => (
          <input
            {...control}
            className={field}
            placeholder="~/.ssh/id_ed25519"
            autoComplete="off"
            spellCheck={false}
            maxLength={HOST_ADDRESS_FIELD_MAX.identityPath}
            value={identityPath}
            onChange={(e) => setIdentityPath(e.target.value)}
          />
        )}
      </Field>
      <Field label="Name" hint="optional" help="Leave empty to use the host as typed.">
        {(control) => (
          <input
            {...control}
            className={field}
            autoComplete="off"
            maxLength={HOST_NAME_MAX}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>
      <p className="text-dim">Adding a host does not connect it. Add a project on it to connect.</p>
      {error ? (
        <p role="alert" className="text-removed">
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-[8px]">
        <Button size="sm" disabled={saving} onClick={() => onDone(null)}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" disabled={!ready || saving} onClick={() => void save()}>
          {saving ? 'Adding…' : 'Add host'}
        </Button>
      </div>
    </section>
  );
}

function projectLabel(id: string): string {
  return useProjectsStore.getState().projects.find((p) => p.id === id)?.label ?? 'Unknown project';
}

function outcomeText(preview: HostEditPreview, host: HostInfo): string {
  switch (preview.outcome) {
    case 'same-host':
      return 'It resolves to the same account and machine: the host stays as it is.';
    case 'new-identity':
      return `It resolves to another account or machine: ${host.name} keeps its name and colour, and the host key is checked when it next connects.`;
    case 'joins-host':
      return `It is the host ${preview.joins?.name ?? ''}: the projects move to it.`;
  }
}

/**
 * Edit address: the form, then the preview main computed (every project that changes, which ones disconnect first,
 * and the outcome), then an explicit "Change address". Nothing is disconnected or written before that click.
 */
export function EditAddressForm({
  host,
  onDone,
}: {
  host: HostInfo;
  /** The applied edit (null: cancelled). */
  onDone: (result: HostEditResult | null) => void;
}): JSX.Element {
  const previewEdit = useHostsStore((s) => s.previewEdit);
  const edit = useHostsStore((s) => s.edit);
  useProjectsStore((s) => s.projects); // project labels in the preview
  const fields = host.addressFields;
  const [address, setAddress] = useState<AddressState>({
    host: fields?.host ?? '',
    user: fields?.user ?? '',
    port: String(fields?.port ?? 22),
  });
  const [preview, setPreview] = useState<HostEditPreview | null>(null);
  const [busy, setBusy] = useState<'review' | 'apply' | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The confirm is inert until the preview has been on screen for CONFIRM_ARM_MS. */
  const [armed, setArmed] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  // The preview takes focus on its safe control (Back), never on the confirm: the Enter that asked for the
  // preview, a second Enter or a held key must not reach "Disconnect and change".
  useEffect(() => {
    setArmed(false);
    if (!preview) {
      first.current?.focus();
      return;
    }
    backRef.current?.focus();
    const t = setTimeout(() => setArmed(true), CONFIRM_ARM_MS);
    return () => clearTimeout(t);
  }, [preview]);
  const ready = addressReady(address);

  const review = async (): Promise<void> => {
    if (!ready || busy) return;
    setBusy('review');
    setError(null);
    try {
      setPreview(await previewEdit(host.hostId, addressFrom(address)));
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(null);
    }
  };

  const apply = async (): Promise<void> => {
    if (!preview || busy || !armed) return;
    setBusy('apply');
    setError(null);
    try {
      onDone(await edit(host.hostId, addressFrom(address), preview.token));
    } catch (err) {
      // A refused edit (the state moved, a disconnect failed) changed nothing: back to the form to review again.
      setPreview(null);
      setError(message(err));
    } finally {
      setBusy(null);
    }
  };

  const titleId = `host-edit-${host.hostId}`;
  if (preview) {
    const n = preview.disconnects.length;
    return (
      <section
        aria-labelledby={titleId}
        className="flex flex-col gap-[6px]"
        data-host-edit-preview
        onKeyDown={formKeys(() => undefined, () => setPreview(null))}
      >
        <h3 id={titleId} className="text-[13px] font-semibold text-fg-strong">
          Change the address of {host.name} to {preview.to}?
        </h3>
        <p className="text-fg">{outcomeText(preview, host)}</p>
        {preview.projects.length > 0 ? (
          <div>
            <p className="text-dim">
              {preview.projects.length === 1 ? 'This project changes:' : `These ${preview.projects.length} projects change:`}
            </p>
            <ul aria-label="Projects that change" className="ml-[12px] list-disc">
              {preview.projects.map((p) => (
                <li key={p.projectId} className="font-mono text-[11px]">
                  <span className="font-sans text-[12px] text-fg">{projectLabel(p.projectId)}</span>: {p.from} → {p.to}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="text-dim">No project uses this host: only its address changes.</p>
        )}
        {n > 0 ? (
          <p className="text-fg" data-host-edit-disconnects>
            {n === 1 ? '1 connected project disconnects' : `${n} connected projects disconnect`} first. Agent sessions and
            terminals keep running on {preview.from}.
          </p>
        ) : null}
        {preview.projects.length > 0 ? (
          <p className="text-dim">
            Agents in these projects ask for approval again at the new address. Nothing reconnects by itself.
          </p>
        ) : null}
        <div className="flex justify-end gap-[8px]">
          <Button ref={backRef} size="sm" disabled={busy !== null} onClick={() => setPreview(null)}>
            Back
          </Button>
          <Button
            size="sm"
            variant={n > 0 ? 'danger' : 'primary'}
            aria-disabled={busy !== null || !armed ? true : undefined}
            data-armed={armed ? 'true' : 'false'}
            className={armed ? undefined : 'opacity-50'}
            // A held Enter or Space repeats keydown, and each repeat would activate the button again.
            onKeyDown={(e) => {
              if (e.repeat) e.preventDefault();
            }}
            onClick={() => void apply()}
          >
            {busy === 'apply' ? 'Changing…' : n > 0 ? 'Disconnect and change' : 'Change address'}
          </Button>
        </div>
      </section>
    );
  }

  return (
    <section
      aria-label={`Edit the address of ${host.name}`}
      className="flex flex-col gap-[8px]"
      onKeyDown={formKeys(() => void review(), () => onDone(null))}
    >
      <AddressFields value={address} onChange={setAddress} firstRef={first} />
      {host.identityFile ? <p className="text-dim">Each project keeps its own key file.</p> : null}
      {error ? (
        <p role="alert" className="text-removed">
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-[8px]">
        <Button size="sm" disabled={busy !== null} onClick={() => onDone(null)}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" disabled={!ready || busy !== null} onClick={() => void review()}>
          {busy === 'review' ? 'Checking…' : 'Review change'}
        </Button>
      </div>
    </section>
  );
}
