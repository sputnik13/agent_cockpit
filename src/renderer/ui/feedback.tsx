import type { HTMLAttributes, ReactNode } from 'react';
import type { LogsFilter } from '@shared/logs';
import { Button } from './Button';
import { cn } from './cn';
import { CheckIcon, ErrorIcon, FilterIcon, OfflineIcon, SpinGlyph } from './icons';

/**
 * The five data states a panel body shows when it has no rows to show
 * (docs/design/ui-ux-revamp.md, "Dialogs, menus and shared states"). `offline`
 * is the host-offline state: the project is not connected, so nothing is shown
 * rather than old data.
 */
export type StateKind = 'loading' | 'empty' | 'no-match' | 'error' | 'offline';

export interface StateAction {
  label: string;
  onAction: () => void;
  /** The one action the state leads with (accent fill). */
  primary?: boolean;
}

export interface StateBlockProps {
  kind: StateKind;
  /** One line that says what happened. */
  title: string;
  /** One line of detail: the reason, or what the panel is for and how to fill it. */
  detail?: ReactNode;
  actions?: StateAction[];
  /**
   * The failure is written to the app log, so the block offers "Show in Logs".
   * Only for `error`, and only when an entry was written for it (by main, or by
   * the renderer through `logDiagnostic`): otherwise the link would show nothing
   * about it.
   */
  logged?: boolean;
  /** What "Show in Logs" shows (the Logs window opens filtered to it); everything when absent. */
  logsFilter?: LogsFilter;
  className?: string;
}

const ICON: Record<StateKind, ReactNode> = {
  loading: <SpinGlyph className="h-[14px] w-[14px]" />,
  empty: <CheckIcon />,
  'no-match': <FilterIcon />,
  error: <ErrorIcon />,
  offline: <OfflineIcon />,
};

/** The label of the action that opens the Logs window on an error. */
export const SHOW_IN_LOGS = 'Show in Logs';

/**
 * Opens the Logs window, which shows the app log (main's entries and every window's). With a filter, it opens
 * showing only what the filter names, with a line that says so and "Show everything".
 */
export function openLogs(filter?: LogsFilter): void {
  void window.api.openDiagnostics(filter);
}

/**
 * The shared state block: an icon in a ring, one strong line, one line of
 * detail, and its actions, centred in the panel body. An error is an `alert`
 * (announced when it appears); every other state is a polite `status`.
 */
export function StateBlock({ kind, title, detail, actions = [], logged = false, logsFilter, className }: StateBlockProps) {
  const all = kind === 'error' && logged ? [...actions, { label: SHOW_IN_LOGS, onAction: () => openLogs(logsFilter) }] : actions;
  return (
    <div
      role={kind === 'error' ? 'alert' : 'status'}
      aria-busy={kind === 'loading' || undefined}
      data-state-block={kind}
      className={cn('flex h-full min-h-0 w-full flex-col overflow-auto p-[16px]', className)}
    >
      <div className="m-auto flex max-w-[420px] flex-col items-center gap-[8px] text-center text-[12px] text-dim">
        <span
          className={cn(
            'flex h-[28px] w-[28px] items-center justify-center rounded-full border border-edge-strong',
            kind === 'error' ? 'text-removed' : 'text-dim',
          )}
        >
          {ICON[kind]}
        </span>
        <p className="text-[13px] font-semibold text-fg-strong">{title}</p>
        {detail != null && <div className="max-w-full break-words">{detail}</div>}
        {all.length > 0 && (
          <div className="mt-[4px] flex flex-wrap justify-center gap-[8px]">
            {all.map((a) => (
              <Button key={a.label} variant={a.primary ? 'primary' : 'default'} onClick={a.onAction}>
                {a.label}
              </Button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function Spinner({ className, ...rest }: HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      role="status"
      aria-label="Loading"
      className={cn(
        'inline-block h-4 w-4 animate-spin rounded-full border-2 border-edge border-t-accent',
        className,
      )}
      {...rest}
    />
  );
}
