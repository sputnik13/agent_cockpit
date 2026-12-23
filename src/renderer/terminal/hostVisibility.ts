/** True only when `el` is attached and laid out with a non-zero box.
 *
 * A tab body that stays mounted but hidden (`display:none`) reports
 * `clientWidth`/`clientHeight` 0. Anything that derives a terminal size from the
 * host (a client-size push to tmux, an xterm fit, a background-tab refresh queue)
 * must treat that as "no observation", never as a real size of zero. */
export function isHostVisible(el: HTMLElement | null): boolean {
  return !!el && el.isConnected && el.clientWidth > 0 && el.clientHeight > 0;
}
