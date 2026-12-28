/**
 * The chooser both hand-offs use (docs/design/unified-tabs.md "Hand-offs"): a modal
 * dialog (Radix: focus trap, Escape, focus return) holding a one-choice list. The list is a
 * listbox of roving-tabindex options: ArrowUp/ArrowDown/Home/End move, Enter or Space (or a click)
 * chooses. A choice is attempted at once; a refusal (a tab closed in the meantime, a backend that
 * cannot type safely) stays in the dialog as an alert so another choice can be made.
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Button, Dialog } from '../ui';
import type { HandoffResult } from './handoff';
import { ipcErrorText } from '../providerClient/ipcError';

export interface ChooserOption {
  id: string;
  label: string;
  /** A short second line (a harness, "current tab"). */
  hint?: string;
}

export function HandoffChooser({
  open,
  onOpenChange,
  title,
  description,
  intro,
  options,
  emptyText,
  listLabel,
  onChoose,
  finishedFocus = false,
  fallbackFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  /** Extra notes above the list. */
  intro?: ReactNode;
  options: ChooserOption[];
  emptyText?: string;
  listLabel: string;
  onChoose: (id: string) => Promise<HandoffResult>;
  /** The hand-off moved keyboard focus itself, so focus is not returned to where it was before. */
  finishedFocus?: boolean;
  /** Where focus goes on close when the element that had it before is gone (a closed menu). */
  fallbackFocus?: () => void;
}): JSX.Element {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const chosenRef = useRef(false);
  // Radix returns focus only to a `Dialog.Trigger`, and this dialog has none (it opens from a card button, a
  // menu item or a chord), so the element that had focus is remembered here, before the dialog takes it.
  const returnTo = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (open) returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }, [open]);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  // The roving stop: the option a Tab lands on; arrows move it.
  const [stop, setStop] = useState(0);

  useEffect(() => {
    if (open) {
      setError(null);
      setBusy(false);
      chosenRef.current = false;
      setStop(0);
    }
  }, [open]);
  // The list can shrink while open (a tab closed): keep the stop on a real option.
  const stopAt = Math.min(stop, Math.max(0, options.length - 1));

  const choose = (id: string): void => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void onChoose(id)
      .then((result) => {
        if (result.ok) {
          chosenRef.current = true;
          onOpenChange(false);
        } else setError(result.message);
      })
      .catch((e: unknown) => setError(ipcErrorText(e)))
      .finally(() => setBusy(false));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const last = options.length - 1;
    const key = e.key;
    if (last < 0 || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return;
    e.preventDefault();
    const next =
      key === 'Home' ? 0 : key === 'End' ? last : key === 'ArrowDown' ? Math.min(last, stopAt + 1) : Math.max(0, stopAt - 1);
    setStop(next);
    itemRefs.current[next]?.focus();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
      title={title}
      description={description}
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        if (finishedFocus && chosenRef.current) return;
        const back = returnTo.current;
        if (back?.isConnected && back !== document.body) back.focus();
        else fallbackFocus?.();
      }}
      footer={
        <Button variant="default" disabled={busy} onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
      }
    >
      {intro ? <div className="mb-2 space-y-1 text-xs text-dim">{intro}</div> : null}
      {options.length === 0 ? (
        <div className="text-xs text-dim" role="status">
          {emptyText ?? 'Nothing to choose.'}
        </div>
      ) : (
        <div
          role="listbox"
          aria-label={listLabel}
          aria-orientation="vertical"
          className="flex max-h-64 flex-col gap-1 overflow-y-auto"
          onKeyDown={onKeyDown}
          data-handoff-list
        >
          {options.map((o, i) => (
            <button
              key={o.id}
              ref={(el) => {
                itemRefs.current[i] = el;
              }}
              type="button"
              role="option"
              aria-selected={i === stopAt}
              tabIndex={i === stopAt ? 0 : -1}
              disabled={busy}
              data-handoff-option={o.id}
              className="flex min-w-0 flex-col rounded border border-edge bg-bg px-2 py-1.5 text-left text-[13px] text-fg outline-none hover:bg-elev focus-ring focus-visible:bg-accent/10 disabled:opacity-50"
              onFocus={() => setStop(i)}
              onClick={() => choose(o.id)}
            >
              <span className="truncate">{o.label}</span>
              {o.hint ? <span className="truncate text-[11px] text-dim">{o.hint}</span> : null}
            </button>
          ))}
        </div>
      )}
      {error ? (
        <div role="alert" className="mt-2 break-words text-xs text-removed">
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}
