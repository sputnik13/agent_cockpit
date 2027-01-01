/**
 * `composerClaims(e)`: whether a key event belongs to an agent message box (or its search field) rather than to a
 * window-level chord (docs/design/ui-pane-keybindings.md "Window-level handlers"). The window's capture-phase
 * handlers (the view switch, the create chords, the app chords) run BEFORE the box's own `onKeyDown`, so each asks this
 * first and stands down for a key the box takes. One answer, from the one binding table ({@link resolveKey}), so the
 * box and the window handlers can never disagree.
 *
 * Only an event whose target is a message box (`data-composer-input`) or its search field (`data-composer-search`)
 * can be claimed: a terminal pane, a tab rename or any other field is never affected.
 */
import { useComposerKeySetStore } from './keySetStore';
import { isMacPlatform } from '../../workspace/tabShortcuts';
import {
  resolveKey,
  type ComposerCommand,
  type ComposerDomain,
  type ComposerKeySetId,
  type KeyLike,
} from './bindings';

export const COMPOSER_INPUT_ATTR = 'data-composer-input';
export const COMPOSER_SEARCH_ATTR = 'data-composer-search';

/** Which place of a message box `target` is, or null: not a message box. */
export function composerDomainOf(target: EventTarget | null): ComposerDomain | null {
  if (!(target instanceof HTMLElement)) return null;
  if (target.hasAttribute(COMPOSER_INPUT_ATTR)) return 'box';
  if (target.hasAttribute(COMPOSER_SEARCH_ATTR)) return 'search';
  return null;
}

/** The key set in force (Preferences > Keyboard > "Message box keys"). */
export function composerKeySet(): ComposerKeySetId {
  return useComposerKeySetStore.getState().keySet;
}

/** The command the message box runs for `e`, or null. */
export function composerCommandOf(
  e: KeyLike & { target: EventTarget | null },
): ComposerCommand | null {
  const domain = composerDomainOf(e.target);
  if (domain === null) return null;
  return resolveKey(e, { mac: isMacPlatform(), keySet: composerKeySet(), domain });
}

/** A window-level handler stands down for this event: the message box it was typed in takes it. */
export function composerClaims(e: KeyLike & { target: EventTarget | null }): boolean {
  return composerCommandOf(e) !== null;
}
