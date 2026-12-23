/**
 * The New window dialog (⇧⌘O, "New window…"; step 4 P4.5, docs/design/ui-host-project-model.md "New window
 * dialog"): Kind (Terminal or a harness), Host (the listed hosts with their state, and this computer), Directory (an
 * absolute path on that host). Defaults come from the active window, so ⇧⌘O then ↵ equals ⌘T.
 *
 * Main decides (`windows:create`): it checks the request, attaches the host (connecting it when it is not) and checks
 * the directory and, for an agent, its approval on that host. The dialog only asks and then hands the accepted
 * window to the workspace (`onAccepted`), which opens it; a refusal is shown in the dialog, which stays open.
 *
 * Not in this build: the directory tree and recent directories under the field.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { HARNESS_IDS, HARNESS_LABELS, type HarnessId } from '@shared/agent/types';
import { LOCAL_HOST_ID, LOCAL_HOST_NAME } from '@shared/hosts';
import type { WindowCreateRequest, WindowCreateResult } from '@shared/windows';
import { agentCockpit } from '../providerClient';
import { Button, Dialog, Field, Select, cn } from '../ui';
import { hostStateWord } from '../hosts/HostChip';
import { useHostsStore } from '../hosts/hostsStore';

export type NewWindowKind = 'terminal' | HarnessId;

export interface NewWindowDefaults {
  hostId: string;
  directory: string;
}

export interface NewWindowDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  /** The active window's host and directory (null fields: the project's home and directory). */
  defaults: NewWindowDefaults;
  /**
   * Main accepted the window (or asks for an agent's approval in its tab): open it. Resolves to a sentence when the
   * workspace could not, which the dialog shows; null closes the dialog.
   */
  onAccepted: (request: WindowCreateRequest, result: WindowCreateResult) => Promise<string | null>;
}

const field =
  'h-[28px] w-full rounded border border-control-edge bg-bg px-[8px] text-[13px] text-fg outline-none focus-ring aria-[invalid=true]:border-removed';

const KINDS: readonly NewWindowKind[] = ['terminal', ...HARNESS_IDS];
const kindLabel = (k: NewWindowKind): string => (k === 'terminal' ? 'Terminal' : HARNESS_LABELS[k]);

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The request the dialog's fields describe; a sentence when they do not describe one. */
export function newWindowRequest(
  projectId: string,
  kind: NewWindowKind,
  hostId: string,
  directory: string,
): WindowCreateRequest | string {
  const dir = directory.trim();
  if (!dir) return 'Enter a directory on that host.';
  if (!(dir.startsWith('/') || /^[A-Za-z]:[\\/]/.test(dir))) return 'Enter an absolute path (starting with /).';
  return kind === 'terminal'
    ? { projectId, hostId, kind: 'terminal', directory: dir }
    : { projectId, hostId, kind: 'agent', harness: kind, directory: dir };
}

export function NewWindowDialog({ open, onOpenChange, projectId, defaults, onAccepted }: NewWindowDialogProps): JSX.Element {
  const hosts = useHostsStore((s) => s.hosts);
  const [kind, setKind] = useState<NewWindowKind>('terminal');
  const [hostId, setHostId] = useState(defaults.hostId);
  const [directory, setDirectory] = useState(defaults.directory);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const dirRef = useRef<HTMLInputElement | null>(null);
  const kindGroup = useId();
  // Each opening starts from the active window again.
  useEffect(() => {
    if (!open) return;
    setKind('terminal');
    setHostId(defaults.hostId);
    setDirectory(defaults.directory);
    setError(null);
    setBusy(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on the open edge
  }, [open]);

  const options = hosts.map((h) => ({ value: h.hostId, label: `${h.name} · ${hostStateWord(h.state)}` }));
  if (!options.some((o) => o.value === LOCAL_HOST_ID)) options.unshift({ value: LOCAL_HOST_ID, label: LOCAL_HOST_NAME });
  if (!options.some((o) => o.value === hostId)) options.push({ value: hostId, label: hostId === LOCAL_HOST_ID ? LOCAL_HOST_NAME : 'This window’s host' });
  const hostName = hosts.find((h) => h.hostId === hostId)?.name ?? (hostId === LOCAL_HOST_ID ? LOCAL_HOST_NAME : 'the host');

  const submit = (): void => {
    if (busy) return;
    const request = newWindowRequest(projectId, kind, hostId, directory);
    if (typeof request === 'string') {
      setError(request);
      dirRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    void agentCockpit.windows
      .create(request)
      .then(async (result) => {
        // An agent the directory has no approval for opens its tab, which asks (the existing consent text).
        if (!result.ok && result.reason !== 'agent-consent-required') return result.message;
        return onAccepted(request, result);
      })
      .then((refusal) => {
        if (refusal) setError(refusal);
        else onOpenChange(false);
      })
      .catch((e: unknown) => setError(msg(e)))
      .finally(() => setBusy(false));
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy || next) onOpenChange(next);
      }}
      title="New window"
      description="Open a terminal or an agent session on a host, in a directory there."
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        dirRef.current?.focus();
        dirRef.current?.select();
      }}
      footer={
        <>
          <Button onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={submit} disabled={busy}>
            {busy ? `Connecting to ${hostName}…` : 'Open'}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-[12px]"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="flex flex-col gap-[4px]">
          <span id={kindGroup} className="text-[12px] font-medium text-fg">
            Kind
          </span>
          <div role="radiogroup" aria-labelledby={kindGroup} className="flex gap-[4px]">
            {KINDS.map((k) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={kind === k}
                onClick={() => setKind(k)}
                className={cn(
                  'h-[26px] rounded border px-[10px] text-[12px] focus-ring',
                  kind === k ? 'border-accent bg-accent/15 text-fg-strong' : 'border-control-edge text-dim hover:text-fg',
                )}
              >
                {kindLabel(k)}
              </button>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-[4px]">
          <span className="text-[12px] font-medium text-fg">Host</span>
          <Select value={hostId} onValueChange={setHostId} options={options} aria-label="Host" />
        </div>
        <Field label="Directory" help={`An absolute path on ${hostName}.`}>
          {(control) => (
            <input
              {...control}
              ref={dirRef}
              className={field}
              autoComplete="off"
              spellCheck={false}
              value={directory}
              onChange={(e) => setDirectory(e.target.value)}
            />
          )}
        </Field>
        {error ? (
          <p role="alert" className="text-[12px] text-removed" data-new-window-error>
            {error}
          </p>
        ) : null}
        {/* Enter in the directory field submits. */}
        <button type="submit" className="sr-only" tabIndex={-1} aria-hidden>
          Open
        </button>
      </form>
    </Dialog>
  );
}
