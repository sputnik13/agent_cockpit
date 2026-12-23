/**
 * The app's one stroke icon set (inline SVG on a 16px grid, no icon dependency;
 * docs/design/ui-ux-revamp.md, Foundations). Every icon is decorative
 * (`aria-hidden`): the control or row it sits in carries the accessible name
 * (an icon-only button also has a tooltip), and no state is told by an icon's
 * colour alone.
 */
import type { ReactNode, SVGProps } from 'react';
import { cn } from './cn';

export type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 14, className, children, ...rest }: IconProps & { children: ReactNode }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      focusable={false}
      className={cn('shrink-0', className)}
      {...rest}
    >
      {children}
    </svg>
  );
}

export const ChevronIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6 4l4 4-4 4" />
  </Svg>
);
export const CheckIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3.5 8.5l3 3 6-7" />
  </Svg>
);
export const CrossIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 4l8 8M12 4l-8 8" />
  </Svg>
);
export const BanIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="5.5" />
    <path d="M4.2 11.8l7.6-7.6" />
  </Svg>
);
export const PauseIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6 4.5v7M10 4.5v7" />
  </Svg>
);
export const StopIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" stroke="none" />
  </Svg>
);
export const ArrowUpIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 13V3.5M3.5 8L8 3.5 12.5 8" />
  </Svg>
);
export const ArrowDownIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 3v9.5M3.5 8L8 12.5 12.5 8" />
  </Svg>
);
export const TerminalIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3 4.5l3.5 3.5L3 11.5M8 12h5" />
  </Svg>
);
export const FileIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M9 2H4.5a1 1 0 00-1 1v10a1 1 0 001 1h7a1 1 0 001-1V5.5L9 2z" />
    <path d="M9 2v3.5h3.5" />
  </Svg>
);
export const ToolIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M10.2 2.6a3.2 3.2 0 00-3.9 4.2L2.6 10.5a1.3 1.3 0 001.9 1.9l3.7-3.7a3.2 3.2 0 004.2-3.9l-2 2-1.7-.4-.4-1.7 1.9-2.1z" />
  </Svg>
);
export const GlobeIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="5.5" />
    <path d="M2.5 8h11M8 2.5c1.6 1.6 2.2 3.5 2.2 5.5S9.6 11.9 8 13.5C6.4 11.9 5.8 10 5.8 8S6.4 4.1 8 2.5z" />
  </Svg>
);
export const AgentsIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="5" width="10" height="7.5" rx="2" />
    <path d="M8 2.5V5M6 8.5h.01M10 8.5h.01" />
  </Svg>
);
export const ThinkIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 2.5l1.3 3.2 3.2 1.3-3.2 1.3L8 11.5 6.7 8.3 3.5 7l3.2-1.3L8 2.5z" />
    <path d="M12.5 11.5v2M11.5 12.5h2" />
  </Svg>
);
export const SlidersIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3 4.5h6M12 4.5h1M3 11.5h1M7 11.5h6" />
    <circle cx="10.5" cy="4.5" r="1.5" />
    <circle cx="5.5" cy="11.5" r="1.5" />
  </Svg>
);
export const MoreIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3.5 8h.01M8 8h.01M12.5 8h.01" strokeWidth={2.4} />
  </Svg>
);
export const AlertIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 2.5l6 10.5H2L8 2.5z" />
    <path d="M8 6.5v3M8 11.3h.01" />
  </Svg>
);
export const GaugeIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M2.5 11.5a5.5 5.5 0 1111 0" />
    <path d="M8 11.5l2.5-3.5" />
  </Svg>
);
export const ShieldIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 2l5 2v4c0 3-2.2 5.2-5 6-2.8-.8-5-3-5-6V4l5-2z" />
  </Svg>
);
export const QuestionIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="5.5" />
    <path d="M6.3 6.3a1.8 1.8 0 113 1.4c-.7.5-1.3.9-1.3 1.8M8 11.2h.01" />
  </Svg>
);
export const PlanIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6.5 4.5h6.5M6.5 8h6.5M6.5 11.5h6.5M3 4.5h.01M3 8h.01M3 11.5h.01" />
  </Svg>
);
export const CircleIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="4.5" />
  </Svg>
);
export const DotIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="3.5" fill="currentColor" stroke="none" />
  </Svg>
);
/** A root with two indented children: the Workgraph tree view, and a bead held by its open children. */
export const TreeIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2.5" y="2.5" width="4" height="3" rx="0.8" />
    <rect x="9.5" y="7" width="4" height="3" rx="0.8" />
    <rect x="9.5" y="11.5" width="4" height="3" rx="0.8" />
    <path d="M4.5 5.5v7.5h5M4.5 8.5h5" />
  </Svg>
);
/** Three linked nodes: the Workgraph dependency graph view. */
export const GraphIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="3.8" cy="8" r="1.8" />
    <circle cx="12.2" cy="4" r="1.8" />
    <circle cx="12.2" cy="12" r="1.8" />
    <path d="M5.4 7.2l5.2-2.4M5.4 8.8l5.2 2.4" />
  </Svg>
);
/** Plain lines: the Workgraph list view. */
export const ListIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3 4.5h10M3 8h10M3 11.5h10" />
  </Svg>
);
/** Side-by-side columns: the Workgraph columns view. */
export const ColumnsIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2.5" y="3" width="11" height="10" rx="1.5" />
    <path d="M6.2 3v10M9.8 3v10" />
  </Svg>
);
/** A clock: a bead waiting on open dependencies. */
export const ClockIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="5.5" />
    <path d="M8 5v3.2l2 1.3" />
  </Svg>
);
/** A dashed circle: a draft bead, not ready to start. */
export const DraftIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="4.5" strokeDasharray="2 2" />
  </Svg>
);
export const LockIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
    <path d="M5.5 7V5.5a2.5 2.5 0 015 0V7" />
  </Svg>
);
export const CloseIcon = CrossIcon;
/** A filter funnel: a list narrowed by a filter. */
export const FilterIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M2.5 3.5h11L9 8.5V13l-2-1V8.5z" />
  </Svg>
);
/** Something failed (a cross in a circle). */
export const ErrorIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="5.5" />
    <path d="M6 6l4 4M10 6l-4 4" />
  </Svg>
);
/** A host that is not connected (two stacked servers). */
export const OfflineIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2.5" y="3" width="11" height="4" rx="1" />
    <rect x="2.5" y="9" width="11" height="4" rx="1" />
    <path d="M5 5h.01M5 11h.01" />
  </Svg>
);

export const ChevronDownIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 6l4 4 4-4" />
  </Svg>
);
export const ChevronUpIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 10l4-4 4 4" />
  </Svg>
);
export const PlusIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 3.5v9M3.5 8h9" />
  </Svg>
);
export const MinusIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3.5 8h9" />
  </Svg>
);
export const RefreshIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M13.5 8a5.5 5.5 0 11-1.6-3.9L13.5 5.6" />
    <path d="M13.5 2.5v3.1h-3.1" />
  </Svg>
);
/** Make a panel or pane fill its container. */
export const MaximizeIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3 6V3h3M10 3h3v3M13 10v3h-3M6 13H3v-3" />
  </Svg>
);
/** Return a maximized panel or zoomed pane to its place. */
export const RestoreIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6 3v3H3M13 6h-3V3M10 13v-3h3M3 10h3v3" />
  </Svg>
);
/** Split a terminal pane side by side (the new pane on the right). */
export const SplitRightIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2.5" y="3" width="11" height="10" rx="1" />
    <path d="M8 3v10" />
  </Svg>
);
/** Split a terminal pane top and bottom (the new pane below). */
export const SplitDownIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2.5" y="3" width="11" height="10" rx="1" />
    <path d="M2.5 8h11" />
  </Svg>
);
/** Fork: one line that branches in two (a conversation forked into a new tab). */
export const ForkIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="4.5" cy="3.5" r="1.5" />
    <circle cx="11.5" cy="3.5" r="1.5" />
    <circle cx="8" cy="12.5" r="1.5" />
    <path d="M4.5 5v1.5a2 2 0 0 0 2 2h3a2 2 0 0 0 2-2V5M8 8.5V11" />
  </Svg>
);
/** Fit content to its frame (reset a zoom). */
export const FitIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5l-4 4M2.5 13.5l4-4" />
  </Svg>
);
export const FolderIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M2.5 4.5a1 1 0 011-1h3L8 5h4.5a1 1 0 011 1v6a1 1 0 01-1 1h-9a1 1 0 01-1-1V4.5z" />
  </Svg>
);
export const LogsIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="2" width="10" height="12" rx="1.5" />
    <path d="M5.5 5.5h5M5.5 8h5M5.5 10.5h3" />
  </Svg>
);
export const SettingsIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="2" />
    <circle cx="8" cy="8" r="4.25" />
    <path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M3.6 12.4l1.05-1.05M11.35 4.65l1.05-1.05" />
  </Svg>
);
/** A star; `filled` for the on state of a pin toggle (the control also names its state in words). */
export const StarIcon = ({ filled = false, ...p }: IconProps & { filled?: boolean }) => (
  <Svg {...p}>
    <path
      d="M8 2.8l1.47 3.58 3.86.29-2.95 2.5.91 3.76L8 10.9l-3.29 2.03.91-3.76-2.95-2.5 3.86-.29L8 2.8z"
      fill={filled ? 'currentColor' : 'none'}
    />
  </Svg>
);

/** A small spinner that does not announce itself (the row or label around it does). */
export function SpinGlyph({ className }: { className?: string }): JSX.Element {
  return (
    <span
      aria-hidden
      className={cn(
        'inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-[1.5px] border-edge-strong border-t-accent',
        className,
      )}
    />
  );
}
/** A magnifier: a search field. */
export const SearchIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="7" cy="7" r="4" />
    <path d="M10 10l3.5 3.5" />
  </Svg>
);
/** A palette: appearance. */
export const PaletteIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 2.5a5.5 5.5 0 100 11c.9 0 1.3-.6 1.1-1.3-.3-.9.3-1.7 1.2-1.7h1.2a2 2 0 002-2A5.5 5.5 0 008 2.5z" />
    <path d="M5.5 7h.01M7.5 5h.01M10.2 5.8h.01" />
  </Svg>
);
/** A keyboard: shortcuts. */
export const KeyboardIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2" y="4.5" width="12" height="7" rx="1.5" />
    <path d="M4.5 7h.01M6.8 7h.01M9.2 7h.01M11.5 7h.01M5.5 9.3h5" />
  </Svg>
);
/** Two panels side by side: panel settings. */
export const PanelsIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2.5" y="3" width="11" height="10" rx="1.5" />
    <path d="M7 3v10" />
  </Svg>
);
/** The All projects area docked on the right (the area toggle's glyph shows the dock side). */
export const AreaRightIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2" y="3" width="12" height="10" rx="1.5" />
    <path d="M10 3v10M11.5 6h1M11.5 8h1" />
  </Svg>
);
/** The All projects area docked on the left. */
export const AreaLeftIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2" y="3" width="12" height="10" rx="1.5" />
    <path d="M6 3v10M3.5 6h1M3.5 8h1" />
  </Svg>
);
/** The All projects area docked at the bottom. */
export const AreaBottomIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2" y="3" width="12" height="10" rx="1.5" />
    <path d="M2 9.5h12M5 11.3h1M8 11.3h1" />
  </Svg>
);
/** A stack of servers: hosts and their limits. */
export const ServerIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2.5" y="3" width="11" height="4" rx="1" />
    <rect x="2.5" y="9" width="11" height="4" rx="1" />
    <path d="M5 5h.01M5 11h.01" />
  </Svg>
);
/** An "i" in a circle: an informational log entry. */
export const InfoIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="8" r="5.5" />
    <path d="M8 7.5v3.2M8 5.3h.01" />
  </Svg>
);
/** A line that wraps back under itself: wrap long lines. */
export const WrapIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M2.5 4h11M2.5 8h9a2 2 0 010 4H8.5M2.5 12h3" />
    <path d="M10 10.5L8.5 12l1.5 1.5" />
  </Svg>
);
/** Two stacked sheets: copy. */
export const CopyIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
    <path d="M10.5 3.5V3a1 1 0 00-1-1h-6a1 1 0 00-1 1v6a1 1 0 001 1h.5" />
  </Svg>
);
/** A framed picture (a hill and the sun): an image, attached to or carried by a message. */
export const ImageIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2" y="3" width="12" height="10" rx="1.5" />
    <circle cx="5.75" cy="6.25" r="1.1" />
    <path d="M2.5 11.5l3.5-3.2 2.4 2.2 2.1-1.8 3 2.6" />
  </Svg>
);
/** An arrow down to a tray: save to a file. */
export const DownloadIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 2.5v8M4.8 7.5L8 10.7l3.2-3.2M2.5 12.5v1h11v-1" />
  </Svg>
);
/** The top bar's Attention button (it keeps the icon and count when the window is narrow). */
export const BellIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 11.5V7a4 4 0 018 0v4.5l1 1H3l1-1z" />
    <path d="M6.6 14a1.5 1.5 0 002.8 0" />
  </Svg>
);
