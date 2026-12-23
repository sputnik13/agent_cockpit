import * as RDropdown from '@radix-ui/react-dropdown-menu';
import * as RContext from '@radix-ui/react-context-menu';
import { useId, type ReactNode } from 'react';
import { cn } from './cn';
import { CheckIcon } from './icons';

export interface MenuItemDef {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  danger?: boolean;
  /** Why a disabled item is disabled (per ui-standards, "disabled controls Should indicate why"). Shown as the
   *  item's second line while it is disabled, and as its hover tooltip. */
  title?: string;
  /** Keyboard shortcut hint shown at the end of the item (decorative; `aria-keyshortcuts` carries it). */
  shortcut?: string;
  /** `aria-keyshortcuts` value for the item. */
  ariaShortcut?: string;
  /** A checkable item: a check mark in the leading column when true (`menuitemcheckbox`, `aria-checked`). */
  checked?: boolean;
  /** One line under the label that says what the item does. */
  description?: string;
  /** Selecting the item keeps the menu open (a list of toggles flipped in one pass). */
  keepOpen?: boolean;
}

/** A line between groups of items (a destructive item is set apart by one). */
export interface MenuSeparatorDef {
  type: 'separator';
}

/** A section label over the items that follow it. */
export interface MenuLabelDef {
  type: 'label';
  label: string;
}

/** A line of plain text that is not an action (what the menu's choices apply to, for example). */
export interface MenuNoteDef {
  type: 'note';
  text: string;
}

export type MenuEntry = MenuItemDef | MenuSeparatorDef | MenuLabelDef | MenuNoteDef;

const isItem = (e: MenuEntry): e is MenuItemDef => !('type' in e);

const CONTENT =
  'z-50 min-w-[160px] max-w-[min(92vw,360px)] rounded-lg border border-edge-strong bg-panel p-[4px] text-[12px] text-fg elevation-menu outline-none';

function itemClass(item: MenuItemDef): string {
  return cn(
    'flex min-h-[26px] cursor-pointer select-none items-center gap-[8px] rounded-sm px-[8px] py-[4px] outline-none',
    'data-[highlighted]:bg-elev data-[highlighted]:text-fg-strong',
    'data-[disabled]:pointer-events-none data-[disabled]:text-muted',
    item.danger && 'text-removed data-[highlighted]:text-removed',
  );
}

/** The parts of a Radix menu the entries render with; the dropdown and context menus share them. */
type MenuParts = Pick<typeof RDropdown, 'Item' | 'CheckboxItem' | 'ItemIndicator' | 'Separator' | 'Label'>;

/**
 * Menu anatomy (docs/design/ui-ux-revamp.md, "Menu anatomy"): section labels, separators, a leading check column
 * when the menu has checkable items, a label with an optional second line, and a shortcut column on the right.
 */
function MenuEntries({ parts: P, entries }: { parts: MenuParts; entries: MenuEntry[] }): JSX.Element {
  const checkColumn = entries.some((e) => isItem(e) && e.checked !== undefined);
  const base = useId();
  return (
    <>
      {entries.map((entry, i) => {
        if (!isItem(entry)) {
          if (entry.type === 'note') {
            // Radix's Label is not an item: the arrows and type-ahead pass over it.
            return (
              <P.Label key={i} className="whitespace-normal px-[8px] py-[4px] text-[12px] text-dim" data-menu-note>
                {entry.text}
              </P.Label>
            );
          }
          return entry.type === 'separator' ? (
            <P.Separator key={i} className="mx-[-4px] my-[4px] h-px bg-edge-strong" />
          ) : (
            <P.Label key={i} className="px-[8px] pb-[2px] pt-[4px] text-[11px] font-semibold uppercase tracking-wide text-dim">
              {entry.label}
            </P.Label>
          );
        }
        const item = entry;
        const second = item.disabled && item.title ? item.title : item.description;
        // The item is named by its label alone; the second line (the disabled reason or the description) is its
        // accessible description, so a screen reader hears it without it becoming part of the name.
        const labelId = `${base}-${i}-label`;
        const secondId = `${base}-${i}-second`;
        const body = (
          <>
            {checkColumn ? (
              <span className="flex w-[14px] shrink-0 justify-center">
                {item.checked !== undefined ? (
                  <P.ItemIndicator>
                    <CheckIcon size={12} />
                  </P.ItemIndicator>
                ) : null}
              </span>
            ) : null}
            <span className="min-w-0 flex-1">
              <span id={labelId} className="block truncate">
                {item.label}
              </span>
              {second ? (
                <span id={secondId} className="block whitespace-normal text-dim">
                  {second}
                </span>
              ) : null}
            </span>
            {item.shortcut ? (
              <span aria-hidden="true" className="shrink-0 pl-[16px] text-dim">
                {item.shortcut}
              </span>
            ) : null}
          </>
        );
        const common = {
          disabled: item.disabled,
          className: itemClass(item),
          title: item.title,
          'aria-labelledby': labelId,
          ...(second ? { 'aria-describedby': secondId } : {}),
          onSelect: (e: Event) => {
            if (item.keepOpen) e.preventDefault();
            item.onSelect();
          },
          ...(item.ariaShortcut ? { 'aria-keyshortcuts': item.ariaShortcut } : {}),
        };
        return item.checked !== undefined ? (
          <P.CheckboxItem key={i} {...common} checked={item.checked}>
            {body}
          </P.CheckboxItem>
        ) : (
          <P.Item key={i} {...common}>
            {body}
          </P.Item>
        );
      })}
    </>
  );
}

/** Click-triggered dropdown menu. Radix owns keyboard/typeahead/focus/ARIA. */
export function DropdownMenu({
  trigger,
  items,
  label,
  returnFocus = false,
}: {
  trigger: ReactNode;
  items: MenuEntry[];
  /** The menu's accessible name when its trigger's text does not say what the menu holds. */
  label?: string;
  /** Return focus to the trigger on close: for a menu whose items never move focus (a filter's toggles). */
  returnFocus?: boolean;
}) {
  return (
    <RDropdown.Root>
      <RDropdown.Trigger asChild>{trigger}</RDropdown.Trigger>
      <RDropdown.Portal>
        {/* Don't let Radix restore focus to the trigger on close (unless the menu
            asks for it): a selected item may move keyboard focus into a panel
            (e.g. opening a panel), and the default restore would steal it back
            to the button. */}
        <RDropdown.Content
          className={CONTENT}
          sideOffset={4}
          align="start"
          // Radix names the menu by its trigger; a menu with its own name drops that link (it would win over the label).
          {...(label ? { 'aria-label': label, 'aria-labelledby': undefined } : {})}
          onCloseAutoFocus={(e) => {
            if (!returnFocus) e.preventDefault();
          }}
        >
          <MenuEntries parts={RDropdown} entries={items} />
        </RDropdown.Content>
      </RDropdown.Portal>
    </RDropdown.Root>
  );
}

/** Right-click context menu over arbitrary content. */
export function ContextMenu({ children, items }: { children: ReactNode; items: MenuEntry[] }) {
  return (
    <RContext.Root>
      <RContext.Trigger asChild>{children}</RContext.Trigger>
      <RContext.Portal>
        <RContext.Content className={CONTENT}>
          <MenuEntries parts={RContext} entries={items} />
        </RContext.Content>
      </RContext.Portal>
    </RContext.Root>
  );
}

/**
 * A menu opened at a screen point (a terminal's right-click). Anchored to a zero-size fixed element at
 * `(x, y)`; Radix owns the keyboard (arrows, Escape, type-ahead), the focus move into the menu and the ARIA.
 * Non-modal, so an action that opens a dialog does not fight the menu's own pointer lock. Focus is NOT
 * returned to the anchor on close: `onClosed` says where it goes (the terminal), unless the action moved it.
 */
export function PointMenu({
  open,
  x,
  y,
  items,
  label,
  onOpenChange,
  onClosed,
}: {
  open: boolean;
  x: number;
  y: number;
  items: MenuEntry[];
  label: string;
  onOpenChange: (open: boolean) => void;
  onClosed?: () => void;
}) {
  return (
    <RDropdown.Root open={open} onOpenChange={onOpenChange} modal={false}>
      <RDropdown.Trigger asChild>
        {/* Radix names the menu by its trigger, so the (invisible) anchor carries the name. */}
        <span
          aria-hidden="true"
          aria-label={label}
          style={{ position: 'fixed', left: x, top: y, width: 0, height: 0, pointerEvents: 'none' }}
        />
      </RDropdown.Trigger>
      <RDropdown.Portal>
        <RDropdown.Content
          className={CONTENT}
          sideOffset={0}
          align="start"
          // The menu is a React child of whatever rendered it (a terminal host), so its pointer events bubble
          // through the React tree to that host: a host that takes focus on mousedown would pull focus out of
          // the menu, which closes it before the item's click. Contain them.
          onMouseDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => {
            e.stopPropagation();
            e.preventDefault();
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            onClosed?.();
          }}
        >
          <MenuEntries parts={RDropdown} entries={items} />
        </RDropdown.Content>
      </RDropdown.Portal>
    </RDropdown.Root>
  );
}
