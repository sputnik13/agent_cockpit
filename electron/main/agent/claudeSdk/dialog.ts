/**
 * Main's own question before the Claude Agent SDK is downloaded: a native dialog (Cancel the default and the dismiss
 * answer; only Download agrees). The renderer never answers it and has no "confirmed" flag to send.
 */
import { BrowserWindow, dialog } from 'electron';
import { CLAUDE_SDK_NAME } from '@shared/agent/claudeSdk';
import type { SdkAskInfo } from './installer';

export interface SdkDialogText {
  message: string;
  detail: string;
  buttons: [string, string];
}

/** About `n` MB, never 0. */
const megabytes = (bytes: number): number => Math.max(1, Math.round(bytes / 1_000_000));

export function sdkDownloadText(info: SdkAskInfo): SdkDialogText {
  return {
    message: `Download ${CLAUDE_SDK_NAME}?`,
    detail:
      `Claude sessions run on ${CLAUDE_SDK_NAME}, which is not part of Agent Cockpit. Download version ${info.version} ` +
      `(about ${megabytes(info.unpackedBytes)} MB) from the npm registry into this app's own profile on this computer? ` +
      `It is checked against the checksum this app expects before it is used.\n\n` +
      `It is Anthropic's software, used under Anthropic's terms: ${info.termsUrl}\n\n` +
      'It runs only inside this app, on this computer. A Claude session on another host still runs the claude ' +
      'installed on that host.',
    buttons: ['Cancel', 'Download'],
  };
}

/** The dialog on the focused window (or the first one): true only for Download. */
export async function confirmSdkDownloadDialog(info: SdkAskInfo): Promise<boolean> {
  const text = sdkDownloadText(info);
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null;
  const options: Electron.MessageBoxOptions = {
    type: 'question',
    buttons: text.buttons,
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    message: text.message,
    detail: text.detail,
  };
  const r = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  return r.response === 1;
}
