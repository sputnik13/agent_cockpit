import type { KeyboardEvent } from 'react';
import { DropdownMenu, cn } from '../ui';
import {
  CheckIcon,
  ChevronDownIcon,
  ColumnsIcon,
  GraphIcon,
  ListIcon,
  TreeIcon,
  type IconProps,
} from '../ui/icons';
import type { WorkgraphView } from './beadsStore';
import {
  WG_MORE_STATES,
  WG_PRIMARY_STATES,
  WG_STATE_LABEL,
  type WorkgraphState,
} from './graphSelectors';

/** The views in the order the switch shows them (docs/design/ui-ux-revamp.md, "Workgraph and task detail"). */
export const VIEW_OPTIONS: {
  value: WorkgraphView;
  name: string;
  Icon: (p: IconProps) => JSX.Element;
}[] = [
  { value: 'tree', name: 'Tree', Icon: TreeIcon },
  { value: 'graph', name: 'Graph', Icon: GraphIcon },
  { value: 'flat', name: 'List', Icon: ListIcon },
  { value: 'columns', name: 'Columns', Icon: ColumnsIcon },
];

/** The view an arrow, Home or End moves to from `active`; null for any other key. */
export function viewForKey(active: WorkgraphView, key: string): WorkgraphView | null {
  const n = VIEW_OPTIONS.length;
  const at = Math.max(
    0,
    VIEW_OPTIONS.findIndex((o) => o.value === active),
  );
  const to =
    key === 'ArrowRight' || key === 'ArrowDown'
      ? (at + 1) % n
      : key === 'ArrowLeft' || key === 'ArrowUp'
        ? (at - 1 + n) % n
        : key === 'Home'
          ? 0
          : key === 'End'
            ? n - 1
            : null;
  return to === null ? null : VIEW_OPTIONS[to]!.value;
}

/**
 * The view switch: a segmented control of icons (the segmented control in ui-design-language.md), each named in
 * its tooltip and accessible name; the chosen view also shows its name. One Tab stop: arrows, Home and End move
 * the choice and the focus.
 */
export function ViewSwitch({
  view,
  onChange,
}: {
  view: WorkgraphView;
  onChange: (view: WorkgraphView) => void;
}): JSX.Element {
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>): void => {
    const to = viewForKey(view, e.key);
    if (to === null) return;
    e.preventDefault();
    if (to !== view) onChange(to);
    const tabs = e.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="tab"]');
    tabs?.[VIEW_OPTIONS.findIndex((o) => o.value === to)]?.focus();
  };
  return (
    <div
      role="tablist"
      aria-label="Workgraph view"
      className="inline-flex shrink-0 overflow-hidden rounded border border-control-edge"
    >
      {VIEW_OPTIONS.map(({ value, name, Icon }, i) => {
        const on = value === view;
        return (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={on}
            aria-label={`${name} view`}
            title={name}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(value)}
            onKeyDown={onKeyDown}
            className={cn(
              'inline-flex h-[22px] items-center gap-[4px] whitespace-nowrap px-[6px] text-[12px] outline-none focus-ring-inset select-none',
              i > 0 && 'border-l border-control-edge',
              on
                ? 'bg-accent font-semibold text-on-accent'
                : 'bg-transparent text-dim hover:bg-elev hover:text-fg',
            )}
          >
            <Icon size={14} />
            {on && <span aria-hidden>{name}</span>}
          </button>
        );
      })}
    </div>
  );
}

const CHIP =
  'inline-flex h-[22px] shrink-0 items-center gap-[4px] rounded-full border px-[8px] text-[12px] outline-none focus-ring transition-colors';
const CHIP_ON = 'border-accent bg-accent/15 text-fg-strong';
const CHIP_OFF = 'border-control-edge text-dim hover:text-fg';

/** A state filter chip: a rounded toggle with its word and count; on carries a check and strong text. */
function StateChip({
  state,
  count,
  on,
  onToggle,
}: {
  state: WorkgraphState;
  count: number;
  on: boolean;
  onToggle: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onToggle}
      className={cn(CHIP, on ? CHIP_ON : CHIP_OFF)}
    >
      {on ? <CheckIcon size={12} /> : null}
      {WG_STATE_LABEL[state]}
      <span className="font-semibold tabular-nums">{count}</span>
    </button>
  );
}

/**
 * The state filter: one row of chips with counts for the common states, the rest in a "More" menu of checked
 * items. The row never wraps; when the panel is narrower than the chips it scrolls sideways.
 */
export function StateChips({
  visibleStates,
  counts,
  onToggle,
}: {
  visibleStates: Set<WorkgraphState>;
  counts: Record<WorkgraphState, number>;
  onToggle: (state: WorkgraphState) => void;
}): JSX.Element {
  const moreOn = WG_MORE_STATES.filter((s) => visibleStates.has(s));
  return (
    <div
      role="group"
      aria-label="States shown"
      className="flex min-h-[32px] shrink-0 flex-nowrap items-center gap-[6px] overflow-x-auto border-b border-edge bg-panel px-[8px] py-[4px] [scrollbar-width:none]"
    >
      {WG_PRIMARY_STATES.map((s) => (
        <StateChip
          key={s}
          state={s}
          count={counts[s]}
          on={visibleStates.has(s)}
          onToggle={() => onToggle(s)}
        />
      ))}
      <DropdownMenu
        label="More states"
        returnFocus
        trigger={
          <button
            type="button"
            aria-label="More states"
            title={
              moreOn.length > 0
                ? `Shown: ${moreOn.map((s) => WG_STATE_LABEL[s]).join(', ')}`
                : 'None shown'
            }
            className={cn(CHIP, moreOn.length > 0 ? CHIP_ON : CHIP_OFF)}
          >
            More
            <ChevronDownIcon size={12} />
          </button>
        }
        // Each state keeps the menu open, so several can be flipped in one pass.
        items={WG_MORE_STATES.map((s) => ({
          label: `${WG_STATE_LABEL[s]} (${counts[s]})`,
          checked: visibleStates.has(s),
          keepOpen: true,
          onSelect: () => onToggle(s),
        }))}
      />
    </div>
  );
}
