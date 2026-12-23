import { useCallback, useEffect, useRef } from 'react';
import { create } from 'zustand';
import { Button, IconButton } from './Button';
import { cn } from './cn';
import { CheckIcon, CloseIcon, ErrorIcon } from './icons';

/**
 * Toasts (docs/design/ui-ux-revamp.md, "Dialogs, menus and shared states"):
 * a short confirmation that an action finished, with up to two actions (Undo
 * where the action can be undone). A failure toast says what failed and why.
 * Held in memory only: nothing about a toast survives a reload.
 */
export type ToastTone = 'success' | 'error';

export interface ToastAction {
  label: string;
  onAction: () => void;
}

export interface ToastInput {
  tone: ToastTone;
  message: string;
  detail?: string;
  /** At most two; the toast closes when one is pressed. */
  actions?: ToastAction[];
}

export interface ToastItem extends ToastInput {
  id: number;
}

/** A success toast leaves on its own; a failure stays until dismissed, so its reason can be read. */
export const TOAST_SUCCESS_MS = 5000;
/** At most this many at once; the oldest leaves first. */
const MAX_TOASTS = 3;

interface ToastState {
  toasts: ToastItem[];
  show: (toast: ToastInput) => number;
  dismiss: (id: number) => void;
}

let nextId = 1;

export const useToastStore = create<ToastState>((set) => ({
  toasts: [],
  show: (toast) => {
    const id = nextId++;
    set((s) => ({ toasts: [...s.toasts, { ...toast, id }].slice(-MAX_TOASTS) }));
    return id;
  },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

/** Show a toast from anywhere (an action handler, a store). */
export function showToast(toast: ToastInput): number {
  return useToastStore.getState().show(toast);
}

function ToastCard({ toast }: { toast: ToastItem }): JSX.Element {
  const dismiss = useToastStore((s) => s.dismiss);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stop = useCallback((): void => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  // A success toast leaves after a while, but never while the pointer or the keyboard is on it.
  const start = useCallback((): void => {
    stop();
    if (toast.tone === 'success') timer.current = setTimeout(() => dismiss(toast.id), TOAST_SUCCESS_MS);
  }, [dismiss, stop, toast.id, toast.tone]);
  useEffect(() => {
    start();
    return stop;
  }, [start, stop]);
  return (
    <div
      role={toast.tone === 'error' ? 'alert' : 'status'}
      data-toast={toast.tone}
      onMouseEnter={stop}
      onMouseLeave={start}
      onFocus={stop}
      onBlur={start}
      className="pointer-events-auto flex w-[min(92vw,380px)] items-center gap-[8px] rounded border border-edge-strong bg-panel-2 px-[12px] py-[8px] text-[12px] text-fg elevation-menu"
    >
      <span className={cn('shrink-0', toast.tone === 'error' ? 'text-removed' : 'text-added')}>
        {toast.tone === 'error' ? <ErrorIcon /> : <CheckIcon />}
      </span>
      <span className="min-w-0 flex-1 break-words">
        <span className="block text-fg-strong">{toast.message}</span>
        {toast.detail ? <span className="block text-dim">{toast.detail}</span> : null}
      </span>
      {(toast.actions ?? []).slice(0, 2).map((a) => (
        <Button
          key={a.label}
          size="sm"
          onClick={() => {
            dismiss(toast.id);
            a.onAction();
          }}
        >
          {a.label}
        </Button>
      ))}
      <IconButton label="Dismiss" size="sm" onClick={() => dismiss(toast.id)}>
        <CloseIcon />
      </IconButton>
    </div>
  );
}

/** The toast region, bottom right over the status bar. Mounted once by the app shell. */
export function Toaster(): JSX.Element {
  const toasts = useToastStore((s) => s.toasts);
  return (
    <div
      aria-label="Notifications"
      role="region"
      className="pointer-events-none fixed bottom-[36px] right-[16px] z-50 flex flex-col items-end gap-[8px]"
    >
      {toasts.map((t) => (
        <ToastCard key={t.id} toast={t} />
      ))}
    </div>
  );
}
