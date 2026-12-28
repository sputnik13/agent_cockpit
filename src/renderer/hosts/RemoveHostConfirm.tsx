import { useEffect, useRef, useState } from 'react';
import type { HostInfo } from '@shared/hosts';
import { Button } from '../ui';
import { CONFIRM_ARM_MS } from './HostAddressForms';
import { useHostsStore } from './hostsStore';
import { ipcErrorText } from '../providerClient/ipcError';

/**
 * Remove host (docs/design/ui-host-project-model.md "Hosts dialog"): the confirm of removing a host added by mistake,
 * shown in its row. It is the same deliberate confirm as an address edit: focus starts on the safe control (Keep
 * host), the danger control is inert for CONFIRM_ARM_MS after it appears, and a held key's repeats do nothing, so the
 * Enter or Space that opened it can never be the one that removes. Escape keeps the host. Main checks again that
 * nothing uses the host and refuses otherwise; a refusal changes nothing and is reported in the row.
 */
export function RemoveHostConfirm({
  host,
  onDone,
}: {
  /** A remote host with an address (only those can be removed). */
  host: HostInfo & { address: string };
  /** `removed`: the host is gone; `kept`: the user kept it; otherwise the refusal's message. */
  onDone: (outcome: { kind: 'removed' } | { kind: 'kept' } | { kind: 'refused'; message: string }) => void;
}): JSX.Element {
  const remove = useHostsStore((s) => s.remove);
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const keepRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    keepRef.current?.focus();
    const t = setTimeout(() => setArmed(true), CONFIRM_ARM_MS);
    return () => clearTimeout(t);
  }, []);

  const confirm = async (): Promise<void> => {
    if (!armed || busy) return;
    setBusy(true);
    try {
      await remove(host.hostId, host.address);
      onDone({ kind: 'removed' });
    } catch (err) {
      onDone({ kind: 'refused', message: ipcErrorText(err) });
    } finally {
      setBusy(false);
    }
  };

  const titleId = `host-remove-${host.hostId}`;
  return (
    <section
      aria-labelledby={titleId}
      className="flex flex-col gap-[6px]"
      data-host-remove-confirm
      onKeyDown={(e) => {
        // A held key's repeats do nothing here (neither control is activated by them).
        if (e.repeat) {
          if (e.key === 'Enter' || e.key === ' ') e.preventDefault();
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          if (!busy) onDone({ kind: 'kept' });
        }
      }}
    >
      <h3 id={titleId} className="text-[13px] font-semibold text-fg-strong">
        Remove {host.name} ({host.address})?
      </h3>
      <p className="text-fg">
        It is no longer listed. Nothing on the host changes and nothing connects. Add it again with Add host… if you need
        it.
      </p>
      <div className="flex justify-end gap-[8px]">
        <Button
          ref={keepRef}
          size="sm"
          aria-disabled={busy ? true : undefined}
          onClick={() => {
            if (!busy) onDone({ kind: 'kept' });
          }}
        >
          Keep host
        </Button>
        <Button
          size="sm"
          variant="danger"
          aria-disabled={busy || !armed ? true : undefined}
          data-armed={armed ? 'true' : 'false'}
          className={armed ? undefined : 'opacity-50'}
          // A held Enter or Space repeats keydown, and each repeat would activate the button again.
          onKeyDown={(e) => {
            if (e.repeat) e.preventDefault();
          }}
          onClick={() => void confirm()}
        >
          {busy ? 'Removing…' : 'Remove host'}
        </Button>
      </div>
    </section>
  );
}
