// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { AgentSessionInfo } from '@shared/agent/types';
import { AGY_CONSENT_TEXT } from '@shared/agent/agy';
import { AGY_LIST_CAVEAT, AGY_NO_SESSION_ACTIONS } from '@shared/agent/sessionActions';

const api = vi.hoisted(() => {
  const fake = {
    provider: { listDir: vi.fn().mockResolvedValue([]) },
    agent: {
      availability: vi.fn(),
      listSessions: vi.fn(),
      chooseDir: vi.fn(),
      start: vi.fn(),
      consentCheck: vi.fn(),
      consentRecord: vi.fn(),
      sessionAction: vi.fn(),
    },
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import { useProjectsStore } from '../providerClient';
import { AgentLauncher } from './AgentLauncher';

const NOW = Date.now();
const OLD: AgentSessionInfo = { id: 'sess-old-0001', title: 'Fix the parser', updatedAt: NOW - 3 * 3_600_000, branch: 'main' };
const MINE: AgentSessionInfo = { id: 'sess-mine-0002', title: 'Add resume', updatedAt: NOW - 2 * 86_400_000, fromCockpit: true };
const LIVE: AgentSessionInfo = { id: 'sess-live-0003', title: 'Open in a terminal', updatedAt: NOW - 30_000 };

const created = vi.fn();

function open(): void {
  render(<AgentLauncher projectId="p1" onCreated={created} />);
  fireEvent.click(screen.getByRole('button', { name: 'Agent (experimental)' }));
}

beforeEach(() => {
  useProjectsStore.setState({
    projects: [{ id: 'p1', name: 'p', connection: { kind: 'local', rootPath: '/repo' } }] as never,
  });
  api.agent.availability.mockResolvedValue({ claude: { available: true }, codex: { available: true } });
  api.agent.listSessions.mockResolvedValue([OLD, MINE, LIVE]);
  api.agent.start.mockResolvedValue('agent-new');
  api.agent.consentCheck.mockResolvedValue({ consented: true, path: '/repo' });
  api.agent.consentRecord.mockResolvedValue('/repo');
  api.agent.sessionAction.mockResolvedValue({ cancelled: false });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AgentLauncher resume', () => {
  it('lists earlier sessions of the chosen harness for the directory, with their origin', async () => {
    open();
    await screen.findByText('Fix the parser');
    expect(api.agent.listSessions).toHaveBeenCalledWith('p1', 'claude', '/repo');
    const mine = document.querySelector(`[data-agent-session="${MINE.id}"]`)!;
    expect(mine).toHaveTextContent('cockpit');
    expect(document.querySelector(`[data-agent-session="${OLD.id}"]`)).toHaveTextContent('main');
    expect(document.querySelector(`[data-agent-session="${OLD.id}"]`)).not.toHaveTextContent('cockpit');
    // New session stays the default.
    expect(screen.getByRole('radio', { name: 'New session' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Start' })).toBeEnabled();
  });

  it('resumes the chosen session in the chosen directory, in a new tab named after it', async () => {
    open();
    await screen.findByText('Fix the parser');
    fireEvent.click(screen.getByRole('radio', { name: /Fix the parser/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(created).toHaveBeenCalledWith('agent-new', 'Fix the parser', 'claude', '/repo'));
    expect(api.agent.start).toHaveBeenCalledWith({
      projectId: 'p1',
      cwd: '/repo',
      harness: 'claude',
      resume: OLD.id,
      title: 'Fix the parser',
    });
  });

  it('starts a new session with no resume id by default', async () => {
    open();
    await screen.findByText('Fix the parser');
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(created).toHaveBeenCalledWith('agent-new', 'Claude', 'claude', '/repo'));
    expect(api.agent.start).toHaveBeenCalledWith({ projectId: 'p1', cwd: '/repo', harness: 'claude', title: 'Claude' });
  });

  it('keeps the dialog open with the reason when the start fails', async () => {
    api.agent.start.mockRejectedValue(new Error('not a directory: /repo'));
    open();
    await screen.findByText('Fix the parser');
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await screen.findByText('not a directory: /repo');
    expect(created).not.toHaveBeenCalled();
  });

  it('still starts a new session when the listing fails', async () => {
    api.agent.listSessions.mockRejectedValue(new Error('no'));
    open();
    await screen.findByText('No earlier sessions in this directory.');
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(created).toHaveBeenCalled());
  });

  it('warns about a session that was active a moment ago', async () => {
    open();
    await screen.findByText('Open in a terminal');
    fireEvent.click(screen.getByRole('radio', { name: /Open in a terminal/ }));
    expect(screen.getByText(/still open in a terminal/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: /Fix the parser/ }));
    expect(screen.queryByText(/still open in a terminal/)).toBeNull();
  });

  it('asks again for the other harness and drops the chosen session', async () => {
    open();
    await screen.findByText('Fix the parser');
    fireEvent.click(screen.getByRole('radio', { name: /Fix the parser/ }));
    api.agent.listSessions.mockResolvedValue([]);
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    await screen.findByText('No earlier sessions in this directory.');
    expect(api.agent.listSessions).toHaveBeenLastCalledWith('p1', 'codex', '/repo');
    expect(screen.getByRole('button', { name: 'Start' })).toBeEnabled();
  });
});

describe('AgentLauncher consent (UT4, UT5)', () => {
  it('skips the disclosure in a consented directory and records nothing', async () => {
    open();
    await screen.findByText('Fix the parser');
    await waitFor(() => expect(api.agent.consentCheck).toHaveBeenCalledWith('claude', '/repo', 'p1'));
    expect(document.querySelector('[data-consent-disclosure]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(api.agent.start).toHaveBeenCalled());
    expect(api.agent.consentRecord).not.toHaveBeenCalled();
  });

  it('shows the disclosure for a directory without a record, and Start records it before starting', async () => {
    api.agent.consentCheck.mockResolvedValue({ consented: false, path: '/repo' });
    const order: string[] = [];
    api.agent.consentRecord.mockImplementation(async () => void order.push('record'));
    api.agent.start.mockImplementation(async () => {
      order.push('start');
      return 'agent-new';
    });
    open();
    await screen.findByText('Fix the parser');
    expect(document.querySelector('[data-consent-disclosure]')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(created).toHaveBeenCalled());
    expect(api.agent.consentRecord).toHaveBeenCalledWith('claude', '/repo', 'p1');
    expect(order).toEqual(['record', 'start']);
  });

  it('asks again for another directory and for the other harness', async () => {
    api.agent.consentCheck.mockImplementation(async (_h: string, dir: string) => ({
      consented: dir === '/repo',
      path: dir,
    }));
    open();
    await screen.findByText('Fix the parser');
    await waitFor(() => expect(document.querySelector('[data-consent-disclosure]')).toBeNull());
    fireEvent.change(document.getElementById('agent-dir')!, { target: { value: '/repo/sub' } });
    await waitFor(() => expect(api.agent.consentCheck).toHaveBeenCalledWith('claude', '/repo/sub', 'p1'));
    expect(document.querySelector('[data-consent-disclosure]')).not.toBeNull();
    // A different agent in the consented directory is its own question.
    fireEvent.change(document.getElementById('agent-dir')!, { target: { value: '/repo' } });
    await waitFor(() => expect(document.querySelector('[data-consent-disclosure]')).toBeNull());
    api.agent.consentCheck.mockImplementation(async (h: string, dir: string) => ({
      consented: h === 'claude' && dir === '/repo',
      path: dir,
    }));
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    await waitFor(() => expect(api.agent.consentCheck).toHaveBeenCalledWith('codex', '/repo', 'p1'));
    await waitFor(() => expect(document.querySelector('[data-consent-disclosure]')).not.toBeNull());
  });

  it('starts nothing when recording the approval fails', async () => {
    api.agent.consentCheck.mockResolvedValue({ consented: false, path: null });
    api.agent.consentRecord.mockRejectedValue(new Error('not a directory: /repo'));
    open();
    await screen.findByText('Fix the parser');
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(await screen.findByText(/not a directory/)).toBeInTheDocument();
    expect(api.agent.start).not.toHaveBeenCalled();
  });

  it('never uses the answer for an earlier directory: Start right after a change records first', async () => {
    api.agent.consentCheck.mockImplementation(async (_h: string, dir: string) => ({
      consented: dir === '/repo',
      path: dir,
    }));
    open();
    await screen.findByText('Fix the parser');
    await waitFor(() => expect(api.agent.consentCheck).toHaveBeenCalledWith('claude', '/repo', 'p1'));
    await waitFor(() => expect(document.querySelector('[data-consent-disclosure]')).toBeNull());
    // The new directory's check has not even been issued yet when Start is pressed.
    fireEvent.change(document.getElementById('agent-dir')!, { target: { value: '/other' } });
    expect(document.querySelector('[data-consent-disclosure]')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(api.agent.start).toHaveBeenCalled());
    expect(api.agent.consentRecord).toHaveBeenCalledWith('claude', '/other', 'p1');
  });

  it('turns main\'s consent-required refusal into the disclosure again, with the reason', async () => {
    api.agent.consentRecord.mockResolvedValue('/repo');
    api.agent.start.mockRejectedValue(new Error('agent-consent-required: Claude is not approved to run in /repo'));
    open();
    await screen.findByText('Fix the parser');
    await waitFor(() => expect(document.querySelector('[data-consent-disclosure]')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(await screen.findByText(/not approved to run/)).toBeInTheDocument();
    expect(document.querySelector('[data-consent-disclosure]')).not.toBeNull();
    expect(created).not.toHaveBeenCalled();
  });
});

describe('AgentLauncher: the session picker’s terminal path (HT-C1)', () => {
  const openWith = (onOpenInTerminal?: (...a: never[]) => Promise<void>, shown: Record<string, string> = {}): void => {
    render(
      <AgentLauncher
        projectId="p1"
        onCreated={created}
        shownSessions={shown}
        {...(onOpenInTerminal ? { onOpenInTerminal: onOpenInTerminal as never } : {})}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Agent (experimental)' }));
  };

  it('offers no terminal path where the backend cannot run a harness window', async () => {
    openWith();
    await screen.findByText('Fix the parser');
    expect(screen.queryByRole('button', { name: 'Open in terminal' })).toBeNull();
  });

  it('opens the chosen earlier session in a terminal instead of starting a native host', async () => {
    const onOpen = vi.fn().mockResolvedValue(undefined);
    openWith(onOpen);
    await screen.findByText('Fix the parser');
    fireEvent.click(screen.getByRole('radio', { name: /Fix the parser/ }));
    await waitFor(() => expect(api.agent.consentCheck).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Open in terminal' }));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('claude', '/repo', OLD.id, OLD.title));
    expect(api.agent.start).not.toHaveBeenCalled();
  });

  it('records the approval first for a directory that has none, as Start does', async () => {
    api.agent.consentCheck.mockResolvedValue({ consented: false, path: '/repo' });
    const onOpen = vi.fn().mockResolvedValue(undefined);
    openWith(onOpen);
    await screen.findByText('Fix the parser');
    await waitFor(() => expect(api.agent.consentCheck).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Open in terminal' }));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('claude', '/repo', null, 'Claude'));
    expect(api.agent.consentRecord).toHaveBeenCalledWith('claude', '/repo', 'p1');
  });

  it('is disabled for a session already open in a native tab (one view at a time) and shows a refusal', async () => {
    const onOpen = vi.fn().mockRejectedValue(new Error('window.new refused'));
    openWith(onOpen, { [OLD.id]: 'a1' });
    await screen.findByText('Fix the parser');
    fireEvent.click(screen.getByRole('radio', { name: /Fix the parser/ }));
    expect(screen.getByRole('button', { name: 'Open in terminal' })).toBeDisabled();
    fireEvent.click(screen.getByRole('radio', { name: /Add resume/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Open in terminal' }));
    expect(await screen.findByText('window.new refused')).toBeInTheDocument();
  });
});

describe('AgentLauncher: Pi (PT24)', () => {
  beforeEach(() => {
    api.agent.availability.mockResolvedValue({ claude: { available: true }, codex: { available: true }, pi: { available: true } });
  });

  it('lists Pi and starts a new session with no level and no resume', async () => {
    open();
    await screen.findByText('Fix the parser');
    api.agent.listSessions.mockResolvedValue([]);
    fireEvent.click(screen.getByRole('radio', { name: 'Pi' }));
    await screen.findByText('No earlier sessions in this directory.');
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(created).toHaveBeenCalledWith('agent-new', 'Pi', 'pi', '/repo'));
    expect(api.agent.start).toHaveBeenCalledWith({ projectId: 'p1', cwd: '/repo', harness: 'pi', title: 'Pi' });
  });

  it("lists Pi's earlier sessions for an approved directory and resumes one by its id, with no archive", async () => {
    const PI: AgentSessionInfo = { id: '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000', title: 'Pi work', updatedAt: NOW - 3_600_000 };
    open();
    await screen.findByText('Fix the parser');
    api.agent.listSessions.mockResolvedValue([PI]);
    fireEvent.click(screen.getByRole('radio', { name: 'Pi' }));
    await screen.findByText('Pi work');
    expect(api.agent.listSessions).toHaveBeenCalledWith('p1', 'pi', '/repo');
    expect(screen.queryByRole('button', { name: 'Show archived' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: /Pi work/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() =>
      expect(api.agent.start).toHaveBeenCalledWith({ projectId: 'p1', cwd: '/repo', harness: 'pi', resume: PI.id, title: 'Pi work' }),
    );
  });

  it('reads no Pi session files for a directory not yet approved for Pi, and says so', async () => {
    open();
    await screen.findByText('Fix the parser');
    api.agent.consentCheck.mockResolvedValue({ consented: false, path: '/repo' });
    fireEvent.click(screen.getByRole('radio', { name: 'Pi' }));
    await screen.findByText(/Earlier Pi sessions are listed once this directory is approved for Pi/);
    await new Promise((r) => setTimeout(r, 400));
    expect(api.agent.listSessions).not.toHaveBeenCalledWith('p1', 'pi', expect.anything());
    expect(api.agent.listSessions).not.toHaveBeenCalledWith('p1', 'pi', expect.anything(), expect.anything());
  });

  it("explains Pi's approval in its own words: no asking, no sandbox, read-only in the picker", async () => {
    api.agent.consentCheck.mockResolvedValue({ consented: false, path: '/repo' });
    open();
    await screen.findByText('Fix the parser');
    fireEvent.click(screen.getByRole('radio', { name: 'Pi' }));
    const text = (await waitFor(() => document.querySelector('[data-consent-disclosure]')!)).textContent ?? '';
    expect(text).toContain('Pi does not ask before it uses a tool and has no sandbox');
    expect(text).toContain('read-only tools in its permission picker');
    expect(text).toContain('closing its tab ends it');
  });

  it('says why Pi cannot be chosen when it is missing or too old', async () => {
    api.agent.availability.mockResolvedValue({
      claude: { available: true },
      codex: { available: true },
      pi: { available: false, version: '1.9.0', reason: 'Pi 1.10.0 or newer is required' },
    });
    open();
    expect(await screen.findByText('(Pi 1.10.0 or newer is required)')).toBeInTheDocument();
  });
});

describe('AgentLauncher: Antigravity (P3)', () => {
  beforeEach(() => {
    api.agent.availability.mockResolvedValue({ claude: { available: true }, codex: { available: true }, pi: { available: true }, agy: { available: true } });
  });

  it('lists Antigravity and starts a new session with no terminal path and no level', async () => {
    const onOpen = vi.fn().mockResolvedValue(undefined);
    render(<AgentLauncher projectId="p1" onCreated={created} onOpenInTerminal={onOpen} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent (experimental)' }));
    await screen.findByText('Fix the parser');
    expect(screen.getByRole('button', { name: 'Open in terminal' })).toBeInTheDocument();
    api.agent.listSessions.mockResolvedValue([]);
    fireEvent.click(screen.getByRole('radio', { name: 'Antigravity' }));
    await screen.findByText('No earlier sessions in this directory.');
    expect(screen.queryByRole('button', { name: 'Open in terminal' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(created).toHaveBeenCalledWith('agent-new', 'Antigravity', 'agy', '/repo'));
    expect(api.agent.start).toHaveBeenCalledWith({ projectId: 'p1', cwd: '/repo', harness: 'agy', title: 'Antigravity' });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("lists agy's earlier sessions for an approved directory (wave A3) and resumes one by its id; no archive or delete, and says why", async () => {
    const AGY: AgentSessionInfo = { id: '0d1e2f3a-4b5c-4d6e-8f70-8192a3b4c5d6', title: 'agy work', updatedAt: NOW - 3_600_000 };
    open();
    await screen.findByText('Fix the parser');
    api.agent.listSessions.mockResolvedValue([AGY]);
    fireEvent.click(screen.getByRole('radio', { name: 'Antigravity' }));
    await screen.findByText('agy work');
    expect(api.agent.listSessions).toHaveBeenCalledWith('p1', 'agy', '/repo');
    expect(screen.queryByRole('button', { name: 'Show archived' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    const notes = document.querySelector('[data-agy-list-notes]')!;
    expect(notes).toHaveTextContent(AGY_LIST_CAVEAT);
    expect(notes).toHaveTextContent(AGY_NO_SESSION_ACTIONS);
    fireEvent.click(screen.getByRole('radio', { name: /agy work/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() =>
      expect(api.agent.start).toHaveBeenCalledWith({ projectId: 'p1', cwd: '/repo', harness: 'agy', resume: AGY.id, title: 'agy work' }),
    );
  });

  it('asks for no agy sessions for a directory not yet approved for Antigravity, and says so', async () => {
    open();
    await screen.findByText('Fix the parser');
    api.agent.consentCheck.mockResolvedValue({ consented: false, path: '/repo' });
    fireEvent.click(screen.getByRole('radio', { name: 'Antigravity' }));
    await screen.findByText(/Earlier Antigravity sessions are listed once this directory is approved for Antigravity/);
    await new Promise((r) => setTimeout(r, 400));
    expect(api.agent.listSessions).not.toHaveBeenCalledWith('p1', 'agy', expect.anything());
    expect(api.agent.listSessions).not.toHaveBeenCalledWith('p1', 'agy', expect.anything(), expect.anything());
    expect(document.querySelector('[data-agy-list-notes]')).toBeNull();
  });

  it("shows why agy's list could not be read (an older helper), never an empty list", async () => {
    open();
    await screen.findByText('Fix the parser');
    api.agent.listSessions.mockRejectedValue(new Error('This host\'s helper is older than this app and cannot list earlier Antigravity sessions.'));
    fireEvent.click(screen.getByRole('radio', { name: 'Antigravity' }));
    expect(await screen.findByText(/cannot list earlier Antigravity sessions/)).toBeInTheDocument();
    expect(screen.queryByText('No earlier sessions in this directory.')).toBeNull();
  });

  it("explains agy's approval in the proposal's words: full access, the directory's own settings load with no question", async () => {
    api.agent.consentCheck.mockResolvedValue({ consented: false, path: '/repo' });
    open();
    await screen.findByText('Fix the parser');
    fireEvent.click(screen.getByRole('radio', { name: 'Antigravity' }));
    const text = await waitFor(() => {
      const t = document.querySelector('[data-consent-disclosure]')?.textContent ?? '';
      expect(t).toContain('Antigravity');
      return t;
    });
    expect(text).toBe(AGY_CONSENT_TEXT);
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(api.agent.consentRecord).toHaveBeenCalledWith('agy', '/repo', 'p1'));
    await waitFor(() => expect(api.agent.start).toHaveBeenCalledWith(expect.objectContaining({ harness: 'agy' })));
  });

  it('says why Antigravity cannot be chosen when it is missing or too old', async () => {
    api.agent.availability.mockResolvedValue({
      claude: { available: true },
      codex: { available: true },
      agy: { available: false, version: '1.5.29', reason: 'Antigravity (agy) 1.5.30 or newer is required' },
    });
    open();
    expect(await screen.findByText('(Antigravity (agy) 1.5.30 or newer is required)')).toBeInTheDocument();
  });
});

describe('AgentLauncher: archive and delete earlier sessions (rank 9)', () => {
  const ARCH: AgentSessionInfo = { ...OLD, actions: ['archive', 'delete'] };
  const KEPT: AgentSessionInfo = { ...MINE, actions: ['archive', 'delete'] };
  const GONE: AgentSessionInfo = { id: 'sess-arch-0009', title: 'Archived one', updatedAt: NOW - 86_400_000, archived: true, actions: ['unarchive', 'delete'] };
  const openWith = (shown: Record<string, string> = {}, kind: 'local' | 'remote' = 'local'): void => {
    if (kind === 'remote') {
      useProjectsStore.setState({
        projects: [{ id: 'p1', name: 'p', connection: { kind: 'remote', host: 'h', remotePath: '/repo' } }] as never,
      });
    }
    render(<AgentLauncher projectId="p1" onCreated={created} shownSessions={shown} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent (experimental)' }));
  };
  const row = (id: string): HTMLElement => document.querySelector(`[data-agent-session="${id}"]`) as HTMLElement;
  const within = (id: string, name: string): HTMLElement | null =>
    Array.from(row(id).querySelectorAll('button')).find((b) => b.textContent === name) ?? null;

  beforeEach(() => {
    api.agent.listSessions.mockImplementation(async (_p: string, _h: string, _c: string, opts?: { archived?: boolean }) =>
      opts?.archived ? [GONE] : [ARCH, KEPT],
    );
  });

  it('archives at once and reads the list again, without choosing the row to resume', async () => {
    openWith();
    await screen.findByText('Fix the parser');
    fireEvent.click(within(ARCH.id, 'Archive')!);
    await waitFor(() =>
      expect(api.agent.sessionAction).toHaveBeenCalledWith({
        projectId: 'p1',
        harness: 'claude',
        cwd: '/repo',
        sessionId: ARCH.id,
        action: 'archive',
        archived: false,
      }),
    );
    await waitFor(() => expect(api.agent.listSessions).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('radio', { name: 'New session' })).toBeChecked();
  });

  it('sends a delete as its own request (main asks in its own dialog), and reads the list again only when it was done', async () => {
    api.agent.sessionAction.mockResolvedValueOnce({ cancelled: true });
    openWith();
    await screen.findByText('Fix the parser');
    fireEvent.click(within(ARCH.id, 'Delete…')!);
    await waitFor(() =>
      expect(api.agent.sessionAction).toHaveBeenCalledWith({
        projectId: 'p1',
        harness: 'claude',
        cwd: '/repo',
        sessionId: ARCH.id,
        action: 'delete',
        archived: false,
      }),
    );
    // Declined in main's dialog: nothing changed, the list is not read again.
    await new Promise((r) => setTimeout(r, 400));
    expect(api.agent.listSessions).toHaveBeenCalledTimes(1);
    fireEvent.click(within(ARCH.id, 'Delete…')!);
    await waitFor(() => expect(api.agent.listSessions).toHaveBeenCalledTimes(2));
    // One request per click, never an archive with it.
    expect(api.agent.sessionAction.mock.calls.map((c) => (c[0] as { action: string }).action)).toEqual(['delete', 'delete']);
  });

  it('holds Start, Resume and Open in terminal while an action runs', async () => {
    let finish: (v: { cancelled: boolean }) => void = () => undefined;
    api.agent.sessionAction.mockReturnValueOnce(new Promise((r) => (finish = r)));
    render(<AgentLauncher projectId="p1" onCreated={created} onOpenInTerminal={vi.fn() as never} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent (experimental)' }));
    await screen.findByText('Fix the parser');
    fireEvent.click(screen.getByRole('radio', { name: /Add resume/ }));
    fireEvent.click(within(ARCH.id, 'Archive')!);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Resume' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Open in terminal' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    // Enter in the directory field starts too: held as well.
    fireEvent.keyDown(screen.getByLabelText('Directory', { selector: 'input' }), { key: 'Enter' });
    expect(api.agent.start).not.toHaveBeenCalled();
    expect(api.agent.consentRecord).not.toHaveBeenCalled();
    finish({ cancelled: false });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start' })).toBeEnabled());
  });

  it('offers no action on a session a tab holds', async () => {
    openWith({ [ARCH.id]: 'a1' });
    await screen.findByText('Fix the parser');
    expect(within(ARCH.id, 'Archive')).toBeNull();
    expect(within(ARCH.id, 'Delete…')).toBeNull();
    expect(within(KEPT.id, 'Archive')).not.toBeNull();
  });

  it('says once why no row offers an action when main could not read what holds sessions', async () => {
    const why = 'the terminal multiplexer (cockpit-mux) running is older than this app';
    api.agent.listSessions.mockResolvedValue([
      { ...OLD, actionsUnavailable: why },
      { ...MINE, actionsUnavailable: why },
    ]);
    openWith();
    await screen.findByText('Fix the parser');
    const lines = document.querySelectorAll('[data-agent-actions-unavailable]');
    expect(lines).toHaveLength(1);
    expect(lines[0]!.textContent).toBe(`Archive and Delete are unavailable: ${why}`);
    expect(within(OLD.id, 'Archive')).toBeNull();
  });

  it('says nothing of the kind while main offers the actions', async () => {
    openWith();
    await screen.findByText('Fix the parser');
    expect(document.querySelector('[data-agent-actions-unavailable]')).toBeNull();
  });

  it('draws no button for a session main listed without actions (an older helper)', async () => {
    api.agent.listSessions.mockResolvedValue([OLD]);
    openWith();
    await screen.findByText('Fix the parser');
    expect(row(OLD.id).querySelectorAll('button')).toHaveLength(0);
  });

  it('shows the archived sessions apart, unarchives one, and offers no resume of an archived one', async () => {
    openWith();
    await screen.findByText('Fix the parser');
    fireEvent.click(screen.getByRole('button', { name: 'Show archived' }));
    await screen.findByText('Archived one');
    expect(api.agent.listSessions).toHaveBeenCalledWith('p1', 'claude', '/repo', { archived: true });
    expect(screen.queryByRole('radio', { name: /Archived one/ })).toBeNull();
    expect(within(GONE.id, 'Archive')).toBeNull();
    fireEvent.click(within(GONE.id, 'Unarchive')!);
    await waitFor(() =>
      expect(api.agent.sessionAction).toHaveBeenCalledWith(expect.objectContaining({ sessionId: GONE.id, action: 'unarchive', archived: true })),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Show sessions' }));
    await screen.findByText('Fix the parser');
  });

  it('shows the refusal of an action and of an archived listing an older helper cannot give', async () => {
    api.agent.sessionAction.mockRejectedValue(new Error('This session is open in a tab. Close the tab first.'));
    openWith();
    await screen.findByText('Fix the parser');
    fireEvent.click(within(ARCH.id, 'Archive')!);
    expect(await screen.findByText('This session is open in a tab. Close the tab first.')).toBeInTheDocument();
    api.agent.listSessions.mockRejectedValue(new Error("This host's helper is older than this app"));
    fireEvent.click(screen.getByRole('button', { name: 'Show archived' }));
    expect(await screen.findByText("This host's helper is older than this app")).toBeInTheDocument();
  });

  it('offers no Claude archive on a remote project, and a Codex one there', async () => {
    openWith({}, 'remote');
    await screen.findByText('Fix the parser');
    expect(screen.queryByRole('button', { name: 'Show archived' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    expect(await screen.findByRole('button', { name: 'Show archived' })).toBeInTheDocument();
  });
});
