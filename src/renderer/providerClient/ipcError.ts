/**
 * A failure's reason as main wrote it, without Electron's "Error invoking remote method '…': Error:" wrapper.
 * Its own module (not the providerClient index) so a panel can use it where tests replace the bridge.
 */
export function ipcErrorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err))
    .replace(/^Error invoking remote method '[^']*':\s*/, '')
    .replace(/^(Error:\s*)+/, '')
    .trim();
}
