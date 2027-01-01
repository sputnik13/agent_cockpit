// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { LaunchProfileSignIn } from './LaunchProfileSignIn';

const api = vi.hoisted(() => ({
  startProfileSignIn: vi.fn(), profileSignInStatus: vi.fn(), openProfileSignInPage: vi.fn(), cancelProfileSignIn: vi.fn(), submitProfileSignInCode: vi.fn(),
  sendProfileTerminalInput: vi.fn(),
}));
vi.mock('../providerClient', () => ({ agentCockpit: { agent: api } }));
vi.mock('./ProfileSignInTerminal', () => ({
  ProfileSignInTerminal: ({ send }: { send(input: { data: string }): void }) =>
    <button onClick={() => send({ data: '/login\r' })}>Type login in terminal</button>,
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const selection = { expected: { key: 'CONTENT', hostId: 'host-test', generation: 'generation', namespace: 'fixture' } };

it('opens the browser through main after a device code arrives and checks completion', async () => {
  api.startProfileSignIn.mockResolvedValue('attempt');
  api.profileSignInStatus.mockResolvedValueOnce({ state: 'pending', code: 'TEST-ONLY' }).mockResolvedValue({ state: 'complete' });
  api.openProfileSignInPage.mockResolvedValue(undefined);
  api.cancelProfileSignIn.mockResolvedValue(undefined);
  const onSignedIn = vi.fn();
  render(<LaunchProfileSignIn projectId="project" hostId="host-test" hostName="Build host" selection={selection} onSignedIn={onSignedIn} />);
  fireEvent.click(screen.getByRole('button', { name: 'Sign in with ChatGPT' }));
  expect(await screen.findByText('TEST-ONLY')).toBeInTheDocument();
  expect(api.startProfileSignIn).toHaveBeenCalledWith('project', 'host-test', selection, 'codex');
  fireEvent.click(screen.getByRole('button', { name: 'Open ChatGPT sign-in page' }));
  expect(api.openProfileSignInPage).toHaveBeenCalledWith('attempt');
  await waitFor(() => expect(onSignedIn).toHaveBeenCalledOnce(), { timeout: 2500 });
  expect(screen.queryByText('TEST-ONLY')).toBeNull();
  expect(api.cancelProfileSignIn).toHaveBeenCalledWith('attempt');
});

it('opens Claude in the browser and submits the pasted code to the selected host', async () => {
  api.startProfileSignIn.mockResolvedValue('attempt');
  api.profileSignInStatus.mockResolvedValueOnce({ state: 'awaiting-code' }).mockResolvedValue({ state: 'complete' });
  api.openProfileSignInPage.mockResolvedValue(undefined);
  api.cancelProfileSignIn.mockResolvedValue(undefined);
  api.submitProfileSignInCode.mockResolvedValue(undefined);
  const onSignedIn = vi.fn();
  render(<LaunchProfileSignIn harness="claude" projectId="project" hostId="host-test" hostName="Build host" selection={selection} onSignedIn={onSignedIn} />);
  fireEvent.click(screen.getByRole('button', { name: 'Sign in with Claude' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Open Claude sign-in page' }));
  expect(api.startProfileSignIn).toHaveBeenCalledWith('project', 'host-test', selection, 'claude');
  expect(api.openProfileSignInPage).toHaveBeenCalledWith('attempt');
  const field = screen.getByLabelText('One-time code from Claude');
  fireEvent.change(field, { target: { value: 'fixture#code' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(api.submitProfileSignInCode).toHaveBeenCalledExactlyOnceWith('attempt', 'fixture#code');
  expect(screen.queryByLabelText('One-time code from Claude')).toBeNull();
  await waitFor(() => expect(onSignedIn).toHaveBeenCalledOnce(), { timeout: 2500 });
});

it.each([
  ['claude', 'Claude', 'Claude'],
  ['codex', 'Codex', 'ChatGPT'],
  ['pi', 'Pi', 'ChatGPT'],
  ['agy', 'Antigravity', 'Google'],
  ['grok', 'Grok', 'Grok Build'],
] as const)('opens a separate sign-in dialog for %s in the selected profile', async (harness, label, provider) => {
  api.startProfileSignIn.mockResolvedValue('terminal-attempt');
  api.profileSignInStatus.mockResolvedValue({ state: 'terminal', chunks: [], canOpenBrowser: true });
  api.sendProfileTerminalInput.mockResolvedValue(undefined);
  api.openProfileSignInPage.mockResolvedValue(undefined);
  api.cancelProfileSignIn.mockResolvedValue(undefined);
  const onSignedIn = vi.fn();
  render(<LaunchProfileSignIn harness={harness} projectId="project" hostId="host-test" hostName="Build host" selection={selection} onSignedIn={onSignedIn} />);
  fireEvent.click(screen.getByRole('button', { name: 'Sign in in terminal' }));
  expect(api.startProfileSignIn).toHaveBeenCalledExactlyOnceWith('project', 'host-test', selection, harness, 'terminal');
  expect(await screen.findByRole('dialog', { name: label + ' sign-in terminal' })).toBeVisible();
  fireEvent.click(await screen.findByRole('button', { name: 'Type login in terminal' }));
  expect(api.sendProfileTerminalInput).toHaveBeenCalledWith('terminal-attempt', { data: '/login\r' });
  fireEvent.click(screen.getByRole('button', { name: 'Open ' + provider + ' sign-in page' }));
  expect(api.openProfileSignInPage).toHaveBeenCalledWith('terminal-attempt');
  api.profileSignInStatus.mockResolvedValue({ state: 'complete' });
  await waitFor(() => expect(onSignedIn).toHaveBeenCalledOnce());
  expect(screen.queryByRole('button', { name: 'Type login in terminal' })).toBeNull();
});

it('opens Grok Build in the browser and waits for its result without asking for a code', async () => {
  api.startProfileSignIn.mockResolvedValue('attempt');
  api.profileSignInStatus.mockResolvedValueOnce({ state: 'awaiting-browser' }).mockResolvedValue({ state: 'complete' });
  api.openProfileSignInPage.mockResolvedValue(undefined);
  api.cancelProfileSignIn.mockResolvedValue(undefined);
  const onSignedIn = vi.fn();
  render(<LaunchProfileSignIn harness="grok" projectId="project" hostId="host-test" hostName="Build host" selection={selection} onSignedIn={onSignedIn} />);
  fireEvent.click(screen.getByRole('button', { name: 'Sign in with Grok Build' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Open Grok Build sign-in page' }));
  expect(api.startProfileSignIn).toHaveBeenCalledWith('project', 'host-test', selection, 'grok');
  expect(api.openProfileSignInPage).toHaveBeenCalledWith('attempt');
  expect(screen.queryByLabelText('One-time code from Claude')).toBeNull();
  expect(api.submitProfileSignInCode).not.toHaveBeenCalled();
  await waitFor(() => expect(onSignedIn).toHaveBeenCalledOnce(), { timeout: 2500 });
});

it('cancels a request that finishes starting after its profile selection is gone', async () => {
  const start = Promise.withResolvers<string>();
  api.startProfileSignIn.mockReturnValue(start.promise);
  api.cancelProfileSignIn.mockResolvedValue(undefined);
  const dialog = render(<LaunchProfileSignIn projectId="project" hostName="This computer" selection={selection} onSignedIn={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Sign in with ChatGPT' }));
  dialog.unmount();
  start.resolve('stale-attempt');
  await waitFor(() => expect(api.cancelProfileSignIn).toHaveBeenCalledWith('stale-attempt'));
  expect(api.profileSignInStatus).not.toHaveBeenCalled();
});
