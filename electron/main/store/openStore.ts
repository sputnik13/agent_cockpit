/**
 * Opening the store at start-up when the step-4 backup can fail (./backup.ts): the failure stops the
 * start with its reason and two choices, Retry (take the backup again, in a new directory) and Quit.
 * Nothing is migrated until a backup succeeds. Any other failure is thrown as before.
 */
import { StoreBackupError } from './backup';

export type BackupFailureChoice = 'retry' | 'quit';

/** Call `open` until it succeeds, or until `ask` answers `quit` to a backup failure (then rethrow it). */
export function openStoreWithRetry<T>(open: () => T, ask: (error: StoreBackupError) => BackupFailureChoice): T {
  for (;;) {
    try {
      return open();
    } catch (error) {
      if (!(error instanceof StoreBackupError) || ask(error) === 'quit') throw error;
    }
  }
}

/** The start-up dialog for a failed backup (main process, before any window exists). */
export function backupFailureDialog(
  showMessageBoxSync: (options: Electron.MessageBoxSyncOptions) => number,
): (error: StoreBackupError) => BackupFailureChoice {
  return (error) => {
    const choice = showMessageBoxSync({
      type: 'error',
      title: 'Agent Cockpit',
      message: 'Agent Cockpit could not back up your data before updating it',
      detail:
        `${error.message}\n\nNothing was changed. Retry takes the backup again; Quit leaves your data as it is ` +
        'and an earlier version of the app still opens it.' +
        (error.dir ? `\n\nThe incomplete attempt is kept at:\n${error.dir}` : ''),
      buttons: ['Retry', 'Quit'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    return choice === 0 ? 'retry' : 'quit';
  };
}
