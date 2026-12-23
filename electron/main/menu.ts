import { app, Menu, type BaseWindow, type MenuItemConstructorOptions } from 'electron';

export interface MenuOptions {
  isMac: boolean;
  /** The cockpit's main window: Cmd/Ctrl+W never closes it (closing it quits the app). */
  isMainWindow: (win: BaseWindow) => boolean;
}

/**
 * Whether a window is the cockpit's main window, read when asked (the main window is created after the menu and again
 * on macOS `activate`). A window when there is none is not the main one.
 */
export function isMainWindowPredicate(getMain: () => BaseWindow | null): (win: BaseWindow) => boolean {
  return (win) => {
    const main = getMain();
    return main !== null && win === main;
  };
}

/**
 * "Close Window" (Cmd/Ctrl+W) closes a secondary window (Logs) and never the main one. Electron's `role: 'close'`
 * closes whatever window is focused, and the renderer sees Cmd/Ctrl+W first: a body that handles it (a terminal's
 * own close-tab, an agent tab) prevents it, and an unhandled one reached the menu, closed the single main window
 * and so quit the app (`window-all-closed`). The main window still closes from its red button and Quit.
 */
function closeWindowItem(isMac: boolean, isMainWindow: (win: BaseWindow) => boolean): MenuItemConstructorOptions {
  return {
    label: isMac ? 'Close Window' : 'Close',
    accelerator: 'CommandOrControl+W',
    click: (_item, win) => {
      if (win && !isMainWindow(win)) win.close();
    },
  };
}

/**
 * The application menu: Electron's default template with the plain Reload (Cmd/Ctrl+R) accelerator removed and
 * Close Window limited to secondary windows.
 *
 * Force Reload (Cmd/Ctrl+Shift+R) is retained so developers can still hard-
 * reload the renderer when needed. All other default menu roles and items are
 * preserved unchanged.
 *
 * Reload is removed so the renderer-side Cmd/Ctrl+R view-switch handler is not
 * pre-empted by the menu's reload action (FR9).
 */
export function applicationMenuTemplate({ isMac, isMainWindow }: MenuOptions): MenuItemConstructorOptions[] {

  const editMenu: MenuItemConstructorOptions = {
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      ...(isMac
        ? ([
            { role: 'pasteAndMatchStyle' },
            { role: 'delete' },
            { role: 'selectAll' },
            { type: 'separator' },
            {
              label: 'Speech',
              submenu: [{ role: 'startSpeaking' }, { role: 'stopSpeaking' }],
            },
          ] as MenuItemConstructorOptions[])
        : ([
            { role: 'delete' },
            { type: 'separator' },
            { role: 'selectAll' },
          ] as MenuItemConstructorOptions[])),
    ],
  };

  const viewMenu: MenuItemConstructorOptions = {
    label: 'View',
    submenu: [
      // role:'reload' is intentionally omitted — Cmd/Ctrl+R is reserved for
      // the renderer's Review view-switch shortcut (FR9).
      { role: 'forceReload' },
      { role: 'toggleDevTools' },
      { type: 'separator' },
      { role: 'resetZoom' },
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  };

  const windowMenu: MenuItemConstructorOptions = {
    label: 'Window',
    submenu: [
      { role: 'minimize' },
      { role: 'zoom' },
      ...(isMac
        ? ([
            { type: 'separator' },
            { role: 'front' },
            { type: 'separator' },
            { role: 'window' },
          ] as MenuItemConstructorOptions[])
        : [closeWindowItem(false, isMainWindow)]),
    ],
  };

  return [
    ...(isMac
      ? ([
          {
            label: app.name,
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ] as MenuItemConstructorOptions[])
      : []),
    {
      label: 'File',
      submenu: [isMac ? closeWindowItem(true, isMainWindow) : { role: 'quit' }],
    },
    editMenu,
    viewMenu,
    windowMenu,
    {
      role: 'help',
      submenu: [
        {
          label: 'Learn More',
          click: async () => {
            const { shell } = await import('electron');
            await shell.openExternal('https://electronjs.org');
          },
        },
      ],
    },
  ];
}

/** Builds and installs the application menu (see `applicationMenuTemplate`). */
export function installApplicationMenu(isMainWindow: (win: BaseWindow) => boolean): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(applicationMenuTemplate({ isMac: process.platform === 'darwin', isMainWindow })));
}
