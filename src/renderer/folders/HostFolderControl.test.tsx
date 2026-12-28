// @vitest-environment jsdom
/**
 * The Host and Folder controls every create shares (./HostFolderControl.tsx): completion from the typed path's
 * parent through main's host-addressed listing (on any host), the keys of the field (Tab completes only while the
 * list is open, Esc closes the list first), quick picks that only fill the field, the check shown under it, and
 * what a host that cannot be asked (not connected, an older helper) leaves: a typed path, with the reason said.
 */
import { useRef, useState } from 'react';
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

import {
  folderCheckText,
  folderUsable,
  HostFolderControl,
  useFolderCheck,
  type FolderCheck,
  type HostChoice,
  type HostFolder,
} from './HostFolderControl';

const LOCAL: HostChoice = { hostId: 'local', name: 'This computer', state: 'connected' };
const BUILD: HostChoice = { hostId: 'host-2', name: 'build-box', state: 'disconnected' };

const rig = {
  value: { hostId: 'local', path: '' } as HostFolder,
  check: null as FolderCheck | null,
  listOpen: { current: false },
  changes: [] as HostFolder[],
  submit: vi.fn(),
};

interface RigProps {
  initial: HostFolder;
  hosts?: HostChoice[];
  tabFolder?: HostFolder | null;
  projectFolders?: HostFolder[];
  active?: boolean;
}

function Rig({ initial, hosts = [LOCAL], tabFolder = null, projectFolders = [], active = true }: RigProps): JSX.Element {
  const [value, setValue] = useState(initial);
  const listOpenRef = useRef(false);
  const check = useFolderCheck(active, 'p1', value);
  rig.value = value;
  rig.check = check;
  rig.listOpen = listOpenRef;
  return (
    <HostFolderControl
      value={value}
      onChange={(next) => {
        rig.changes.push(next);
        setValue(next);
      }}
      hosts={hosts}
      tabFolder={tabFolder}
      projectFolders={projectFolders}
      check={check}
      onSubmit={rig.submit}
      listOpenRef={listOpenRef}
    />
  );
}

/** What main's listing answers: folder names only (a file never reaches the renderer), a link marked. */
const listed = (names: string[], truncated: 'entries' | 'time' | null = null) => ({
  ok: true,
  folders: names.map((name) => ({ name: name.replace(/@$/, ''), link: name.endsWith('@') })),
  truncated,
});
/** Main's own narrowing, as the fake applies it: the dot rule and "contains the typed name". */
const FOLDERS = ['api', 'web', 'apps', '.git', '.config', 'shared@'];
const mainList = (req: { prefix?: string }) => {
  const prefix = req.prefix ?? '';
  return listed(FOLDERS.filter((n) => (prefix.startsWith('.') || !n.startsWith('.')) && n.toLowerCase().includes(prefix.toLowerCase())));
};
const field = (): HTMLInputElement => screen.getByRole('combobox', { name: 'Folder' });
const type = (path: string): void => {
  fireEvent.change(field(), { target: { value: path } });
};
const options = (): string[] => screen.queryAllByRole('option').map((o) => o.getAttribute('data-folder-option') ?? '');
const checkLine = (): HTMLElement => document.querySelector('[data-folder-check]') as HTMLElement;

beforeEach(() => {
  rig.changes = [];
  rig.submit.mockReset();
  api.folders.list.mockImplementation(async (req: { prefix?: string }) => mainList(req));
  api.folders.check.mockImplementation(async () => ({ ok: true, git: { branch: 'main' } }));
  api.folders.recent.mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the folder field: completion', () => {
  it("lists the folders of the typed path's parent, narrowed by the name being typed", async () => {
    render(<Rig initial={{ hostId: 'local', path: '/work' }} />);
    type('/work/ap');
    await screen.findByRole('option', { name: 'api/' });
    // The parent `/work`, asked of main by host id and absolute path; no project and nothing on screen names it.
    expect(api.folders.list).toHaveBeenCalledWith({ hostId: 'local', path: '/work', prefix: '' });
    expect(options()).toEqual(['api', 'apps']);
    expect(field()).toHaveAttribute('aria-expanded', 'true');
    expect(rig.listOpen.current).toBe(true);
    // Dot names are not offered until a dot is typed.
    type('/work/');
    await waitFor(() => expect(options()).toEqual(['api', 'web', 'apps', 'shared']));
  });

  it('asks for dot folders only once the typed name starts with a dot', async () => {
    render(<Rig initial={{ hostId: 'local', path: '/work' }} />);
    type('/work/g');
    await waitFor(() => expect(api.folders.list).toHaveBeenCalledTimes(1));
    expect(api.folders.list).toHaveBeenLastCalledWith({ hostId: 'local', path: '/work', prefix: '' });
    expect(options()).toEqual([]);
    type('/work/.g');
    await screen.findByRole('option', { name: '.git/' });
    expect(api.folders.list).toHaveBeenLastCalledWith({ hostId: 'local', path: '/work', prefix: '.' });
    expect(options()).toEqual(['.git']);
    type('/work/.');
    await waitFor(() => expect(options()).toEqual(['.git', '.config']));
    expect(api.folders.list).toHaveBeenCalledTimes(2);
  });

  it('marks a link to a folder in words, and completes through it like any folder', async () => {
    render(<Rig initial={{ hostId: 'local', path: '/work' }} />);
    type('/work/sh');
    const link = await screen.findByRole('option', { name: /^shared\/\s*\(link\)$/ });
    expect(link.querySelector('[data-folder-link]')).toHaveTextContent('(link)');
    type('/work/ap');
    await waitFor(() => expect(options()).toEqual(['api', 'apps']));
    expect(document.querySelector('[data-folder-link]')).toBeNull();
    type('/work/sh');
    fireEvent.keyDown(field(), { key: 'Tab' });
    expect(rig.value.path).toBe('/work/shared/');
  });

  it('lists a folder on a host other than the project folder’s, through the same call', async () => {
    api.folders.check.mockResolvedValue({ ok: true, git: null });
    render(<Rig initial={{ hostId: 'host-2', path: '/srv' }} hosts={[LOCAL, BUILD]} />);
    type('/srv/ap');
    await screen.findByRole('option', { name: 'api/' });
    expect(api.folders.list).toHaveBeenCalledWith({ hostId: 'host-2', path: '/srv', prefix: '' });
    await waitFor(() => expect(api.folders.check).toHaveBeenLastCalledWith({ projectId: 'p1', hostId: 'host-2', path: '/srv/ap' }));
    expect(screen.getByRole('button', { name: 'Browse…' })).toBeEnabled();
  });

  it('one listing serves every name typed in that folder', async () => {
    render(<Rig initial={{ hostId: 'local', path: '/work' }} />);
    type('/work/a');
    await screen.findByRole('option', { name: 'api/' });
    type('/work/w');
    await waitFor(() => expect(options()).toEqual(['web']));
    expect(api.folders.list).toHaveBeenCalledTimes(1);
    // Into a folder and back out: the whole listing of `/work` is kept, so it is not asked for again.
    type('/work/api/');
    await waitFor(() => expect(api.folders.list).toHaveBeenCalledTimes(2));
    expect(api.folders.list).toHaveBeenLastCalledWith({ hostId: 'local', path: '/work/api', prefix: '' });
    fireEvent.keyDown(field(), { key: 'ArrowUp', altKey: true });
    expect(rig.value.path).toBe('/work/');
    await waitFor(() => expect(options()).toEqual(['api', 'web', 'apps', 'shared']));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(api.folders.list).toHaveBeenCalledTimes(2);
  });

  it('a listing that was cut short says so, and is asked again narrowed by the name being typed', async () => {
    const many = Array.from({ length: 500 }, (_v, i) => `d${String(i).padStart(3, '0')}`);
    api.folders.list.mockImplementation(async (req: { prefix?: string }) =>
      req.prefix ? listed(['zeta', 'zebra'].filter((n) => n.includes(req.prefix!))) : listed(many, 'entries'),
    );
    render(<Rig initial={{ hostId: 'local', path: '/big' }} />);
    type('/big/');
    await screen.findByRole('option', { name: 'd000/' });
    expect(document.querySelector('[data-folder-list-cut]')).toHaveTextContent('More folders are here than are listed');
    // `zeta` is past the cap: typing asks main for the names that hold what is typed.
    type('/big/ze');
    await screen.findByRole('option', { name: 'zeta/' });
    expect(api.folders.list).toHaveBeenLastCalledWith({ hostId: 'local', path: '/big', prefix: 'ze' });
    expect(options()).toEqual(['zeta', 'zebra']);
    // The narrowed listing is whole: it no longer says it was cut short.
    expect(document.querySelector('[data-folder-list-cut]')).toBeNull();
  });

  it('a listing cut short by the time limit says the host answered slowly, also when it holds no folder', async () => {
    api.folders.list.mockResolvedValue(listed([], 'time'));
    render(<Rig initial={{ hostId: 'host-2', path: '/slow' }} hosts={[LOCAL, BUILD]} />);
    type('/slow/');
    await waitFor(() => expect(document.querySelector('[data-folder-list-note]')).toHaveTextContent('build-box answered slowly'));
    expect(options()).toEqual([]);
    expect(field()).not.toBeDisabled();
  });

  it('Tab completes the highlighted folder while the list is open, and what is inside it is listed next', async () => {
    render(<Rig initial={{ hostId: 'local', path: '/work' }} />);
    type('/work/a');
    await screen.findByRole('option', { name: 'api/' });
    fireEvent.keyDown(field(), { key: 'ArrowDown' });
    expect(screen.getByRole('option', { name: 'apps/' })).toHaveAttribute('aria-selected', 'true');
    const moved = fireEvent.keyDown(field(), { key: 'Tab' });
    expect(moved).toBe(false); // the key was taken: focus stays in the field
    expect(rig.value.path).toBe('/work/apps/');
    await waitFor(() => expect(api.folders.list).toHaveBeenCalledWith({ hostId: 'local', path: '/work/apps', prefix: '' }));
    expect(rig.submit).not.toHaveBeenCalled();
  });

  it('Esc closes the list first, and Tab then moves focus as in any dialog', async () => {
    render(<Rig initial={{ hostId: 'local', path: '/work' }} />);
    type('/work/a');
    await screen.findByRole('option', { name: 'api/' });
    expect(rig.listOpen.current).toBe(true);
    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(screen.queryAllByRole('option')).toEqual([]);
    expect(field()).toHaveAttribute('aria-expanded', 'false');
    expect(rig.listOpen.current).toBe(false);
    const moved = fireEvent.keyDown(field(), { key: 'Tab' });
    expect(moved).toBe(true); // not taken: the browser moves focus
    expect(rig.value.path).toBe('/work/a');
    // Shift+Tab never completes, list open or not.
    type('/work/ap');
    await screen.findByRole('option', { name: 'api/' });
    expect(fireEvent.keyDown(field(), { key: 'Tab', shiftKey: true })).toBe(true);
    expect(rig.value.path).toBe('/work/ap');
  });

  it("Enter is the dialog's action unless a folder was chosen with the arrows", async () => {
    render(<Rig initial={{ hostId: 'local', path: '/work' }} />);
    type('/work/a');
    await screen.findByRole('option', { name: 'api/' });
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(rig.submit).toHaveBeenCalledTimes(1);
    expect(rig.value.path).toBe('/work/a');
    type('/work/ap');
    await screen.findByRole('option', { name: 'api/' });
    fireEvent.keyDown(field(), { key: 'ArrowDown' });
    fireEvent.keyDown(field(), { key: 'ArrowUp' });
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(rig.value.path).toBe('/work/api/');
    expect(rig.submit).toHaveBeenCalledTimes(1);
  });

  it('Alt+Up goes to the parent folder, and a click on a folder completes it', async () => {
    render(<Rig initial={{ hostId: 'local', path: '/work/api/src' }} />);
    fireEvent.keyDown(field(), { key: 'ArrowUp', altKey: true });
    expect(rig.value.path).toBe('/work/api/');
    type('/work/');
    fireEvent.click(await screen.findByRole('option', { name: 'web/' }));
    expect(rig.value.path).toBe('/work/web/');
  });

  it('Browse opens the tree of that host, and a folder picked there only fills the field', async () => {
    render(<Rig initial={{ hostId: 'local', path: '/work' }} />);
    expect(document.querySelector('[data-directory-tree]')).toBeNull();
    const browse = screen.getByRole('button', { name: 'Browse…' });
    fireEvent.click(browse);
    expect(browse).toHaveAttribute('aria-expanded', 'true');
    // The tree lists from `/` through the same host-addressed call as completion.
    await waitFor(() => expect(api.folders.list).toHaveBeenCalledWith({ hostId: 'local', path: '/' }));
    fireEvent.click(await waitFor(() => document.querySelector('[data-directory-node="/web"]') as HTMLElement));
    expect(rig.value).toEqual({ hostId: 'local', path: '/web' });
    expect(rig.submit).not.toHaveBeenCalled();
    fireEvent.click(browse);
    expect(document.querySelector('[data-directory-tree]')).toBeNull();
  });

  it('a folder that cannot be listed completes nothing', async () => {
    api.folders.list.mockResolvedValue({ ok: false, reason: 'unreadable', message: 'That folder cannot be read on This computer.' });
    render(<Rig initial={{ hostId: 'local', path: '/' }} />);
    type('/root/a');
    await waitFor(() => expect(api.folders.list).toHaveBeenCalled());
    expect(options()).toEqual([]);
    expect(rig.listOpen.current).toBe(false);
    // The check under the field says why; the list adds no second line for a folder that is not there or not readable.
    expect(document.querySelector('[data-folder-list-note]')).toBeNull();
    // A call that fails completes nothing either.
    api.folders.list.mockRejectedValue(new Error('ipc closed'));
    type('/other/a');
    await waitFor(() => expect(api.folders.list).toHaveBeenCalledTimes(2));
    expect(options()).toEqual([]);
  });
});

describe('a host that cannot be asked now', () => {
  it('not connected: nothing more is listed or browsed there, the path is typed, and the line says the folder is checked when the window opens', async () => {
    const message = 'Not connected to build-box: the folder is checked when the window opens.';
    api.folders.check.mockResolvedValue({ ok: false, reason: 'not-connected', message });
    api.folders.list.mockResolvedValue({ ok: false, reason: 'not-connected', message: 'Not connected to build-box: its folders cannot be listed. Type the path.' });
    render(<Rig initial={{ hostId: 'host-2', path: '/srv' }} hosts={[LOCAL, BUILD]} />);
    await waitFor(() => expect(rig.check).toEqual({ state: 'deferred', reason: 'not-connected', message }));
    expect(checkLine()).toHaveTextContent(message);
    expect(folderUsable(rig.check)).toBe(true);
    const browse = screen.getByRole('button', { name: 'Browse…' });
    expect(browse).toBeDisabled();
    expect(browse).toHaveAttribute('title', expect.stringContaining('build-box'));
    // Main said the host cannot be listed: typing asks for no listing, and the arrows are the caret's.
    api.folders.list.mockClear();
    type('/srv/ap');
    fireEvent.keyDown(field(), { key: 'ArrowDown' });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(api.folders.list).not.toHaveBeenCalled();
    expect(options()).toEqual([]);
    // It stays so while the next check is on its way (no flicker of Browse per keystroke).
    expect(browse).toBeDisabled();
  });

  it('an older helper: the same fallback, and the line says that the helper is older', async () => {
    const message = 'build-box runs an older helper that cannot check folders: the folder is checked when the window opens.';
    api.folders.check.mockResolvedValue({ ok: false, reason: 'unsupported', message });
    render(<Rig initial={{ hostId: 'host-2', path: '/srv' }} hosts={[LOCAL, BUILD]} />);
    await waitFor(() => expect(checkLine()).toHaveTextContent('runs an older helper'));
    expect(rig.check).toMatchObject({ state: 'deferred', reason: 'unsupported' });
    expect(folderUsable(rig.check)).toBe(true);
    expect(screen.getByRole('button', { name: 'Browse…' })).toBeDisabled();
    expect(field()).not.toBeDisabled();
  });

  it("the list's own refusal is said when the check has not said it yet", async () => {
    api.folders.check.mockImplementation(() => new Promise(() => undefined));
    api.folders.list.mockResolvedValue({ ok: false, reason: 'unsupported', message: 'build-box runs an older helper that cannot list folders. Type the path.' });
    render(<Rig initial={{ hostId: 'host-2', path: '/srv' }} hosts={[LOCAL, BUILD]} />);
    type('/srv/a');
    await waitFor(() => expect(document.querySelector('[data-folder-list-note]')).toHaveTextContent('older helper that cannot list folders'));
    expect(options()).toEqual([]);
  });

  it('a host that answered slowly or whose check failed is still listed: only the check is deferred', async () => {
    api.folders.check.mockResolvedValue({ ok: false, reason: 'timeout', message: 'build-box did not answer in time: the folder is checked when the window opens.' });
    render(<Rig initial={{ hostId: 'host-2', path: '/srv' }} hosts={[LOCAL, BUILD]} />);
    await waitFor(() => expect(rig.check).toMatchObject({ state: 'deferred', reason: 'timeout' }));
    expect(folderUsable(rig.check)).toBe(true);
    expect(screen.getByRole('button', { name: 'Browse…' })).toBeEnabled();
    type('/srv/ap');
    await screen.findByRole('option', { name: 'api/' });
  });

  it('a host that connects is listed again: the verdict is that of the last answer about it', async () => {
    api.folders.check.mockResolvedValueOnce({ ok: false, reason: 'not-connected', message: 'Not connected to build-box: the folder is checked when the window opens.' });
    render(<Rig initial={{ hostId: 'host-2', path: '/srv' }} hosts={[LOCAL, BUILD]} />);
    const browse = screen.getByRole('button', { name: 'Browse…' });
    await waitFor(() => expect(browse).toBeDisabled());
    type('/srv/ap');
    await waitFor(() => expect(rig.check?.state).toBe('ok'));
    expect(browse).toBeEnabled();
    type('/srv/a');
    await screen.findByRole('option', { name: 'api/' });
  });

  it('a host that is not known here is asked nothing', async () => {
    render(<Rig initial={{ hostId: '', path: '/srv' }} />);
    await waitFor(() => expect(rig.check).toEqual({ state: 'deferred', reason: 'no-host', message: 'This folder is checked on that host when the tab opens.' }));
    type('/srv/ap');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(api.folders.check).not.toHaveBeenCalled();
    expect(api.folders.list).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Browse…' })).toBeDisabled();
  });
});

describe('the host', () => {
  it('with one host the host is stated and there is nothing to choose; with several it is a choice', () => {
    const one = render(<Rig initial={{ hostId: 'local', path: '/work' }} />);
    expect(document.querySelector('[data-host-fixed]')).toHaveTextContent('This computer');
    expect(screen.queryByRole('combobox', { name: 'Host' })).toBeNull();
    one.unmount();
    render(<Rig initial={{ hostId: 'local', path: '/work' }} hosts={[LOCAL, BUILD]} />);
    expect(document.querySelector('[data-host-fixed]')).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Host' })).toHaveTextContent('This computer');
  });
});

describe('quick picks', () => {
  it("offer this tab's folder, the project's folders and recent folders of the chosen host, each once", async () => {
    api.folders.recent.mockResolvedValue(['/work/api', '/work/tools', '/old/one']);
    render(
      <Rig
        initial={{ hostId: 'local', path: '/work' }}
        tabFolder={{ hostId: 'local', path: '/work/api/' }}
        projectFolders={[
          { hostId: 'local', path: '/work/api' },
          { hostId: 'local', path: '/work/web' },
          { hostId: 'host-2', path: '/srv/app' },
        ]}
      />,
    );
    await waitFor(() => expect(document.querySelectorAll('[data-quick-pick="recent"]')).toHaveLength(2));
    expect(api.folders.recent).toHaveBeenCalledWith('local');
    const picks = [...document.querySelectorAll('[data-quick-pick]')].map((b) => `${b.getAttribute('data-quick-pick')}:${b.textContent}`);
    expect(picks).toEqual(['tab:This tab', 'project:web', 'recent:tools', 'recent:one']);
  });

  it('only fill the field: nothing is started, and the keyboard goes to the field', async () => {
    render(<Rig initial={{ hostId: 'local', path: '/work' }} projectFolders={[{ hostId: 'local', path: '/work/web' }]} />);
    const pick = await screen.findByRole('button', { name: 'web' });
    fireEvent.click(pick);
    expect(rig.value).toEqual({ hostId: 'local', path: '/work/web' });
    expect(rig.submit).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field());
    expect(rig.listOpen.current).toBe(false);
  });

  it('a recent folder that cannot be read offers none', async () => {
    api.folders.recent.mockRejectedValue(new Error('gone'));
    render(<Rig initial={{ hostId: 'local', path: '/work' }} tabFolder={{ hostId: 'local', path: '/work' }} />);
    await waitFor(() => expect(api.folders.recent).toHaveBeenCalled());
    expect([...document.querySelectorAll('[data-quick-pick]')].map((b) => b.getAttribute('data-quick-pick'))).toEqual(['tab']);
  });
});

describe('the check under the field', () => {
  it('asks main about the folder and says what it found, with the git branch', async () => {
    render(<Rig initial={{ hostId: 'local', path: '/work/api' }} />);
    expect(checkLine()).toHaveTextContent('Checking the folder…');
    await waitFor(() => expect(checkLine()).toHaveTextContent('✓ Folder found · git branch main'));
    expect(api.folders.check).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', path: '/work/api' });
    expect(checkLine()).toHaveAttribute('data-folder-check', 'ok');
    expect(field()).toHaveAttribute('aria-describedby', checkLine().id);
    expect(field()).not.toHaveAttribute('aria-invalid');
    expect(folderUsable(rig.check)).toBe(true);
  });

  it('a folder main refuses is marked on the field in words, and cannot be used', async () => {
    api.folders.check.mockResolvedValue({ ok: false, reason: 'missing', message: 'No such folder on This computer.' });
    render(<Rig initial={{ hostId: 'local', path: '/work/gone' }} />);
    await waitFor(() => expect(checkLine()).toHaveTextContent('! No such folder on This computer.'));
    expect(field()).toHaveAttribute('aria-invalid', 'true');
    expect(folderUsable(rig.check)).toBe(false);
  });

  it('a path whose shape main would refuse is refused with no call', async () => {
    render(<Rig initial={{ hostId: 'local', path: 'work/api' }} />);
    await waitFor(() => expect(checkLine()).toHaveTextContent('! Type an absolute path'));
    type('');
    await waitFor(() => expect(checkLine()).toHaveTextContent('! Type a folder.'));
    expect(api.folders.check).not.toHaveBeenCalled();
  });

  it("main's own deferral (not connected) lets the create be asked for; a check that fails does not", async () => {
    api.folders.check.mockResolvedValueOnce({ ok: false, reason: 'not-connected', message: 'Not connected to This computer: the folder is checked when the window opens.' });
    render(<Rig initial={{ hostId: 'local', path: '/work/api' }} />);
    await waitFor(() => expect(rig.check?.state).toBe('deferred'));
    expect(folderUsable(rig.check)).toBe(true);
    api.folders.check.mockRejectedValueOnce(new Error('ipc closed'));
    type('/work/web');
    await waitFor(() => expect(rig.check?.state).toBe('refused'));
    expect(checkLine()).toHaveTextContent('The folder could not be checked');
    expect(folderUsable(rig.check)).toBe(false);
  });

  it('an answer for an earlier path is never read as the current one', async () => {
    let answerFirst: (v: unknown) => void = () => undefined;
    api.folders.check.mockImplementationOnce(() => new Promise((resolve) => (answerFirst = resolve)));
    render(<Rig initial={{ hostId: 'local', path: '/work/api' }} />);
    await waitFor(() => expect(api.folders.check).toHaveBeenCalledTimes(1));
    type('/work/gone');
    expect(rig.check).toEqual({ state: 'checking' });
    await act(async () => {
      answerFirst({ ok: true, git: null });
      await Promise.resolve();
    });
    // The late answer was for `/work/api`: the new path is still being checked.
    expect(rig.check).toEqual({ state: 'checking' });
    expect(folderUsable(rig.check)).toBe(false);
    await waitFor(() => expect(rig.check?.state).toBe('ok'));
    expect(api.folders.check).toHaveBeenLastCalledWith({ projectId: 'p1', hostId: 'local', path: '/work/gone' });
  });

  it('a path just typed is being checked from the keystroke on: the answer for the folder before it is not shown', async () => {
    render(<Rig initial={{ hostId: 'local', path: '/work/api' }} />);
    await waitFor(() => expect(rig.check?.state).toBe('ok'));
    api.folders.check.mockImplementationOnce(() => new Promise(() => undefined));
    type('/work/gone');
    // In the same render as the keystroke: `/work/api` was found, `/work/gone` is not known yet.
    expect(rig.check).toEqual({ state: 'checking' });
    expect(folderUsable(rig.check)).toBe(false);
    expect(checkLine()).toHaveTextContent('Checking the folder…');
  });

  it('nothing is asked while the dialog is closed', async () => {
    render(<Rig initial={{ hostId: 'local', path: '/work/api' }} active={false} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(api.folders.check).not.toHaveBeenCalled();
    expect(rig.check).toBeNull();
    expect(folderUsable(null)).toBe(false);
  });

  it('reads in words, never by colour alone', () => {
    expect(folderCheckText(null)).toBe('');
    expect(folderCheckText({ state: 'checking' })).toBe('Checking the folder…');
    expect(folderCheckText({ state: 'ok', git: null })).toBe('✓ Folder found · not a git repository');
    expect(folderCheckText({ state: 'ok', git: { branch: null } })).toBe('✓ Folder found · git branch (detached)');
    // Git could not say in time: the line claims nothing about a repository.
    expect(folderCheckText({ state: 'ok', git: 'unknown' })).toBe('✓ Folder found');
    expect(folderCheckText({ state: 'refused', message: 'No such folder.' })).toBe('! No such folder.');
    expect(folderCheckText({ state: 'deferred', reason: 'not-connected', message: 'Checked later.' })).toBe('Checked later.');
  });
});
