/** Start-up handling of a failed step-4 backup: Retry until it succeeds, Quit rethrows, other errors pass. */
import { describe, expect, it, vi } from 'vitest';
import { StoreBackupError } from './backup';
import { backupFailureDialog, openStoreWithRetry } from './openStore';

const failure = () => new StoreBackupError('verify', '/p/backups/pre-host-project-model-x', 'row counts differ');

describe('opening the store at start-up', () => {
  it('retries while the user chooses Retry, and returns once the store opens', () => {
    const open = vi.fn().mockImplementationOnce(() => { throw failure(); }).mockImplementationOnce(() => { throw failure(); }).mockReturnValue('db');
    const ask = vi.fn().mockReturnValue('retry');
    expect(openStoreWithRetry(open, ask)).toBe('db');
    expect(open).toHaveBeenCalledTimes(3);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('Quit rethrows the backup failure (the start is abandoned, nothing migrated)', () => {
    const err = failure();
    expect(() => openStoreWithRetry(() => { throw err; }, () => 'quit')).toThrow(err);
  });

  it('any other failure is thrown without asking', () => {
    const ask = vi.fn().mockReturnValue('quit');
    expect(() => openStoreWithRetry(() => { throw new Error('disk'); }, ask)).toThrow('disk');
    expect(ask).not.toHaveBeenCalled();
  });

  it('the dialog names the reason, keeps the leftover path and maps its buttons', () => {
    const show = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(1);
    const ask = backupFailureDialog(show);
    expect(ask(failure())).toBe('retry');
    expect(ask(failure())).toBe('quit');
    const options = show.mock.calls[0]![0];
    expect(options).toMatchObject({ buttons: ['Retry', 'Quit'], defaultId: 0, cancelId: 1 });
    expect(options.detail).toContain('row counts differ');
    expect(options.detail).toContain('Nothing was changed');
    expect(options.detail).toContain('/p/backups/pre-host-project-model-x');
  });
});
