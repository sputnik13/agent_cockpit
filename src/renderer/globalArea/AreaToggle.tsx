/**
 * The top bar's last control (docs/design/ui-global-area.md, "Top bar, toggle and Layout menu"): a pressed-state icon
 * button that shows or hides the All projects area. Its glyph shows the dock side; it carries no count (the Attention
 * button keeps that). A click leaves the keyboard where it is (the press does not focus the button): showing keeps it
 * outside the area, and hiding while the area holds it gives it back, as the chord does.
 */
import { IconButton, Tooltip, cn } from '../ui';
import { AreaBottomIcon, AreaLeftIcon, AreaRightIcon } from '../ui/icons';
import { globalAreaAriaShortcut, globalAreaShortcutLabel, isMacPlatform } from '../workspace/tabShortcuts';
import { toggleGlobalArea, useGlobalAreaStore } from './globalAreaStore';
import { GLOBAL_AREA_ID } from './areaFocus';

const ICON = { right: AreaRightIcon, left: AreaLeftIcon, bottom: AreaBottomIcon } as const;

export function AreaToggle(): JSX.Element {
  const shown = useGlobalAreaStore((s) => s.shown);
  const side = useGlobalAreaStore((s) => s.side);
  const mac = isMacPlatform();
  const Icon = ICON[side];
  return (
    <Tooltip content={`All projects area (${globalAreaShortcutLabel(mac)})`}>
      <IconButton
        label="All projects area"
        size="sm"
        aria-pressed={shown}
        aria-controls={GLOBAL_AREA_ID}
        aria-keyshortcuts={globalAreaAriaShortcut(mac)}
        data-area-toggle
        className={cn(shown && 'border border-edge-strong bg-elev text-fg-strong')}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => toggleGlobalArea()}
      >
        <Icon />
      </IconButton>
    </Tooltip>
  );
}
