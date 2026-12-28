// @vitest-environment jsdom
/**
 * "New terminal in another folder…" (./NewTerminalDialog.tsx): defaults that make Enter equal a new terminal here,
 * a create that waits for the folder check, a refusal that stays in the dialog, Esc that closes the folder list
 * before the dialog, and the keyboard handed to the caller after a create.
 */
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const api = vi.hoisted(() => {
  const fake = {
    folders: { check: vi.fn(), recent: vi.fn(), list: vi.fn() },
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import { NewTerminalDialog } from './NewTerminalDialog';
import type { HostChoice, HostFolder } from '../folders/HostFolderControl';

const LOCAL: HostChoice = { hostId: 'local', name: 'This computer', state: 'connected' };
const onCreate = vi.fn(async (_hostId: string, _directory: string): Promise<string | null> => null);
const onOpened = vi.fn();
const openChanges: boolean[] = [];

function Rig({ defaults = { hostId: 'local', path: '/work/api' } }: { defaults?: HostFolder }): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        opener
      </button>
      <NewTerminalDialog
        open={open}
        onOpenChange={(next) => {
          openChanges.push(next);
          setOpen(next);
        }}
        projectId="p1"
        defaults={defaults}
        hosts={[LOCAL]}
        tabFolder={defaults}
        projectFolders={[{ hostId: 'local', path: '/work' }]}
        onCreate={onCreate}
        onOpened={onOpened}
      />
    </>
  );
}

const show = (defaults?: HostFolder): void => {
  render(<Rig {...(defaults ? { defaults } : {})} />);
  const opener = screen.getByRole('button', { name: 'opener' });
  opener.focus();
  fireEvent.click(opener);
};
const field = (): HTMLInputElement => screen.getByRole('combobox', { name: 'Folder' });
const checked = (state: string): Promise<void> => waitFor(() => expect(document.querySelector(`[data-folder-check="${state}"]`)).not.toBeNull());

beforeEach(() => {
  openChanges.length = 0;
  onCreate.mockReset().mockResolvedValue(null);
  onOpened.mockReset();
  api.folders.list.mockResolvedValue({ ok: true, folders: [{ name: 'api', link: false }], truncated: null });
  api.folders.check.mockImplementation(async () => ({ ok: true, git: null }));
  api.folders.recent.mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('New terminal in another folder', () => {
  it("opens on the active tab's host and folder with the keyboard in the field, and Enter opens the terminal there", async () => {
    show({ hostId: 'local', path: '/work/api/' });
    expect(screen.getByRole('dialog', { name: 'New terminal' })).toBeInTheDocument();
    expect(field()).toHaveValue('/work/api/');
    expect(document.activeElement).toBe(field());
    await checked('ok');
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith('local', '/work/api'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it('after a create the keyboard is handed to the caller, not returned to where the dialog was opened from', async () => {
    show();
    await checked('ok');
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(onOpened).toHaveBeenCalledTimes(1));
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'opener' }));
  });

  it('a cancelled dialog hands nothing over and creates nothing', async () => {
    show();
    await checked('ok');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onCreate).not.toHaveBeenCalled();
    expect(onOpened).not.toHaveBeenCalled();
  });

  it('Enter pressed while the folder is still being checked creates once main answered, and only once', async () => {
    let answer: (v: unknown) => void = () => undefined;
    api.folders.check.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    show();
    await waitFor(() => expect(api.folders.check).toHaveBeenCalled());
    fireEvent.keyDown(field(), { key: 'Enter' });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(onCreate).not.toHaveBeenCalled();
    await act(async () => {
      answer({ ok: true, git: null });
    });
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
  });

  it('a queued Enter is dropped when the folder turns out to be refused, or when the path is edited meanwhile', async () => {
    let answer: (v: unknown) => void = () => undefined;
    api.folders.check.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    show();
    await waitFor(() => expect(api.folders.check).toHaveBeenCalled());
    fireEvent.keyDown(field(), { key: 'Enter' });
    await act(async () => {
      answer({ ok: false, reason: 'missing', message: 'No such folder on This computer.' });
    });
    await checked('refused');
    expect(onCreate).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Open' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Open' })).toHaveAttribute('title', 'No such folder on This computer.');
    // Edited after a queued Enter: the Enter was for the earlier path.
    api.folders.check.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    fireEvent.change(field(), { target: { value: '/work/web' } });
    await waitFor(() => expect(api.folders.check).toHaveBeenCalledTimes(2));
    fireEvent.keyDown(field(), { key: 'Enter' });
    fireEvent.change(field(), { target: { value: '/work/other' } });
    await checked('ok');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("main's refusal stays in the dialog, which stays open; editing the path clears it", async () => {
    onCreate.mockResolvedValueOnce('The terminal could not be opened on This computer: no daemon');
    show();
    await checked('ok');
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('no daemon');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(onOpened).not.toHaveBeenCalled();
    fireEvent.change(field(), { target: { value: '/work/web' } });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a create that throws is shown too', async () => {
    onCreate.mockRejectedValueOnce(new Error('ipc closed'));
    show();
    await checked('ok');
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('ipc closed');
  });

  it('Esc closes the folder list first and the dialog only after', async () => {
    show();
    await checked('ok');
    fireEvent.change(field(), { target: { value: '/work/a' } });
    await screen.findByRole('option', { name: 'api/' });
    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(screen.queryAllByRole('option')).toEqual([]);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    // The dialog was not asked to close.
    expect(openChanges).toEqual([]);
    fireEvent.keyDown(field(), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(openChanges).toEqual([false]);
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('each opening starts from the active tab again', async () => {
    show();
    await checked('ok');
    fireEvent.change(field(), { target: { value: '/somewhere/else' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'opener' }));
    expect(field()).toHaveValue('/work/api');
  });
});
