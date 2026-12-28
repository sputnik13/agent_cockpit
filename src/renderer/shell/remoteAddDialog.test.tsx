// @vitest-environment jsdom
/**
 * The Add remote project dialog uses the shared field anatomy (docs/design/ui-ux-revamp.md, "Dialog anatomy"):
 * visible labels, help under each field, an error in place of the help, placeholders as examples only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.hoisted(() => {
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = { events: {} };
});

import { RemoteAddDialog } from './ProjectTabs';

afterEach(cleanup);

describe('RemoteAddDialog fields', () => {
  it('labels every field, checks the port inline and adds with the default port when it is empty', async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    render(<RemoteAddDialog open onOpenChange={() => {}} projects={[]} onAdd={onAdd} />);
    const host = screen.getByRole('textbox', { name: 'Host' });
    expect(host).toHaveFocus(); // the first field, not Close
    expect(host).toHaveAccessibleDescription('A host name, or an alias from your SSH config.');
    fireEvent.change(host, { target: { value: 'box' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'User' }), { target: { value: 'me' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Folder' }), { target: { value: '/srv/repo' } });

    const port = screen.getByRole('textbox', { name: /^Port/ });
    fireEvent.change(port, { target: { value: '70000' } });
    expect(port).toHaveAttribute('aria-invalid', 'true');
    expect(port).toHaveAccessibleDescription('Use a number, 1 to 65535.');
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();

    fireEvent.change(port, { target: { value: '' } });
    expect(port).not.toHaveAttribute('aria-invalid');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    });
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ host: 'box', user: 'me', port: 22, remotePath: '/srv/repo' }), expect.any(String));
  });

  it('the Edit dialog names the project and its project folder, never "remote project", and says only it changes and what a change does', () => {
    const project = {
      id: 'p1',
      label: 'api',
      connection: { kind: 'remote' as const, host: 'box', user: 'me', port: 22, remotePath: '/srv/api' },
    };
    render(
      <RemoteAddDialog
        open
        onOpenChange={() => {}}
        projects={[project]}
        editTarget={project as never}
        onAdd={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    const dialog = screen.getByRole('dialog', { name: 'Edit the project folder of api' });
    expect(dialog).toHaveAccessibleDescription(/Only this project changes/);
    expect(dialog).toHaveAccessibleDescription(/Changing it disconnects this project on every host it uses; what runs in its tabs keeps running on its host\./);
    expect(screen.getByRole('textbox', { name: 'Folder' })).toHaveValue('/srv/api');
    expect(dialog.textContent ?? '').not.toMatch(/remote project/i);
    expect(screen.getByRole('textbox', { name: 'Host' })).toHaveValue('box');
  });

  it('refuses a repository path that is not absolute inline, and adds once it is', async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    render(<RemoteAddDialog open onOpenChange={() => {}} projects={[]} onAdd={onAdd} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Host' }), { target: { value: 'box' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'User' }), { target: { value: 'me' } });
    const path = screen.getByRole('textbox', { name: 'Folder' });
    for (const relative of ['~/repo', 'repo', ' /srv/repo']) {
      fireEvent.change(path, { target: { value: relative } });
      expect(path, relative).toHaveAttribute('aria-invalid', 'true');
      expect(path).toHaveAccessibleDescription('Use the full path: it starts with /.');
      expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
    }
    fireEvent.change(path, { target: { value: '/srv/repo' } });
    expect(path).not.toHaveAttribute('aria-invalid');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    });
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ remotePath: '/srv/repo' }), expect.any(String));
  });

  it('the Edit dialog of a project stored with a relative path asks for the full path before it saves', () => {
    const project = {
      id: 'p1',
      label: 'api',
      connection: { kind: 'remote' as const, host: 'box', user: 'me', port: 22, remotePath: 'api' },
    };
    render(
      <RemoteAddDialog open onOpenChange={() => {}} projects={[project]} editTarget={project as never} onAdd={vi.fn()} />,
    );
    expect(screen.getByRole('textbox', { name: 'Folder' })).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('trims the host and user it adds and limits their length like the Hosts dialog', async () => {
    const onAdd = vi.fn().mockResolvedValue(undefined);
    render(<RemoteAddDialog open onOpenChange={() => {}} projects={[]} onAdd={onAdd} />);
    const host = screen.getByRole('textbox', { name: 'Host' });
    expect(host).toHaveAttribute('maxlength', '255');
    expect(screen.getByRole('textbox', { name: 'User' })).toHaveAttribute('maxlength', '256');
    fireEvent.change(host, { target: { value: '  box  ' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'User' }), { target: { value: ' me ' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Folder' }), { target: { value: '/srv/repo' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    });
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ host: 'box', user: 'me' }), expect.any(String));
  });
});
