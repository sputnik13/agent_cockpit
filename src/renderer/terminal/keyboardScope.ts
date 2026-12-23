/** True when an event belongs to the terminal panel, never another app control. */
export function isTerminalKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  // An agent pane inside a terminal window's split is not the terminal: its keys are the agent's.
  if (target.closest('[data-agent-body]')) return false;
  if (
    target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]') &&
    !target.closest('.ac-term')
  )
    return false;
  return target.closest('.ac-term, [data-terminal-shortcut-scope]') !== null;
}


/**
 * True while a modal dialog is open anywhere (Radix marks its content `role="dialog"`/`"alertdialog"` with
 * `data-state="open"`). Global and workspace chords (tab cycling, the attention jump) must not act behind
 * one: React delivers a portaled dialog's key events to the component that rendered it, so the workspace's
 * own `onKeyDown` would otherwise see them.
 */
export function isModalDialogOpen(): boolean {
  return document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]') !== null;
}
