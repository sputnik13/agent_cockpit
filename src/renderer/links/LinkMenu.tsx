/**
 * The right-click menu of a link in rendered Markdown (the Content panel's rendered view, an agent message, Task
 * Detail). A local-path link offers "Copy path": the absolute path a click resolves it to (`linkPathFor`, the same
 * classification and `resolvePath` call as the click, so on the project folder's host; a remote project's path is the
 * path on that host, as text). A web link, or a link whose scheme a click refuses, offers "Copy link address" (its
 * text as written). A fragment, an inert link, or a local-path link where clicks do nothing (no `LinkContext`) opens
 * no menu and is left alone. A handled right-click is `preventDefault`ed, so no other context menu shows with it, and
 * stopped, so an enclosing menu does not open too. A left click is untouched (this component sees only
 * `contextmenu`).
 *
 * The menu's state lives here, not in the Markdown component, so opening it renders only this component (the agent
 * transcript keeps its rows memoized). Resolution starts at the right-click and the copy waits for it; nothing is
 * opened and `onOutcome` is not told.
 */
import { forwardRef, useImperativeHandle, useRef, useState, type MouseEvent } from 'react';
import { PointMenu, showToast, type MenuItemDef } from '../ui';
import { copyToClipboard } from '../files/rowMenu';
import { classifyLink, linkPathFor, type LinkContext, type LinkPath } from './openLinkTarget';

export const COPY_LINK_PATH_LABEL = 'Copy path';
export const COPY_LINK_ADDRESS_LABEL = 'Copy link address';

export interface LinkMenuHandle {
  /** Open the menu for the link under a right-click inside `e.currentTarget`. True when it handled the event. */
  openFor: (e: MouseEvent<HTMLElement>, ctx: LinkContext | undefined) => boolean;
}

interface Shown {
  x: number;
  y: number;
  items: MenuItemDef[];
}

function copied(ok: boolean, what: string): void {
  if (ok) showToast({ tone: 'success', message: `Copied ${what}` });
  else showToast({ tone: 'error', message: `Could not copy the ${what}`, detail: 'The clipboard is not available.' });
}

function pathFailure(result: Extract<LinkPath, { kind: 'none' }>): string {
  const outcome = result.outcome;
  return outcome.kind === 'refused'
    ? 'This link is not a file path.'
    : 'The path could not be resolved: the project may not be connected.';
}

async function copyLinkPath(pending: Promise<LinkPath>): Promise<void> {
  const result = await pending;
  if (result.kind === 'path') return copied(await copyToClipboard(result.path), 'path');
  if (result.kind === 'web') return copied(await copyToClipboard(result.url), 'link address');
  showToast({ tone: 'error', message: 'Could not copy the path', detail: pathFailure(result) });
}

/** The items for `anchor`, or null when the link has no menu. Exported for tests. */
export function linkMenuItems(anchor: HTMLAnchorElement, ctx: LinkContext | undefined): MenuItemDef[] | null {
  const href = anchor.getAttribute('href') ?? '';
  if (href === '') return null;
  const address = (): MenuItemDef => ({
    label: COPY_LINK_ADDRESS_LABEL,
    onSelect: () => void copyToClipboard(href).then((ok) => copied(ok, 'link address')),
  });
  if (anchor.hasAttribute('data-external')) return [address()];
  if (!anchor.hasAttribute('data-localpath') || !ctx) return null;
  const link = classifyLink(href, ctx);
  if (link.kind === 'none' && link.outcome.kind === 'refused') return [address()];
  if (link.kind === 'none') return null;
  // Resolve now, at the right-click, so the copy is of the link as it resolved when the user asked.
  const pending = linkPathFor(href, ctx);
  return [{ label: COPY_LINK_PATH_LABEL, onSelect: () => void copyLinkPath(pending) }];
}

export const LinkMenu = forwardRef<LinkMenuHandle>(function LinkMenu(_props, ref): JSX.Element | null {
  const [shown, setShown] = useState<Shown | null>(null);
  // The link the last menu was opened on, kept past the menu's close (the close unmounts the menu first).
  const anchorRef = useRef<HTMLAnchorElement | null>(null);
  useImperativeHandle(
    ref,
    () => ({
      openFor: (e, ctx) => {
        const target = e.target instanceof Element ? e.target : null;
        const anchor = target?.closest('a');
        if (!(anchor instanceof HTMLAnchorElement) || !e.currentTarget.contains(anchor)) return false;
        const items = linkMenuItems(anchor, ctx);
        if (!items) return false;
        e.preventDefault();
        e.stopPropagation();
        // The context-menu key (or Shift+F10) on a focused link reports no pointer: open at the link.
        let { clientX: x, clientY: y } = e;
        if (x === 0 && y === 0) {
          const box = anchor.getBoundingClientRect();
          x = box.left;
          y = box.bottom;
        }
        anchorRef.current = anchor;
        setShown({ x, y, items });
        return true;
      },
    }),
    [],
  );
  if (!shown) return null;
  return (
    <PointMenu
      open
      x={shown.x}
      y={shown.y}
      items={shown.items}
      label="Link"
      onOpenChange={(open) => {
        if (!open) setShown(null);
      }}
      onClosed={() => {
        // Back to the link (it is focusable), so the keyboard stays in the panel the link is in.
        const anchor = anchorRef.current;
        anchorRef.current = null;
        if (anchor?.isConnected) anchor.focus({ preventScroll: true });
      }}
    />
  );
});
