/**
 * Test-only: a no-op `ResizeObserver` for jsdom, which lacks one (dockview and the agent pane observe element
 * sizing). Kept free of app imports so it can run before `window.api` is installed.
 */
export function installResizeObserverStub(): void {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;
  }
}
