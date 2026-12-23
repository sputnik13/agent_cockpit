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
    fireEvent.change(screen.getByRole('textbox', { name: 'Repository path' }), { target: { value: '/srv/repo' } });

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

  it('the Edit dialog names the project and its connection, never "remote project", and says only it changes', () => {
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
    const dialog = screen.getByRole('dialog', { name: 'Edit the connection of api' });
    expect(dialog).toHaveAccessibleDescription(/Only this project changes/);
    expect(dialog.textContent ?? '').not.toMatch(/remote project/i);
    expect(screen.getByRole('textbox', { name: 'Host' })).toHaveValue('box');
  });
});
