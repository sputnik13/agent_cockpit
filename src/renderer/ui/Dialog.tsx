import * as RDialog from '@radix-ui/react-dialog';
import { useId, useRef, type ReactNode } from 'react';
import { Button, IconButton } from './Button';
import { cn } from './cn';
import { AlertIcon, CloseIcon } from './icons';

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  /** The footer's buttons, main action last (it renders on the right). */
  footer?: ReactNode;
  className?: string;
  /** Radix's focus return on close; `preventDefault()` keeps focus where the caller put it. */
  onCloseAutoFocus?: (event: Event) => void;
  /** Radix's focus move on open; `preventDefault()` and focus an element to start somewhere else. */
  onOpenAutoFocus?: (event: Event) => void;
  /** `alertdialog` for a confirm that interrupts (a destructive confirm). */
  role?: 'dialog' | 'alertdialog';
  /** A mark before the title (the destructive confirm's warning). */
  titleIcon?: ReactNode;
  /** Shown in the title row after the title (Preferences' search field). */
  headerExtra?: ReactNode;
  /** `wide`: the two-pane size, `min(92% of width, 940px)` by `min(86% of height, 640px)` (Preferences). */
  size?: 'default' | 'wide';
  /** Replaces the body's own padding and scrolling, for a body that lays out its own panes. */
  bodyClassName?: string;
  /** Radix's Escape handling; `preventDefault()` keeps the dialog open (a field that takes Escape itself). */
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
}

/**
 * Modal dialog (docs/design/ui-ux-revamp.md, "Dialog anatomy"): a fixed title
 * row with a close button, a body that scrolls when the dialog is taller than
 * the window, and a fixed footer with the main action on the right. Radix owns
 * the focus trap, Escape, scroll lock, ARIA and the focus return on close.
 */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  className,
  onCloseAutoFocus,
  onOpenAutoFocus,
  role,
  titleIcon,
  headerExtra,
  size = 'default',
  bodyClassName,
  onEscapeKeyDown,
}: DialogProps) {
  // Radix returns focus only to a `Dialog.Trigger`; the app opens dialogs from its own buttons, menus and keys,
  // so the dialog remembers what had focus when it opened and returns there on close, unless the caller handles
  // it or an action already moved focus somewhere (focus is not on the page body).
  const returnTo = useRef<HTMLElement | null>(null);
  return (
    <RDialog.Root open={open} onOpenChange={onOpenChange}>
      <RDialog.Portal>
        <RDialog.Overlay className="fixed inset-0 z-40 bg-scrim" />
        <RDialog.Content
          onOpenAutoFocus={(e) => {
            returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            onOpenAutoFocus?.(e);
          }}
          onCloseAutoFocus={(e) => {
            onCloseAutoFocus?.(e);
            if (e.defaultPrevented) return;
            const target = returnTo.current;
            returnTo.current = null;
            const active = document.activeElement;
            if (target?.isConnected && (active === null || active === document.body)) {
              e.preventDefault();
              target.focus();
            }
          }}
          {...(onEscapeKeyDown ? { onEscapeKeyDown } : {})}
          {...(role ? { role } : {})}
          {...(description == null ? { 'aria-describedby': undefined } : {})}
          className={cn(
            'fixed left-1/2 top-1/2 z-50 flex max-h-[calc(100vh-32px)] -translate-x-1/2 -translate-y-1/2 flex-col',
            size === 'wide' ? 'h-[min(86vh,640px)] w-[min(92vw,940px)]' : 'w-[min(92vw,460px)]',
            'overflow-hidden rounded-lg border border-edge-strong bg-panel text-fg elevation-dialog outline-none',
            className,
          )}
        >
          <div className="flex min-h-[45px] shrink-0 items-center gap-[8px] border-b border-edge py-[8px] pl-[16px] pr-[44px]">
            {titleIcon}
            <RDialog.Title
              className={cn('min-w-0 text-[15px] font-semibold text-fg-strong', headerExtra == null ? 'flex-1' : 'shrink-0')}
            >
              {title}
            </RDialog.Title>
            {headerExtra}
          </div>
          {(description != null || children != null) && (
            <div
              data-dialog-body
              className={cn('min-h-0 flex-1 text-[12px]', bodyClassName ?? 'overflow-y-auto px-[16px] py-[12px]')}
            >
              {/* A div, not Radix's default <p>, so a description may hold lists (the destructive confirm's body). */}
              {description != null && (
                <RDialog.Description asChild>
                  <div className="text-dim">{description}</div>
                </RDialog.Description>
              )}
              {/* Children sit directly in the body when there is no description, so a body that lays out its own
                  panes (`bodyClassName`) gets them as its flex items. */}
              {children != null && (description != null ? <div className="mt-[12px]">{children}</div> : children)}
            </div>
          )}
          {footer != null && (
            <div className="flex shrink-0 items-center justify-end gap-[8px] border-t border-edge px-[16px] py-[12px]">
              {footer}
            </div>
          )}
          {/* Drawn in the title row but last in the DOM, so opening the dialog focuses its first field or button
              (Radix focuses the first tabbable element) rather than Close. */}
          <RDialog.Close asChild>
            <IconButton label="Close" size="md" className="absolute right-[8px] top-[8px]">
              <CloseIcon />
            </IconButton>
          </RDialog.Close>
        </RDialog.Content>
      </RDialog.Portal>
    </RDialog.Root>
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A question: "Close the tab “build”?" */
  title: ReactNode;
  /** What will end or be lost, and what is not affected. */
  children: ReactNode;
  /** The safe choice; it has focus when the dialog opens. */
  keepLabel: string;
  /** Says what the action does: "End 5 windows and switch". */
  confirmLabel: string;
  onConfirm: () => void;
  /** The action is running: both buttons are off and the dialog cannot be dismissed by its buttons. */
  busy?: boolean;
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * The destructive confirm (docs/design/ui-ux-revamp.md, "Destructive confirm"):
 * a title that asks the question, a body that lists what will end or be lost,
 * the safe choice first with focus on it, and a button that says what it does.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  children,
  keepLabel,
  confirmLabel,
  onConfirm,
  busy = false,
  onCloseAutoFocus,
}: ConfirmDialogProps) {
  const keepRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      role="alertdialog"
      title={title}
      titleIcon={
        <span className="text-removed">
          <AlertIcon size={16} />
        </span>
      }
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        keepRef.current?.focus();
      }}
      {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}
      footer={
        <>
          <Button ref={keepRef} disabled={busy} onClick={() => onOpenChange(false)}>
            {keepLabel}
          </Button>
          <Button variant="danger" disabled={busy} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </>
      }
      // The body is the dialog's description, so a screen reader reads what will end with the question.
      description={<div className="text-fg">{children}</div>}
    />
  );
}

/** What a field's control needs to be tied to its label, help and error. */
export interface FieldControlProps {
  id: string;
  /** Set when the field has help or an error to describe the control. */
  'aria-describedby'?: string;
  'aria-invalid'?: true;
}

export interface FieldProps {
  label: string;
  /** Shown under the control; an error replaces it. */
  help?: ReactNode;
  error?: string | null;
  /** Shown after the label: "optional". */
  hint?: string;
  children: (control: FieldControlProps) => ReactNode;
}

/**
 * A labelled form field: a visible label above, help below, an error in place
 * of the help. Placeholder text is an example, never the label.
 */
export function Field({ label, help, error, hint, children }: FieldProps) {
  const id = useId();
  const noteId = `${id}-note`;
  const note = error ? error : help;
  return (
    <div className="flex flex-col gap-[4px]">
      <label htmlFor={id} className="text-[12px] font-medium text-fg">
        {label}
        {hint ? <span className="ml-[8px] font-normal text-dim">{hint}</span> : null}
      </label>
      {children({
        id,
        ...(note != null ? { 'aria-describedby': noteId } : {}),
        ...(error ? { 'aria-invalid': true as const } : {}),
      })}
      <div
        id={noteId}
        className={cn('text-[12px]', error ? 'text-removed' : 'text-dim', note == null && 'sr-only')}
        {...(error ? { role: 'alert' } : {})}
      >
        {note}
      </div>
    </div>
  );
}
