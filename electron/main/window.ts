import { BrowserWindow, shell } from 'electron';
import { join } from 'node:path';
import { developmentAppIcon } from './appIcon';
import { logger } from './logger';
import { currentWindowColors, initialSchemeArgument } from './windowScheme';

const DEV_SERVER_URL = process.env['ELECTRON_RENDERER_URL'];

/** The Logs window (its page keeps the older name, diagnostics.html). */
export function createLogsWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1040,
    height: 640,
    minWidth: 600,
    minHeight: 400,
    show: false,
    title: 'Logs',
    // The scheme's background before the page paints (it applies the same scheme).
    backgroundColor: currentWindowColors().background,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      // Electron defaults spellcheck ON; on Windows/Linux Chromium then
      // downloads hunspell dictionaries from a Google CDN. A code cockpit has
      // no prose fields worth spellchecking — disable it so the app makes no
      // default-on external requests at all.
      spellcheck: false,
      // The scheme in force, so the page paints in it before the settings arrive.
      additionalArguments: [initialSchemeArgument()],
    },
  });

  window.once('ready-to-show', () => {
    if (process.env['COCKPIT_PLAYWRIGHT_HEADLESS'] !== '1') window.show();
  });

  window.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    const levels = ['debug', 'info', 'warning', 'error'];
    const tag = levels[level] ?? 'log';
    console.log(`[logs-renderer:${tag}] ${message} (${sourceId}:${line})`);
  });
  window.webContents.on('render-process-gone', (_e, details) => {
    // Route through the logger so a Logs-window crash lands in the
    // persisted on-disk log, not just the (Dock-launch-invisible) unified log.
    logger.error(
      `Logs window renderer gone: reason=${details.reason} exitCode=${details.exitCode}`,
      'renderer',
    );
    console.error('[logs-renderer:crash]', details);
  });

  if (DEV_SERVER_URL && process.env['AC_OPEN_DEVTOOLS'] === '1') {
    window.webContents.openDevTools({ mode: 'detach' });
  }

  window.webContents.on('will-navigate', (event, url) => {
    if (DEV_SERVER_URL && url.startsWith(DEV_SERVER_URL)) return;
    event.preventDefault();
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  if (DEV_SERVER_URL) {
    void window.loadURL(`${DEV_SERVER_URL}/diagnostics.html`);
  } else {
    void window.loadFile(join(__dirname, '../renderer/diagnostics.html'));
  }

  return window;
}

export function createMainWindow(): BrowserWindow {
  // Theme the window chrome so the dark UI extends to the frame instead of
  // sitting under a system-grey title bar:
  // - macOS: `hiddenInset` hides the title bar and insets the traffic lights
  //   into the left end of the renderer's one top bar (project tabs, Layout,
  //   Attention, Hosts), whose empty space is the drag region.
  // - Windows: `hidden` + a themed `titleBarOverlay` keeps native caption
  //   controls but paints them to match the theme, over the top bar's right end.
  // - Linux: keep the default frame — frameless there drops window controls
  //   across desktop environments, which is worse than a plain frame.
  // TITLE_BAR_HEIGHT must match the top bar's height (TOP_BAR_HEIGHT in
  // src/renderer/shell/ProjectTabs.tsx, 36px) so the OS window controls
  // vertically center within it; the bar leaves room for them on each platform.
  const TITLE_BAR_HEIGHT = 36;
  const icon = developmentAppIcon(__dirname, Boolean(DEV_SERVER_URL));
  // The scheme in force paints the window before its page does, and the Windows
  // overlay matches the top bar (bg-panel); windowScheme.ts keeps both on
  // the scheme after a change.
  const colors = currentWindowColors();
  const chrome: Pick<
    Electron.BrowserWindowConstructorOptions,
    'titleBarStyle' | 'titleBarOverlay' | 'trafficLightPosition'
  > =
    process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset',
          // Center the traffic lights (about 14px tall) within the 36px top bar.
          trafficLightPosition: { x: 19, y: 11 },
        }
      : process.platform === 'win32'
        ? {
            titleBarStyle: 'hidden',
            titleBarOverlay: {
              color: colors.titleBar,
              symbolColor: colors.titleBarSymbol,
              height: TITLE_BAR_HEIGHT,
            },
          }
        : {};

  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    title: 'Agent Cockpit',
    ...(icon ? { icon } : {}),
    backgroundColor: colors.background,
    ...chrome,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      // See createLogsWindow: disable the default-on spellchecker so no
      // dictionary download (Win/Linux Google CDN) can ever fire.
      spellcheck: false,
      // The scheme in force, so the page paints in it before the settings arrive.
      additionalArguments: [initialSchemeArgument()],
    },
  });

  window.once('ready-to-show', () => {
    if (process.env['COCKPIT_PLAYWRIGHT_HEADLESS'] !== '1') window.show();
  });

  window.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    const levels = ['debug', 'info', 'warning', 'error'];
    const tag = levels[level] ?? 'log';

    console.log(`[renderer:${tag}] ${message} (${sourceId}:${line})`);
  });
  window.webContents.on('render-process-gone', (_e, details) => {
    // Route through the logger so a main-renderer crash lands in the persisted
    // on-disk log, not just the (Dock-launch-invisible) unified log.
    logger.error(
      `main renderer gone: reason=${details.reason} exitCode=${details.exitCode}`,
      'renderer',
    );
    console.error('[renderer:crash]', details);
  });
  // Don't auto-open DevTools in dev — the app should start like a normal app.
  // Opt in by launching with AC_OPEN_DEVTOOLS=1; DevTools is still available
  // manually (View menu / ⌥⌘I) regardless.
  if (DEV_SERVER_URL && process.env['AC_OPEN_DEVTOOLS'] === '1') {
    window.webContents.openDevTools({ mode: 'detach' });
  }

  // Reject in-window navigation to anything other than the dev server / app file.
  window.webContents.on('will-navigate', (event, url) => {
    if (DEV_SERVER_URL && url.startsWith(DEV_SERVER_URL)) return;
    event.preventDefault();
  });

  // Force window.open requests to the default browser.
  window.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  if (DEV_SERVER_URL) {
    void window.loadURL(DEV_SERVER_URL);
  } else {
    void window.loadFile(join(__dirname, '../renderer/index.html'));
  }

  return window;
}
