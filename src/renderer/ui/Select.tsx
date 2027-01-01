import * as RSelect from '@radix-ui/react-select';
import { cn } from './cn';
import { CheckIcon, ChevronDownIcon } from './icons';

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps {
  value: string;
  onValueChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  'aria-label'?: string;
  /** A word shown inside the control before the value, in the secondary colour ("Worktree main"). */
  label?: string;
}

/** Compact select. Radix owns keyboard/typeahead/focus/ARIA. */
export function Select({ value, onValueChange, options, placeholder, className, label, disabled, ...rest }: SelectProps) {
  // De-dupe by value: callers can pass lists with repeats (e.g. system fonts
  // that report the same family twice), which would collide React keys and let
  // Radix churn the selected item between renders.
  const seen = new Set<string>();
  const uniqueOptions = options.filter((o) => (seen.has(o.value) ? false : (seen.add(o.value), true)));
  return (
    <RSelect.Root value={value} onValueChange={onValueChange} disabled={disabled}>
      <RSelect.Trigger
        aria-label={rest['aria-label']}
        className={cn(
          'inline-flex h-[28px] min-w-0 max-w-full items-center gap-[4px] overflow-hidden rounded border border-control-edge bg-panel px-[8px] text-[12px] text-fg',
          'outline-none hover:border-accent focus-ring disabled:opacity-50',
          className,
        )}
      >
        {label ? <span className="min-w-0 truncate text-dim">{label}</span> : null}
        <span className="min-w-0 flex-1 truncate text-left">
          <RSelect.Value placeholder={placeholder} />
        </span>
        <RSelect.Icon className="shrink-0 text-dim">
          <ChevronDownIcon size={12} />
        </RSelect.Icon>
      </RSelect.Trigger>
      <RSelect.Portal>
        <RSelect.Content
          position="popper"
          sideOffset={4}
          className="z-50 max-h-[min(60vh,320px)] max-w-[min(90vw,420px)] overflow-hidden rounded-lg border border-edge-strong bg-panel text-[12px] text-fg elevation-menu"
        >
          <RSelect.Viewport className="p-[4px]">
            {uniqueOptions.map((o) => (
              <RSelect.Item
                key={o.value}
                value={o.value}
                disabled={o.disabled}
                className={cn(
                  'flex min-h-[26px] max-w-full cursor-pointer select-none items-center gap-[8px] rounded-sm px-[8px] py-[4px] outline-none',
                  'data-[highlighted]:bg-elev data-[highlighted]:text-fg-strong data-[state=checked]:text-fg-strong data-[disabled]:opacity-50',
                )}
              >
                {/* The chosen option is marked by a check, not by colour alone. */}
                <span className="flex w-[14px] shrink-0 justify-center">
                  <RSelect.ItemIndicator>
                    <CheckIcon size={12} />
                  </RSelect.ItemIndicator>
                </span>
                <span className="min-w-0 flex-1 truncate">
                  <RSelect.ItemText>{o.label}</RSelect.ItemText>
                </span>
              </RSelect.Item>
            ))}
          </RSelect.Viewport>
        </RSelect.Content>
      </RSelect.Portal>
    </RSelect.Root>
  );
}
