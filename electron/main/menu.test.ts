import { describe, expect, it, vi } from 'vitest';
import type { BaseWindow, MenuItemConstructorOptions } from 'electron';

vi.mock('electron', () => ({ app: { name: 'Agent Cockpit' }, Menu: {}, shell: {} }));

import { applicationMenuTemplate, isMainWindowPredicate } from './menu';

/** Every item of the template, submenus included. */
function items(template: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return template.flatMap((i) => [i, ...(Array.isArray(i.submenu) ? items(i.submenu) : [])]);
}

/** The accelerator an item carries, explicit or from its role (Electron's role table: `close` is CommandOrControl+W). */
const ROLE_ACCELERATORS: Record<string, string> = { close: 'CommandOrControl+W', quit: 'CommandOrControl+Q' };
const acceleratorOf = (i: MenuItemConstructorOptions): string | undefined =>
  i.accelerator ?? (i.role ? ROLE_ACCELERATORS[i.role.toLowerCase()] : undefined);
const isCloseKey = (a: string | undefined): boolean =>
  !!a && /^(CommandOrControl|CmdOrCtrl|Command|Cmd|Control|Ctrl)\+W$/i.test(a);

const fakeWindow = () => ({ close: vi.fn() }) as unknown as BaseWindow & { close: ReturnType<typeof vi.fn> };

describe.each([
  ['macOS', true],
  ['Windows and Linux', false],
])('application menu on %s', (_name, isMac) => {
  const main = fakeWindow();
  const logs = fakeWindow();
  const template = applicationMenuTemplate({ isMac, isMainWindow: (w) => w === main });
  const all = items(template);

  it("has no role 'close' (it closes the focused window, so an unhandled Cmd/Ctrl+W quit the app)", () => {
    expect(all.filter((i) => i.role?.toLowerCase() === 'close')).toEqual([]);
  });

  it('Cmd/Ctrl+W never closes the main window, and still closes a secondary window', () => {
    const closers = all.filter((i) => isCloseKey(acceleratorOf(i)));
    expect(closers).toHaveLength(1);
    const click = closers[0]!.click!;
    click({} as never, main, {} as never);
    expect(main.close).not.toHaveBeenCalled();
    click({} as never, undefined, {} as never);
    click({} as never, logs, {} as never);
    expect(logs.close).toHaveBeenCalledTimes(1);
  });

  it('keeps Quit where it was (macOS: the app menu; elsewhere: File)', () => {
    const quit = all.filter((i) => i.role === 'quit');
    expect(quit).toHaveLength(1);
    const owner = template.find((m) => Array.isArray(m.submenu) && m.submenu.includes(quit[0]!));
    expect(owner?.label).toBe(isMac ? 'Agent Cockpit' : 'File');
  });

  it('keeps plain Reload out (Cmd/Ctrl+R is the renderer view switch)', () => {
    expect(all.some((i) => i.role === 'reload')).toBe(false);
    expect(all.some((i) => i.role === 'forceReload')).toBe(true);
  });
});

describe('isMainWindowPredicate (what index.ts gives the menu)', () => {
  it('is true only for the current main window, read each time', () => {
    const first = fakeWindow();
    const second = fakeWindow();
    let main: BaseWindow | null = null;
    const isMain = isMainWindowPredicate(() => main);
    expect(isMain(first)).toBe(false);
    main = first;
    expect(isMain(first)).toBe(true);
    expect(isMain(second)).toBe(false);
    // macOS `activate` creates the main window again.
    main = second;
    expect(isMain(first)).toBe(false);
    expect(isMain(second)).toBe(true);
  });

  it.each([true, false])('Cmd/Ctrl+W with the main window focused closes nothing (isMac %s), a Logs window still closes', (isMac) => {
    const main = fakeWindow();
    const logs = fakeWindow();
    const template = applicationMenuTemplate({ isMac, isMainWindow: isMainWindowPredicate(() => main) });
    const closer = items(template).find((i) => isCloseKey(acceleratorOf(i)))!;
    closer.click!({} as never, main, {} as never);
    expect(main.close).not.toHaveBeenCalled();
    closer.click!({} as never, logs, {} as never);
    expect(logs.close).toHaveBeenCalledTimes(1);
  });
});
