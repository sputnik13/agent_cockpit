// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { AgentSessionInfo } from '@shared/agent/types';
import { AGY_CONSENT_TEXT } from '@shared/agent/agy';
import { CURSOR_AGENT_NO_LIST, cursorAgentTerminalOnly } from '@shared/agent/grok';
import { LAUNCH_PROFILE_CHANGED } from '@shared/agent/launchProfiles';
import { AGY_LIST_CAVEAT, AGY_NO_SESSION_ACTIONS } from '@shared/agent/sessionActions';

const api = vi.hoisted(() => {
  const fake = {
    agent: {
      availability: vi.fn(),
      listSessions: vi.fn(),
      chooseDir: vi.fn(),
      startSession: vi.fn(),
      startChoices: vi.fn(),
      consentCheck: vi.fn(),
      consentRecord: vi.fn(),
      sessionAction: vi.fn(),
      installClaudeSdk: vi.fn(),
    },
    folders: { check: vi.fn(), recent: vi.fn(), list: vi.fn().mockResolvedValue({ ok: true, folders: [], truncated: null }) },
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import { useProjectsStore, usePresenceStore } from '../providerClient';
import { terminalScopeId } from '@shared/hostProject/scope';
import { localProject, seedProjects } from '../testing/locationFixtures';
import type { HostChoice } from '../folders/HostFolderControl';
import { AGENT_DIALOG_STORAGE_KEY, AgentLauncher, GROK_APPROVAL_LINE, GROK_APPROVAL_NOTE, GROK_TERMINAL_LINE } from './AgentLauncher';
import { installFakeLocalStorage } from '../testing/fakeLocalStorage';
import { useSettingsStore } from '../settings';
import { useToastStore } from '../ui/Toast';
import { DEFAULT_SETTINGS } from '@shared/settings';
import { ASK_PERMISSIONS } from '@shared/agent/permissions';

beforeAll(() => {
  // Radix Select in jsdom.
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  proto.scrollIntoView ??= () => {};
  proto.hasPointerCapture ??= () => false;
  proto.releasePointerCapture ??= () => {};
});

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
  api.agent.startSession.mockResolvedValue({ agentId: 'agent-new' });
  api.agent.startChoices.mockResolvedValue({ models: [], efforts: [] });
  // Main's check of the typed folder: there, readable, a git repository on `main`.
  api.folders.check.mockImplementation(async () => ({ ok: true, git: { branch: 'main' } }));
  api.folders.recent.mockResolvedValue([]);
  // jsdom here has no localStorage; the dialog remembers the harness used last there.
  installFakeLocalStorage();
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
    expect(api.agent.startSession).toHaveBeenCalledWith({
      projectId: 'p1',
      hostId: 'local',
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
    expect(api.agent.startSession).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', cwd: '/repo', harness: 'claude', title: 'Claude' });
  });

  it('keeps the dialog open with the reason when the start fails', async () => {
    api.agent.startSession.mockRejectedValue(new Error('not a directory: /repo'));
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
    await waitFor(() => expect(api.agent.startSession).toHaveBeenCalled());
    expect(api.agent.consentRecord).not.toHaveBeenCalled();
  });

  it('shows the disclosure for a directory without a record, and Start records it before starting', async () => {
    api.agent.consentCheck.mockResolvedValue({ consented: false, path: '/repo' });
    const order: string[] = [];
    api.agent.consentRecord.mockImplementation(async () => void order.push('record'));
    api.agent.startSession.mockImplementation(async () => {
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
    expect(api.agent.startSession).not.toHaveBeenCalled();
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
    await waitFor(() => expect(api.agent.startSession).toHaveBeenCalled());
    expect(api.agent.consentRecord).toHaveBeenCalledWith('claude', '/other', 'p1');
  });

  it('turns main\'s consent-required refusal into the disclosure again, with the reason', async () => {
    api.agent.consentRecord.mockResolvedValue('/repo');
    api.agent.startSession.mockRejectedValue(new Error('agent-consent-required: Claude is not approved to run in /repo'));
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
    expect(api.agent.startSession).not.toHaveBeenCalled();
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
    expect(screen.getByRole('button', { name: 'Open in terminal' })).toHaveAttribute('title', expect.stringMatching(/own view switch/));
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
    expect(api.agent.startSession).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', cwd: '/repo', harness: 'pi', title: 'Pi' });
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
      expect(api.agent.startSession).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', cwd: '/repo', harness: 'pi', resume: PI.id, title: 'Pi work' }),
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
    expect(api.agent.startSession).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', cwd: '/repo', harness: 'agy', title: 'Antigravity' });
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
      expect(api.agent.startSession).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', cwd: '/repo', harness: 'agy', resume: AGY.id, title: 'agy work' }),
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

  it('lists sessions in the manually selected Antigravity folder after explicit approval', async () => {
    const chosenFolder = '/repo/checkout';
    let approved = false;
    api.agent.consentCheck.mockImplementation(async (_harness, path) => ({ consented: path === '/repo' || approved, path }));
    api.agent.consentRecord.mockImplementation(async (_harness, path) => {
      approved = path === chosenFolder;
      return path;
    });
    open();
    const folder = screen.getByRole('combobox', { name: 'Folder' });
    fireEvent.change(folder, { target: { value: chosenFolder } });
    fireEvent.blur(folder);
    fireEvent.click(await screen.findByRole('radio', { name: 'Antigravity' }));

    const approve = await screen.findByRole('button', { name: 'Approve folder and list sessions' });
    await waitFor(() => expect(approve).toBeEnabled());
    expect(approve).toHaveAccessibleDescription(AGY_CONSENT_TEXT);
    expect(api.agent.listSessions).not.toHaveBeenCalledWith('p1', 'agy', chosenFolder);
    fireEvent.click(approve);
    await screen.findByRole('radio', { name: /Fix the parser/ });
    expect(folder).toHaveValue(chosenFolder);
    expect(api.agent.consentRecord).toHaveBeenCalledExactlyOnceWith('agy', chosenFolder, 'p1');
    expect(api.agent.listSessions).toHaveBeenCalledWith('p1', 'agy', chosenFolder);
    expect(api.agent.startSession).not.toHaveBeenCalled();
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
    await waitFor(() => expect(api.agent.startSession).toHaveBeenCalledWith(expect.objectContaining({ harness: 'agy' })));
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
    fireEvent.keyDown(screen.getByLabelText('Folder', { selector: 'input' }), { key: 'Enter' });
    expect(api.agent.startSession).not.toHaveBeenCalled();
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

/**
 * The one New agent dialog (docs/design/agent-pane-controls.md "Start options"): every field has a default, so ↵
 * starts; the agent used last is remembered; Alt and a digit choose the agent; approval, model and effort are
 * offered only as each harness has them, and only what differs from the default is sent.
 */
describe('New agent dialog: agent, options and keys', () => {
  const ALL = { claude: { available: true }, codex: { available: true }, pi: { available: true }, agy: { available: true } };
  const stored = (): unknown => JSON.parse(window.localStorage.getItem(AGENT_DIALOG_STORAGE_KEY) ?? 'null');
  const dialog = (): HTMLElement => document.querySelector('[data-agent-dialog]') as HTMLElement;
  const startButton = (): HTMLElement => screen.getByRole('button', { name: 'Start' });
  /** Pick `option` in the Select labelled `name`. */
  const pick = async (name: string, option: RegExp | string): Promise<void> => {
    fireEvent.keyDown(screen.getByRole('combobox', { name }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('option', { name: option }));
  };
  const ready = async (): Promise<void> => {
    await waitFor(() => expect(document.querySelector('[data-folder-check="ok"]')).not.toBeNull());
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Claude' })).toBeEnabled());
  };

  beforeEach(() => {
    api.agent.availability.mockResolvedValue(ALL);
    api.agent.listSessions.mockResolvedValue([]);
    useSettingsStore.setState({ settings: DEFAULT_SETTINGS });
    useToastStore.setState({ toasts: [] });
  });

  it('uses the project profile for listing and clears the resume choice on a profile override', async () => {
    const profiles = [
      { key: 'CONTENT', label: 'Content', generation: '8dd97543-7204-4a55-a25f-04d6de1467aa' },
      { key: 'FINANCE', label: 'Finance', generation: '8dd97543-7204-4a55-a25f-04d6de1467ab' },
    ];
    const expected = (key: string) => ({ hostId: 'local', key, generation: profiles.find((p) => p.key === key)?.generation, namespace: key, codexAccountReady: true });
    const launchProfiles = vi.fn().mockResolvedValue({ profiles, defaultKey: 'CONTENT' });
    const previewLaunchProfile = vi.fn(async (_id: string, _host: string | undefined, override?: string) => expected(override ?? 'CONTENT'));
    Object.assign(api.agent, { launchProfiles, previewLaunchProfile });
    api.agent.availability.mockResolvedValue({ ...ALL, codex: { available: false, reason: 'Ordinary account is signed out' } });
    api.agent.listSessions.mockImplementation(async (_p, _h, _d, options) => options?.launchProfile?.expected.key === 'CONTENT' ? [OLD] : [MINE]);
    try {
      open();
      await ready();
      await waitFor(() => expect(screen.getByRole('radio', { name: 'Codex' })).toBeEnabled());
      fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
      fireEvent.click(await screen.findByRole('radio', { name: /Fix the parser/ }));
      await pick('Launch profile', 'Finance');
      await screen.findByRole('radio', { name: /Add resume/ });
      expect(screen.getByRole('radio', { name: 'New session' })).toBeChecked();
      await waitFor(() => expect(startButton()).toBeEnabled());
      fireEvent.click(startButton());
      await waitFor(() => expect(api.agent.startSession).toHaveBeenCalledWith(expect.objectContaining({
        launchProfile: { override: 'FINANCE', expected: expected('FINANCE') },
      })));
      expect(api.agent.startSession.mock.lastCall?.[0]).not.toHaveProperty('resume');
      expect(api.agent.listSessions).toHaveBeenCalledWith('p1', 'codex', '/repo', { launchProfile: { override: 'FINANCE', expected: expected('FINANCE') } });
    } finally {
      Reflect.deleteProperty(api.agent, 'launchProfiles');
      Reflect.deleteProperty(api.agent, 'previewLaunchProfile');
    }
  });

  it('offers Claude, Codex and Pi for the same project profile when the ordinary accounts are unavailable', async () => {
    const entry = { key: 'CONTENT', label: 'Content', generation: '8dd97543-7204-4a55-a25f-04d6de1467aa' };
    const expected = { ...entry, hostId: 'local', namespace: 'content', codexAccountReady: true, claudeAccountReady: true, piAccountReady: true };
    Object.assign(api.agent, {
      launchProfiles: vi.fn().mockResolvedValue({ profiles: [entry], defaultKey: 'CONTENT' }),
      previewLaunchProfile: vi.fn().mockResolvedValue(expected),
    });
    api.agent.availability.mockResolvedValue({ ...ALL, claude: { available: false }, codex: { available: false }, pi: { available: false } });
    api.agent.consentCheck.mockResolvedValue({ consented: true });
    try {
      open();
      await ready();
      fireEvent.click(await screen.findByRole('radio', { name: 'Codex' }));
      await waitFor(() => expect(api.agent.listSessions).toHaveBeenCalledWith('p1', 'codex', '/repo', { launchProfile: { expected } }));
      fireEvent.click(screen.getByRole('radio', { name: 'Claude' }));
      await waitFor(() => expect(api.agent.listSessions).toHaveBeenCalledWith('p1', 'claude', '/repo', { launchProfile: { expected } }));
      fireEvent.click(screen.getByRole('radio', { name: 'Pi' }));
      await waitFor(() => expect(api.agent.listSessions).toHaveBeenCalledWith('p1', 'pi', '/repo', { launchProfile: { expected } }));
      await waitFor(() => expect(startButton()).toBeEnabled());
      fireEvent.click(startButton());
      await waitFor(() => expect(api.agent.startSession).toHaveBeenCalledWith(expect.objectContaining({
        harness: 'pi', launchProfile: { expected },
      })));
    } finally {
      Reflect.deleteProperty(api.agent, 'launchProfiles');
      Reflect.deleteProperty(api.agent, 'previewLaunchProfile');
    }
  });

  it('refreshes an inherited profile after a stale resume and requires a fresh launch action', async () => {
    const content = { key: 'CONTENT', label: 'Content', generation: '8dd97543-7204-4a55-a25f-04d6de1467aa' };
    const engineering = { key: 'ENGINEERING', label: 'Engineering', generation: '8dd97543-7204-4a55-a25f-04d6de1467ab' };
    const preview = (entry: typeof content) => ({
      ...entry, hostId: 'local', namespace: entry.key, claudeAccountReady: true,
    });
    let inherited = content;
    Object.assign(api.agent, {
      launchProfiles: vi.fn().mockResolvedValue({ profiles: [content, engineering], defaultKey: engineering.key }),
      previewLaunchProfile: vi.fn(async () => preview(inherited)),
    });
    api.agent.listSessions.mockImplementation(async (_project, _harness, _cwd, options) =>
      options?.launchProfile?.expected.key === content.key ? [OLD] : [MINE]);
    api.agent.startSession.mockRejectedValueOnce(new Error(LAUNCH_PROFILE_CHANGED));
    try {
      open();
      await ready();
      fireEvent.click(await screen.findByRole('radio', { name: /Fix the parser/ }));
      inherited = engineering;
      fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
      await screen.findByText(/Engineering on This computer/);
      await screen.findByRole('radio', { name: /Add resume/ });
      expect(screen.queryByRole('radio', { name: /Fix the parser/ })).toBeNull();
      expect(screen.getByRole('radio', { name: 'New session' })).toBeChecked();
      expect(api.agent.startSession).toHaveBeenCalledTimes(1);
      expect(api.agent.startSession.mock.lastCall?.[0]).toMatchObject({
        launchProfile: { expected: preview(content) },
        resume: OLD.id,
      });
      await waitFor(() => expect(startButton()).toBeEnabled());
      fireEvent.click(startButton());
      await waitFor(() => expect(api.agent.startSession).toHaveBeenCalledTimes(2));
      expect(api.agent.startSession.mock.lastCall?.[0]).toMatchObject({ launchProfile: { expected: preview(engineering) } });
      expect(api.agent.startSession.mock.lastCall?.[0]).not.toHaveProperty('resume');
    } finally {
      Reflect.deleteProperty(api.agent, 'launchProfiles');
      Reflect.deleteProperty(api.agent, 'previewLaunchProfile');
    }
  });

  it('uses the ordinary harness when configured profiles have no inherited default', async () => {
    const entry = { key: 'ENGINEERING', label: 'Engineering', generation: '8dd97543-7204-4a55-a25f-04d6de1467aa' };
    Object.assign(api.agent, {
      launchProfiles: vi.fn().mockResolvedValue({ profiles: [entry], defaultKey: null }),
      previewLaunchProfile: vi.fn().mockResolvedValue(null),
    });
    try {
      open();
      await ready();
      await screen.findByText(/usual configuration on This computer/);
      await waitFor(() => expect(startButton()).toBeEnabled());
      fireEvent.click(startButton());
      await waitFor(() => expect(api.agent.startSession).toHaveBeenCalledWith(expect.objectContaining({
        harness: 'claude', launchProfile: { expected: null },
      })));
    } finally {
      Reflect.deleteProperty(api.agent, 'launchProfiles');
      Reflect.deleteProperty(api.agent, 'previewLaunchProfile');
    }
  });

  it('opens with every field defaulted, the keyboard in the folder field, and Enter starts', async () => {
    open();
    expect(screen.getByRole('dialog', { name: 'New agent' })).toBeInTheDocument();
    await ready();
    const folder = screen.getByRole('combobox', { name: 'Folder' });
    expect(folder).toHaveValue('/repo');
    expect(document.activeElement).toBe(folder);
    expect(screen.getByRole('radio', { name: 'Claude' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'New session' })).toBeChecked();
    expect(document.querySelector('[data-host-fixed]')).toHaveTextContent('This computer');
    // The approval shown is the Preferences default, marked; model and effort are the harness's own.
    expect(screen.getByRole('combobox', { name: 'Approval' })).toHaveTextContent('Auto (default)');
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveTextContent('Default');
    expect(screen.getByRole('combobox', { name: 'Effort' })).toHaveTextContent('Default');
    fireEvent.keyDown(folder, { key: 'Enter' });
    await waitFor(() => expect(created).toHaveBeenCalledWith('agent-new', 'Claude', 'claude', '/repo'));
    // A start that changed nothing names no approval, model or effort.
    expect(api.agent.startSession).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', cwd: '/repo', harness: 'claude', title: 'Claude' });
  });

  it('Enter pressed while the folder is still being checked starts once main answered, not before', async () => {
    let answer: (v: unknown) => void = () => undefined;
    api.folders.check.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    open();
    await waitFor(() => expect(api.folders.check).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Claude' })).toBeEnabled());
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Folder' }), { key: 'Enter' });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(api.agent.startSession).not.toHaveBeenCalled();
    await act(async () => {
      answer({ ok: true, git: null });
    });
    await waitFor(() => expect(api.agent.startSession).toHaveBeenCalledTimes(1));
  });

  it('a folder main refuses cannot be started in: Start says why and Enter starts nothing', async () => {
    api.folders.check.mockResolvedValue({ ok: false, reason: 'missing', message: 'No such folder on This computer.' });
    open();
    await waitFor(() => expect(document.querySelector('[data-folder-check="refused"]')).not.toBeNull());
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Claude' })).toBeEnabled());
    expect(startButton()).toBeDisabled();
    expect(startButton()).toHaveAttribute('title', 'No such folder on This computer.');
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Folder' }), { key: 'Enter' });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(api.agent.startSession).not.toHaveBeenCalled();
    expect(api.agent.consentRecord).not.toHaveBeenCalled();
  });

  it('Esc cancels and starts nothing', async () => {
    open();
    await ready();
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Folder' }), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.agent.startSession).not.toHaveBeenCalled();
  });

  it('in a text field, an Alt and digit that types a plain character on this layout stays the field`s', async () => {
    open();
    await ready();
    const folder = screen.getByRole('combobox', { name: 'Folder' });
    // A layout that puts "@" on Option+2: the field gets the character and the agent does not change.
    expect(fireEvent.keyDown(folder, { key: '@', code: 'Digit2', altKey: true })).toBe(true);
    expect(fireEvent.keyDown(folder, { key: '#', code: 'Digit3', altKey: true })).toBe(true);
    expect(fireEvent.keyDown(folder, { key: '|', code: 'Digit1', altKey: true })).toBe(true);
    expect(screen.getByRole('radio', { name: 'Claude' })).toBeChecked();
    // The same key on a control that takes no text is the dialog's.
    expect(fireEvent.keyDown(screen.getByRole('radio', { name: 'Claude' }), { key: '@', code: 'Digit2', altKey: true })).toBe(false);
    expect(screen.getByRole('radio', { name: 'Codex' })).toBeChecked();
    // Off macOS the key types nothing (the digit is its key): the dialog takes it in the field too.
    expect(fireEvent.keyDown(folder, { key: '4', code: 'Digit4', altKey: true })).toBe(false);
    expect(screen.getByRole('radio', { name: 'Antigravity' })).toBeChecked();
  });

  it('Alt and a digit choose the agent from any field; an agent that is not available is not chosen', async () => {
    api.agent.availability.mockResolvedValue({ ...ALL, pi: { available: false, reason: 'not installed' } });
    open();
    await ready();
    const folder = screen.getByRole('combobox', { name: 'Folder' });
    expect(fireEvent.keyDown(folder, { key: '™', code: 'Digit2', altKey: true })).toBe(false); // taken: no symbol is typed
    expect(screen.getByRole('radio', { name: 'Codex' })).toBeChecked();
    fireEvent.keyDown(folder, { key: '3', code: 'Digit3', altKey: true });
    expect(screen.getByRole('radio', { name: 'Codex' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Pi' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'Pi' })).toHaveAccessibleDescription('(not installed)');
    fireEvent.keyDown(folder, { key: '4', code: 'Digit4', altKey: true });
    expect(screen.getByRole('radio', { name: 'Antigravity' })).toBeChecked();
    fireEvent.keyDown(folder, { key: '1', code: 'Digit1', altKey: true });
    expect(screen.getByRole('radio', { name: 'Claude' })).toBeChecked();
    // With another modifier it is not the dialog's key.
    fireEvent.keyDown(folder, { key: '2', code: 'Digit2', altKey: true, metaKey: true });
    expect(screen.getByRole('radio', { name: 'Claude' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Codex' })).toHaveAttribute('aria-keyshortcuts', 'Alt+2');
  });

  it('remembers the agent a start used, under its own versioned key, and opens on it next time', async () => {
    window.localStorage.setItem(AGENT_DIALOG_STORAGE_KEY, JSON.stringify({ later: 'kept' }));
    open();
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    // Choosing alone remembers nothing: only a start does.
    expect(stored()).toEqual({ later: 'kept' });
    fireEvent.click(startButton());
    await waitFor(() => expect(created).toHaveBeenCalledWith('agent-new', 'Codex', 'codex', '/repo'));
    // Merged onto what was stored: a field this build does not know is kept.
    expect(stored()).toEqual({ later: 'kept', harness: 'codex' });
    expect(AGENT_DIALOG_STORAGE_KEY).toBe('agent-cockpit:agent-dialog:v1');
    cleanup();
    open();
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Codex' })).toBeChecked());
  });

  it('a remembered agent this build does not know, or one not available here, falls back to an available one', async () => {
    window.localStorage.setItem(AGENT_DIALOG_STORAGE_KEY, JSON.stringify({ harness: 'gemini' }));
    open();
    await ready();
    expect(screen.getByRole('radio', { name: 'Claude' })).toBeChecked();
    cleanup();
    window.localStorage.setItem(AGENT_DIALOG_STORAGE_KEY, '{not json');
    open();
    await ready();
    expect(screen.getByRole('radio', { name: 'Claude' })).toBeChecked();
    cleanup();
    window.localStorage.setItem(AGENT_DIALOG_STORAGE_KEY, JSON.stringify({ harness: 'pi' }));
    api.agent.availability.mockResolvedValue({ ...ALL, pi: { available: false } });
    open();
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Claude' })).toBeChecked());
  });

  it('a failed start remembers nothing', async () => {
    api.agent.startSession.mockRejectedValue(new Error('no'));
    open();
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    fireEvent.click(startButton());
    await screen.findByRole('alert');
    expect(stored()).toBeNull();
  });

  it('a chosen approval that is safe is sent as it is; the default is never sent', async () => {
    open();
    await ready();
    await pick('Approval', 'Plan');
    expect(document.querySelector('[data-agent-approval-confirm]')).toBeNull();
    fireEvent.click(startButton());
    await waitFor(() => expect(api.agent.startSession).toHaveBeenCalled());
    expect(api.agent.startSession).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', cwd: '/repo', harness: 'claude', title: 'Claude', approval: 'plan' });
  });

  it('picking the default again sends no approval', async () => {
    open();
    await ready();
    await pick('Approval', 'Plan');
    await pick('Approval', 'Auto (default)');
    fireEvent.click(startButton());
    await waitFor(() => expect(api.agent.startSession).toHaveBeenCalled());
    expect(api.agent.startSession.mock.calls[0]![0]).not.toHaveProperty('approval');
  });

  it('a dangerous approval that is not the default needs its own confirmation before Start', async () => {
    open();
    await ready();
    await pick('Approval', 'Bypass permissions');
    const confirm = document.querySelector('[data-agent-approval-confirm] input') as HTMLInputElement;
    expect(confirm).not.toBeChecked();
    expect(startButton()).toBeDisabled();
    expect(startButton()).toHaveAttribute('title', 'Confirm the approval below first');
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Folder' }), { key: 'Enter' });
    expect(api.agent.startSession).not.toHaveBeenCalled();
    fireEvent.click(confirm);
    expect(startButton()).toBeEnabled();
    fireEvent.click(startButton());
    await waitFor(() => expect(api.agent.startSession).toHaveBeenCalled());
    expect(api.agent.startSession.mock.calls[0]![0]).toMatchObject({ approval: 'bypassPermissions', approvalConfirmed: true });
  });

  it('choosing another approval or another agent withdraws the confirmation and the choice', async () => {
    open();
    await ready();
    await pick('Approval', 'Bypass permissions');
    fireEvent.click(document.querySelector('[data-agent-approval-confirm] input') as HTMLInputElement);
    await pick('Approval', 'Plan');
    await pick('Approval', 'Bypass permissions');
    expect(document.querySelector('[data-agent-approval-confirm] input')).not.toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    // Codex starts from its own default: nothing chosen for Claude carries over.
    expect(screen.getByRole('combobox', { name: 'Approval' })).toHaveTextContent('Auto-review (default)');
    expect(document.querySelector('[data-agent-approval-confirm]')).toBeNull();
    fireEvent.click(startButton());
    await waitFor(() => expect(api.agent.startSession).toHaveBeenCalled());
    expect(api.agent.startSession).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', cwd: '/repo', harness: 'codex', title: 'Codex' });
  });

  it('an approval chosen for one agent is not carried to another that happens to offer one of the same name', async () => {
    open();
    await ready();
    // Claude and Antigravity both have a "Plan".
    await pick('Approval', 'Plan');
    fireEvent.click(screen.getByRole('radio', { name: 'Antigravity' }));
    expect(screen.getByRole('combobox', { name: 'Approval' })).toHaveTextContent('Auto (default)');
    fireEvent.click(startButton());
    await waitFor(() => expect(api.agent.startSession).toHaveBeenCalled());
    expect(api.agent.startSession.mock.calls[0]![0]).toMatchObject({ harness: 'agy' });
    expect(api.agent.startSession.mock.calls[0]![0]).not.toHaveProperty('approval');
  });

  it('the default follows Preferences: a dangerous default needs no confirmation, and what was the default does', async () => {
    useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, agentPermissions: ASK_PERMISSIONS } });
    open();
    await ready();
    expect(screen.getByRole('combobox', { name: 'Approval' })).toHaveTextContent('Ask (default)');
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    expect(screen.getByRole('combobox', { name: 'Approval' })).toHaveTextContent('Ask for approval (default)');
    // Auto-review is the shipped default; here it is not, and it lets Codex approve for the user.
    await pick('Approval', 'Auto-review');
    expect(document.querySelector('[data-agent-approval-confirm]')).not.toBeNull();
    expect(startButton()).toBeDisabled();
  });

  it('Pi has no approval control, and a Pi start names none', async () => {
    open();
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: 'Pi' }));
    expect(screen.queryByRole('combobox', { name: 'Approval' })).toBeNull();
    expect(document.querySelector('[data-agent-approval-fixed]')).toHaveTextContent('Pi has no approval step');
    expect(screen.getByRole('combobox', { name: 'Thinking' })).toBeInTheDocument();
    fireEvent.click(startButton());
    await waitFor(() => expect(api.agent.startSession).toHaveBeenCalled());
    expect(api.agent.startSession.mock.calls[0]![0]).not.toHaveProperty('approval');
  });

  it('an earlier Antigravity session resumes at Ask: the approval chosen for a new one is not sent', async () => {
    api.agent.listSessions.mockResolvedValue([OLD]);
    open();
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: 'Antigravity' }));
    await pick('Approval', 'Plan');
    fireEvent.click(await screen.findByRole('radio', { name: /Fix the parser/ }));
    expect(screen.queryByRole('combobox', { name: 'Approval' })).toBeNull();
    expect(document.querySelector('[data-agent-approval-fixed]')).toHaveTextContent('Ask (an earlier session resumes at Ask)');
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(api.agent.startSession).toHaveBeenCalled());
    expect(api.agent.startSession.mock.calls[0]![0]).toMatchObject({ harness: 'agy', resume: OLD.id });
    expect(api.agent.startSession.mock.calls[0]![0]).not.toHaveProperty('approval');
  });

  describe("an earlier Claude or Codex session resumes at its own level unless one is chosen", () => {
    const resumeButton = (): HTMLElement => screen.getByRole('button', { name: 'Resume' });
    const chooseEarlier = async (): Promise<void> => {
      fireEvent.click(await screen.findByRole('radio', { name: /Fix the parser/ }));
    };
    beforeEach(() => {
      api.agent.listSessions.mockResolvedValue([OLD]);
    });

    it('with nothing chosen it shows "As this session had it", says what that means, and names no approval', async () => {
      open();
      await ready();
      expect(document.querySelector('[data-agent-approval-session-note]')).toBeNull();
      await chooseEarlier();
      expect(screen.getByRole('combobox', { name: 'Approval' })).toHaveTextContent('As this session had it');
      const note = document.querySelector('[data-agent-approval-session-note]')!;
      expect(note).toHaveTextContent('Resumes at the approval this session last had');
      expect(note).toHaveTextContent('the default (Auto) is used');
      expect(document.querySelector('[data-agent-approval-confirm]')).toBeNull();
      fireEvent.click(resumeButton());
      await waitFor(() => expect(api.agent.startSession).toHaveBeenCalled());
      expect(api.agent.startSession).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', cwd: '/repo', harness: 'claude', resume: OLD.id, title: 'Fix the parser' });
    });

    it('a new session has no such choice, and going back to New session shows the default again', async () => {
      open();
      await ready();
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'Approval' }), { key: 'Enter' });
      await screen.findByRole('option', { name: 'Plan' });
      expect(screen.queryByRole('option', { name: 'As this session had it' })).toBeNull();
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      await chooseEarlier();
      expect(screen.getByRole('combobox', { name: 'Approval' })).toHaveTextContent('As this session had it');
      fireEvent.click(screen.getByRole('radio', { name: 'New session' }));
      expect(screen.getByRole('combobox', { name: 'Approval' })).toHaveTextContent('Auto (default)');
      expect(document.querySelector('[data-agent-approval-session-note]')).toBeNull();
    });

    it("choosing the default there is a choice: it is named, with no confirmation, and wins over the session's own level", async () => {
      open();
      await ready();
      await chooseEarlier();
      await pick('Approval', 'Auto (default)');
      expect(document.querySelector('[data-agent-approval-session-note]')).toBeNull();
      fireEvent.click(resumeButton());
      await waitFor(() => expect(api.agent.startSession).toHaveBeenCalled());
      expect(api.agent.startSession.mock.calls[0]![0]).toMatchObject({ resume: OLD.id, approval: 'auto' });
      expect(api.agent.startSession.mock.calls[0]![0]).not.toHaveProperty('approvalConfirmed');
    });

    it('a dangerous default chosen there needs no confirmation either (Codex Auto-review as shipped)', async () => {
      open();
      await ready();
      fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
      await chooseEarlier();
      await pick('Approval', 'Auto-review (default)');
      expect(document.querySelector('[data-agent-approval-confirm]')).toBeNull();
      fireEvent.click(resumeButton());
      await waitFor(() => expect(api.agent.startSession).toHaveBeenCalled());
      expect(api.agent.startSession.mock.calls[0]![0]).toMatchObject({ harness: 'codex', resume: OLD.id, approval: 'auto-review' });
      expect(api.agent.startSession.mock.calls[0]![0]).not.toHaveProperty('approvalConfirmed');
    });

    it('another approval chosen there is sent as for a new session, a dangerous one only once confirmed', async () => {
      open();
      await ready();
      await chooseEarlier();
      await pick('Approval', 'Bypass permissions');
      expect(resumeButton()).toBeDisabled();
      fireEvent.click(document.querySelector('[data-agent-approval-confirm] input') as HTMLInputElement);
      fireEvent.click(resumeButton());
      await waitFor(() => expect(api.agent.startSession).toHaveBeenCalled());
      expect(api.agent.startSession.mock.calls[0]![0]).toMatchObject({ resume: OLD.id, approval: 'bypassPermissions', approvalConfirmed: true });
    });

    it("going back to the session's own level sends no approval again; the default chosen for a resume is not sent for a new session", async () => {
      open();
      await ready();
      await chooseEarlier();
      await pick('Approval', 'Plan');
      await pick('Approval', 'As this session had it');
      await pick('Approval', 'Auto (default)');
      fireEvent.click(screen.getByRole('radio', { name: 'New session' }));
      fireEvent.click(startButton());
      await waitFor(() => expect(api.agent.startSession).toHaveBeenCalled());
      expect(api.agent.startSession.mock.calls[0]![0]).not.toHaveProperty('approval');
      expect(api.agent.startSession.mock.calls[0]![0]).not.toHaveProperty('resume');
    });
  });

  it('offers a model and an effort only once the agent reported them on this host, and sends the ones chosen', async () => {
    open();
    await ready();
    expect(api.agent.startChoices).toHaveBeenCalledWith('p1', 'claude');
    expect(document.querySelector('[data-agent-options-note]')).toHaveTextContent('pick it in the pane');
    api.agent.startChoices.mockResolvedValue({ models: [{ id: 'gpt-b', label: 'GPT B' }], efforts: [{ id: 'high', label: 'High' }] });
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    await waitFor(() => expect(document.querySelector('[data-agent-options-note]')).toBeNull());
    expect(api.agent.startChoices).toHaveBeenLastCalledWith('p1', 'codex');
    await pick('Model', 'GPT B');
    await pick('Effort', 'High');
    fireEvent.click(startButton());
    await waitFor(() => expect(api.agent.startSession).toHaveBeenCalled());
    expect(api.agent.startSession).toHaveBeenCalledWith({
      projectId: 'p1',
      hostId: 'local',
      cwd: '/repo',
      harness: 'codex',
      title: 'Codex',
      model: 'gpt-b',
      effort: 'high',
    });
  });

  it("a model chosen for one agent is never sent for another, nor one the agent's list no longer holds", async () => {
    api.agent.startChoices.mockImplementation(async (_p: string, harness: string) =>
      harness === 'codex' ? { models: [{ id: 'gpt-b', label: 'GPT B' }], efforts: [] } : { models: [], efforts: [] },
    );
    open();
    await ready();
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    await waitFor(() => expect(document.querySelector('[data-agent-options-note]')).toBeNull());
    await pick('Model', 'GPT B');
    fireEvent.click(screen.getByRole('radio', { name: 'Claude' }));
    await waitFor(() => expect(document.querySelector('[data-agent-options-note]')).not.toBeNull());
    fireEvent.click(startButton());
    await waitFor(() => expect(api.agent.startSession).toHaveBeenCalled());
    expect(api.agent.startSession.mock.calls[0]![0]).not.toHaveProperty('model');
  });

  it('says so when the started session did not take the chosen model', async () => {
    api.agent.startChoices.mockResolvedValue({ models: [{ id: 'gpt-b', label: 'GPT B' }], efforts: [] });
    api.agent.startSession.mockResolvedValue({ agentId: 'agent-new', unapplied: ['model'] });
    open();
    await ready();
    await waitFor(() => expect(document.querySelector('[data-agent-options-note]')).toBeNull());
    await pick('Model', 'GPT B');
    fireEvent.click(startButton());
    await waitFor(() => expect(created).toHaveBeenCalled());
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual(['Claude started with its own model.']);
  });

  it('says so when a resume only joined the session already running, which keeps its own approval', async () => {
    api.agent.startSession.mockResolvedValue({ agentId: 'agent-held', unapplied: ['approval', 'model'], attached: true });
    open();
    await ready();
    fireEvent.click(startButton());
    await waitFor(() => expect(created).toHaveBeenCalled());
    expect(useToastStore.getState().toasts.map((t) => [t.message, t.detail])).toEqual([
      ['This session was already running: it keeps its own approval and model.', 'Nothing was started. Change it in the pane.'],
    ]);
  });

  it('Enter on a choice starts too; a key in the dialog never reaches a handler outside it as a start', async () => {
    open();
    await ready();
    const radio = screen.getByRole('radio', { name: 'Codex' });
    fireEvent.click(radio);
    fireEvent.keyDown(radio, { key: 'Enter' });
    await waitFor(() => expect(created).toHaveBeenCalledWith('agent-new', 'Codex', 'codex', '/repo'));
    expect(api.agent.startSession).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeDefined();
  });

  it('quick picks only fill the folder: nothing starts and no approval is recorded', async () => {
    api.folders.recent.mockResolvedValue(['/elsewhere/tools']);
    render(
      <AgentLauncher
        projectId="p1"
        onCreated={created}
        tabFolder={{ hostId: 'local', path: '/repo/sub' }}
        projectFolders={[{ hostId: 'local', path: '/repo' }]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Agent (experimental)' }));
    await ready();
    expect(api.folders.recent).toHaveBeenCalledWith('local');
    fireEvent.click(await screen.findByRole('button', { name: 'tools' }));
    expect(screen.getByRole('combobox', { name: 'Folder' })).toHaveValue('/elsewhere/tools');
    fireEvent.click(screen.getByRole('button', { name: 'This tab' }));
    expect(screen.getByRole('combobox', { name: 'Folder' })).toHaveValue('/repo/sub');
    expect(api.agent.startSession).not.toHaveBeenCalled();
    expect(api.agent.consentRecord).not.toHaveBeenCalled();
    await waitFor(() => expect(api.folders.check).toHaveBeenLastCalledWith({ projectId: 'p1', hostId: 'local', path: '/repo/sub' }));
  });
});

describe('New agent dialog: the host (any listed host the project is connected to)', () => {
  const S2 = terminalScopeId('p1', 'h2', 'local') as string;
  const HOSTS: HostChoice[] = [
    { hostId: 'local', name: 'This computer', state: 'connected' },
    { hostId: 'h2', name: 'build-box', state: 'connected' },
  ];
  const wait = vi.fn();
  const presence = (away: 'connected' | 'disconnected' | null): void =>
    usePresenceStore.setState({
      statuses: { p1: { state: 'connected', since: '' }, ...(away ? { [S2]: { state: away, since: '' } } : {}) } as never,
    });
  const show = (over: Partial<Parameters<typeof AgentLauncher>[0]> = {}): void => {
    render(<AgentLauncher projectId="p1" onCreated={created} hosts={HOSTS} onWait={wait} {...over} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent (experimental)' }));
  };
  const pickHost = async (option: RegExp): Promise<void> => {
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Host' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('option', { name: option }));
  };
  const startButton = (): HTMLElement => screen.getByRole('button', { name: /^(Start|Resume)$/ });

  beforeEach(() => {
    seedProjects([localProject('p1', '/repo')], 'p1');
    useSettingsStore.setState({ settings: DEFAULT_SETTINGS });
    useToastStore.setState({ toasts: [] });
    wait.mockReset();
    presence('connected');
    api.agent.availability.mockImplementation(async (_p: string, hostId?: string) =>
      hostId === 'h2' ? { claude: { available: false, reason: 'not installed there' }, codex: { available: true } } : { claude: { available: true }, codex: { available: true } },
    );
    api.agent.listSessions.mockImplementation(async (_p: string, _h: string, _d: string, opts?: { hostId?: string }) => (opts?.hostId === 'h2' ? [OLD] : [MINE]));
    api.agent.consentCheck.mockImplementation(async (_h: string, dir: string, _p?: string, hostId?: string) => ({ consented: hostId !== 'h2', path: dir }));
  });

  it('opens on the project folder’s host and asks main with no host named, exactly as before', async () => {
    show();
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Claude' })).toBeEnabled());
    expect(screen.getByRole('combobox', { name: 'Host' })).toHaveTextContent('This computer · connected');
    expect(api.agent.availability).toHaveBeenCalledWith('p1');
    await waitFor(() => expect(api.agent.consentCheck).toHaveBeenCalledWith('claude', '/repo', 'p1'));
    fireEvent.click(startButton());
    await waitFor(() => expect(created).toHaveBeenCalledWith('agent-new', 'Claude', 'claude', '/repo'));
    expect(api.agent.startSession).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', cwd: '/repo', harness: 'claude', title: 'Claude' });
    expect(wait).not.toHaveBeenCalled();
  });

  it('another connected host: every question names it (agents there, sessions, approval, options); Start starts on it', async () => {
    show({ initialHost: 'h2', initialDirectory: '/srv/app' });
    // What can run THERE: Claude is not installed on build-box, so the dialog moves to Codex.
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Codex' })).toBeChecked());
    expect(api.agent.availability).toHaveBeenCalledWith('p1', 'h2');
    expect(screen.getByRole('radio', { name: /Claude/ })).toBeDisabled();
    expect(screen.getByRole('combobox', { name: 'Host' })).toHaveTextContent('build-box · connected');
    expect(screen.getByRole('combobox', { name: 'Folder' })).toHaveValue('/srv/app');
    // That host's earlier sessions, and that host's approval (none: the disclosure shows).
    await waitFor(() => expect(screen.getByText('Fix the parser')).toBeInTheDocument());
    expect(screen.queryByText('Add resume')).toBeNull();
    expect(api.agent.listSessions.mock.calls.at(-1)).toEqual(['p1', 'codex', '/srv/app', expect.objectContaining({ hostId: 'h2' })]);
    await waitFor(() => expect(api.agent.consentCheck).toHaveBeenCalledWith('codex', '/srv/app', 'p1', 'h2'));
    expect(api.agent.startChoices).toHaveBeenLastCalledWith('p1', 'codex', 'h2');
    await waitFor(() => expect(document.querySelector('[data-folder-check="ok"]')).not.toBeNull());
    expect(api.folders.check).toHaveBeenLastCalledWith({ projectId: 'p1', hostId: 'h2', path: '/srv/app' });
    expect(document.querySelector('[data-agent-host-waits]')).toBeNull();
    fireEvent.click(startButton());
    // Start records the approval FOR THAT HOST, then starts there; the new tab is told its host.
    await waitFor(() => expect(created).toHaveBeenCalledWith('agent-new', 'Codex', 'codex', '/srv/app', 'h2'));
    expect(api.agent.consentRecord).toHaveBeenCalledWith('codex', '/srv/app', 'p1', 'h2');
    expect(api.agent.startSession).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'h2', cwd: '/srv/app', harness: 'codex', title: 'Codex' });
    expect(wait).not.toHaveBeenCalled();
  });

  it('Open in terminal for another host goes to that host, never to the project folder’s terminals', async () => {
    const here = vi.fn().mockResolvedValue(undefined);
    const there = vi.fn().mockResolvedValue(undefined);
    show({ initialHost: 'h2', initialDirectory: '/srv/app', onOpenInTerminal: here, onOpenInTerminalOnHost: there });
    const button = await screen.findByRole('button', { name: 'Open in terminal' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(there).toHaveBeenCalledWith('codex', 'h2', '/srv/app', null, 'Codex'));
    expect(here).not.toHaveBeenCalled();
    expect(api.agent.startSession).not.toHaveBeenCalled();
  });

  it('shows the others at once while that host’s grok is still being asked, then takes its answer', async () => {
    let answer!: () => void;
    const pending = { available: false, reason: 'checking…', pending: true };
    api.agent.availability.mockImplementation((_p: string, _h?: string, grok?: boolean) => {
      const found = { claude: { available: true }, codex: { available: true }, grok: pending };
      return grok ? new Promise((r) => (answer = () => r({ ...found, grok: { available: true } }))) : Promise.resolve(found);
    });
    window.localStorage.setItem(AGENT_DIALOG_STORAGE_KEY, JSON.stringify({ harness: 'grok' }));
    show({ initialHost: 'h2', initialDirectory: '/srv/app' });
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Claude' })).toBeEnabled());
    expect(screen.getByRole('radio', { name: /Grok/ })).toBeDisabled();
    expect(screen.getByRole('radio', { name: /Grok/ })).toBeChecked();
    await waitFor(() => expect(api.agent.availability).toHaveBeenCalledWith('p1', 'h2', true));
    await act(async () => answer());
    expect(screen.getByRole('radio', { name: 'Grok' })).toBeEnabled();
    expect(screen.getByRole('radio', { name: 'Grok' })).toBeChecked();
  });

  it('moves off grok when that host turns out not to have it', async () => {
    api.agent.availability.mockImplementation((_p: string, _h?: string, grok?: boolean) =>
      Promise.resolve({
        claude: { available: true },
        codex: { available: true },
        grok: grok ? { available: false, reason: 'grok was not found on build-box' } : { available: false, reason: 'checking…', pending: true },
      }),
    );
    window.localStorage.setItem(AGENT_DIALOG_STORAGE_KEY, JSON.stringify({ harness: 'grok' }));
    show({ initialHost: 'h2', initialDirectory: '/srv/app' });
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Claude' })).toBeChecked());
    expect(screen.getByText('(grok was not found on build-box)')).toBeInTheDocument();
  });

  it('Open in terminal is shown disabled, with why, while the chosen host is not connected', async () => {
    const there = vi.fn().mockResolvedValue(undefined);
    presence('disconnected');
    show({
      initialHost: 'h2',
      initialDirectory: '/srv/app',
      onOpenInTerminalOnHost: there,
      hosts: [HOSTS[0]!, { ...HOSTS[1]!, state: 'disconnected' }],
    });
    const button = await screen.findByRole('button', { name: 'Open in terminal' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', `${HOSTS[1]!.name} is not connected: connect it first`);
    fireEvent.click(button);
    expect(there).not.toHaveBeenCalled();
  });

  it('Open in terminal on a host that is not connected hands a waiting terminal tab to the caller, asking that host nothing', async () => {
    const there = vi.fn().mockResolvedValue(undefined);
    const waitInTerminal = vi.fn();
    presence('disconnected');
    show({
      initialHost: 'h2',
      initialDirectory: '/srv/app',
      onOpenInTerminalOnHost: there,
      onWaitInTerminal: waitInTerminal,
      hosts: [HOSTS[0]!, { ...HOSTS[1]!, state: 'disconnected' }],
    });
    await waitFor(() => expect(document.querySelector('[data-agent-host-waits]')).toHaveTextContent(/in a terminal there/));
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    const button = await screen.findByRole('button', { name: 'Open in terminal' });
    await waitFor(() => expect(button).toBeEnabled());
    expect(button.getAttribute('title')).toMatch(/connects build-box/);
    fireEvent.click(button);
    expect(waitInTerminal).toHaveBeenCalledWith('codex', 'h2', '/srv/app');
    expect(screen.queryByRole('dialog', { name: 'New agent' })).toBeNull();
    // Nothing went to the host that is down, and no native wait or create was asked for.
    expect(there).not.toHaveBeenCalled();
    expect(wait).not.toHaveBeenCalled();
    for (const call of [api.agent.availability, api.agent.listSessions, api.agent.consentCheck, api.agent.startChoices]) {
      expect(call.mock.calls.filter((c) => c.includes('h2') || (c[3] as { hostId?: string } | undefined)?.hostId === 'h2')).toEqual([]);
    }
    expect(api.agent.consentRecord).not.toHaveBeenCalled();
    expect(api.agent.startSession).not.toHaveBeenCalled();
  });

  it('grok on a host that is not connected: Open in terminal waits too, and grok is the harness used last', async () => {
    const waitInTerminal = vi.fn();
    presence('disconnected');
    window.localStorage.setItem(AGENT_DIALOG_STORAGE_KEY, JSON.stringify({ harness: 'codex' }));
    show({ initialHost: 'h2', initialDirectory: '/srv/app', onWaitInTerminal: waitInTerminal, hosts: [HOSTS[0]!, { ...HOSTS[1]!, state: 'disconnected' }] });
    fireEvent.click(await screen.findByRole('radio', { name: /Grok/ }));
    expect(screen.queryByText(/connect it first/)).toBeNull();
    const button = screen.getByRole('button', { name: 'Open in terminal' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(waitInTerminal).toHaveBeenCalledWith('grok', 'h2', '/srv/app');
    expect(JSON.parse(window.localStorage.getItem(AGENT_DIALOG_STORAGE_KEY)!)).toMatchObject({ harness: 'grok' });
  });

  it('choosing another host drops what was chosen for the last one (its session, approval, model and effort are its own)', async () => {
    api.agent.startChoices.mockImplementation(async (_p: string, _h: string, hostId?: string) =>
      hostId === 'h2' ? { models: [], efforts: [] } : { models: [{ id: 'm-here', label: 'Here' }], efforts: [] },
    );
    api.agent.availability.mockResolvedValue({ claude: { available: true }, codex: { available: true } });
    api.agent.consentCheck.mockResolvedValue({ consented: true, path: '/repo' });
    show();
    await waitFor(() => expect(screen.getByText('Add resume')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Add resume'));
    expect(startButton()).toHaveTextContent('Resume');
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Model' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('option', { name: 'Here' }));
    await pickHost(/build-box/);
    await waitFor(() => expect(api.agent.availability).toHaveBeenCalledWith('p1', 'h2'));
    // A path is a path on its own host: the folder field starts empty there.
    expect(screen.getByRole('combobox', { name: 'Folder' })).toHaveValue('');
    fireEvent.change(screen.getByRole('combobox', { name: 'Folder' }), { target: { value: '/srv/app' } });
    await waitFor(() => expect(screen.getByText('Fix the parser')).toBeInTheDocument());
    expect(screen.getByRole('radio', { name: 'New session' })).toBeChecked();
    expect(startButton()).toHaveTextContent('Start');
    await waitFor(() => expect(document.querySelector('[data-folder-check="ok"]')).not.toBeNull());
    fireEvent.click(startButton());
    await waitFor(() => expect(api.agent.startSession).toHaveBeenCalled());
    // No resume of this computer's session, no model reported only here.
    expect(api.agent.startSession).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'h2', cwd: '/srv/app', harness: 'claude', title: 'Claude' });
  });

  it('a host that is not connected: nothing is asked of it, the dialog says the tab will wait, and Start hands the tab to the caller', async () => {
    presence('disconnected');
    show({ initialHost: 'h2', initialDirectory: '/srv/app', hosts: [HOSTS[0]!, { ...HOSTS[1]!, state: 'disconnected' }] });
    await waitFor(() => expect(document.querySelector('[data-agent-host-waits]')).toHaveTextContent(/build-box is not connected/));
    expect(document.querySelector('[data-agent-host-waits]')).toHaveTextContent(/tab opens and waits/);
    // Every agent can be chosen (what is installed there is not known), and nothing of that host is read.
    expect(screen.getByRole('radio', { name: 'Claude' })).toBeEnabled();
    expect(screen.queryByRole('combobox', { name: 'Approval' })).toBeNull();
    expect(screen.queryByRole('radio', { name: 'New session' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    fireEvent.click(startButton());
    await waitFor(() => expect(wait).toHaveBeenCalledWith('codex', 'h2', '/srv/app'));
    expect(screen.queryByRole('dialog', { name: 'New agent' })).toBeNull();
    for (const call of [api.agent.availability, api.agent.listSessions, api.agent.consentCheck, api.agent.startChoices]) {
      expect(call.mock.calls.filter((c) => c.includes('h2') || (c[3] as { hostId?: string } | undefined)?.hostId === 'h2')).toEqual([]);
    }
    expect(api.agent.consentRecord).not.toHaveBeenCalled();
    expect(api.agent.startSession).not.toHaveBeenCalled();
    expect(created).not.toHaveBeenCalled();
  });

  it('a caller that takes no waiting tab cannot start on a host that is not connected', async () => {
    presence('disconnected');
    api.agent.availability.mockImplementation(async (_p: string, hostId?: string) => {
      if (hostId === 'h2') throw new Error('agent-host-not-available: the project is not connected to that host');
      return { claude: { available: true } };
    });
    show({ initialHost: 'h2', initialDirectory: '/srv/app', onWait: undefined, hosts: [HOSTS[0]!, { ...HOSTS[1]!, state: 'disconnected' }] });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/not connected to that host/));
    expect(document.querySelector('[data-agent-host-waits]')).toBeNull();
    expect(startButton()).toBeDisabled();
    fireEvent.click(startButton());
    expect(api.agent.startSession).not.toHaveBeenCalled();
  });

  it('"New Codex in…": opens on the agent asked for', async () => {
    api.agent.availability.mockResolvedValue({ claude: { available: true }, codex: { available: true } });
    show({ initialHarness: 'codex' });
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Codex' })).toBeChecked());
  });
});

describe("New agent dialog: Anthropic's Claude Agent SDK not installed", () => {
  const OTHERS = { codex: { available: true }, pi: { available: true }, agy: { available: true } };
  const missing = { claude: { available: false, reason: 'SDK not installed', sdk: { status: 'missing' } }, ...OTHERS };

  it("says 'SDK not installed' beside Claude and offers Install; once installed Claude is offered", async () => {
    api.agent.availability.mockResolvedValueOnce(missing).mockResolvedValue({ claude: { available: true }, ...OTHERS });
    api.agent.installClaudeSdk.mockResolvedValue({ status: 'installed' });
    open();
    const claude = await screen.findByRole('radio', { name: 'Claude' });
    await waitFor(() => expect(claude).toBeDisabled());
    expect(claude).toHaveAccessibleDescription('(SDK not installed)');
    const box = document.querySelector('[data-claude-sdk-launcher]')!;
    expect(box).toHaveTextContent("Claude sessions need Anthropic's Claude Agent SDK");
    fireEvent.click(screen.getByRole('button', { name: 'Install Claude Agent SDK…' }));
    // Main asks in its own dialog: the renderer sends nothing to confirm with.
    await waitFor(() => expect(api.agent.installClaudeSdk).toHaveBeenCalledWith());
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Claude' })).toBeEnabled());
    expect(api.agent.availability).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[data-claude-sdk-launcher]')).toBeNull();
  });

  it('a cancelled or failed download says so and keeps Claude off; a failure offers Retry', async () => {
    api.agent.availability.mockResolvedValue({
      claude: { available: false, reason: 'SDK not installed', sdk: { status: 'failed', kind: 'offline', detail: '' } },
      ...OTHERS,
    });
    api.agent.installClaudeSdk.mockResolvedValue({ status: 'failed', kind: 'disk-full', detail: 'ENOSPC' });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry download' }));
    await screen.findByText(/not enough disk space/);
    expect(screen.getByRole('radio', { name: 'Claude' })).toBeDisabled();
    expect(api.agent.availability).toHaveBeenCalledTimes(1);
  });
});

describe('AgentLauncher: Grok, native by Start and in its terminal UI by Open in terminal (GT7, T29, T10)', () => {
  const GROK: AgentSessionInfo = { id: '01a26c9d-ae60-71a3-9155-e81e6ededac8', title: 'Grok work', updatedAt: NOW - 3_600_000 };
  const BARE: AgentSessionInfo = { id: '0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b', title: '0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b', updatedAt: NOW - 3_600_000 };
  const onOpen = vi.fn();
  beforeEach(() => {
    onOpen.mockReset().mockResolvedValue(undefined);
    api.agent.availability.mockResolvedValue({ claude: { available: true }, grok: { available: true } });
    api.agent.listSessions.mockResolvedValue([GROK, BARE]);
    window.localStorage.setItem(AGENT_DIALOG_STORAGE_KEY, JSON.stringify({ harness: 'grok' }));
  });
  const openGrok = async (shown: Record<string, string> = {}): Promise<void> => {
    render(<AgentLauncher projectId="p1" onCreated={created} shownSessions={shown} onShow={() => {}} onOpenInTerminal={onOpen} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent (experimental)' }));
    await screen.findByText('Grok work');
  };
  const terminalButton = () => screen.getByRole('button', { name: 'Open in terminal' });

  it('Start is the native start: the options are offered, the approval is the one fixed level, and the terminal is the other way in', async () => {
    await openGrok();
    expect(screen.getByRole('radio', { name: 'Grok' })).toBeChecked();
    const start = screen.getByRole('button', { name: 'Start' });
    await waitFor(() => expect(start).toBeEnabled());
    await waitFor(() => expect(terminalButton()).toBeEnabled());
    // Model and effort are asked like any harness's; grok has one approval level, said and not picked.
    expect(api.agent.startChoices).toHaveBeenCalledWith('p1', 'grok');
    expect(document.querySelector('[data-agent-options]')).not.toBeNull();
    expect(document.querySelector('[data-agent-approval-fixed]')).toHaveTextContent(GROK_APPROVAL_LINE);
    // Ask is not a promise about grok's own rules: said before the start, as the pane says it after.
    expect(document.querySelector('[data-agent-grok-approval-note]')).toHaveTextContent(GROK_APPROVAL_NOTE);
    expect(GROK_APPROVAL_NOTE).toMatch(/own permission rules .* can allow an action before it asks.*session is stopped/);
    expect(screen.queryByRole('combobox', { name: 'Approval' })).toBeNull();
    const note = document.querySelector('[data-agent-grok-note]')!;
    expect(note).toHaveTextContent(GROK_TERMINAL_LINE);
    fireEvent.click(start);
    await waitFor(() =>
      expect(api.agent.startSession).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', cwd: '/repo', harness: 'grok', title: 'Grok' }),
    );
    expect(onOpen).not.toHaveBeenCalled();
    // No approval is ever sent for grok: its level is main's.
    expect(api.agent.startSession.mock.calls[0]![0]).not.toHaveProperty('approval');
  });

  it('↵ starts the native session and opens no terminal', async () => {
    await openGrok();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start' })).toBeEnabled());
    fireEvent.keyDown(screen.getByRole('radio', { name: 'Grok' }), { key: 'Enter' });
    await waitFor(() => expect(api.agent.startSession).toHaveBeenCalledWith(expect.objectContaining({ harness: 'grok', cwd: '/repo' })));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('Start resumes the picked session natively, named by its title, or by the harness when it has none', async () => {
    await openGrok();
    fireEvent.click(screen.getByRole('radio', { name: /Grok work/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() =>
      expect(api.agent.startSession).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', cwd: '/repo', harness: 'grok', resume: GROK.id, title: 'Grok work' }),
    );
    cleanup();
    api.agent.startSession.mockClear();
    await openGrok();
    fireEvent.click(screen.getByRole('radio', { name: new RegExp(BARE.id) }));
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() =>
      expect(api.agent.startSession).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', cwd: '/repo', harness: 'grok', resume: BARE.id, title: 'Grok' }),
    );
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('Open in terminal opens the terminal, starts nothing native, and remembers grok only after it opened', async () => {
    window.localStorage.setItem(AGENT_DIALOG_STORAGE_KEY, JSON.stringify({ harness: 'claude' }));
    let finish: () => void = () => {};
    onOpen.mockImplementation(() => new Promise<void>((r) => (finish = r)));
    render(<AgentLauncher projectId="p1" onCreated={created} onOpenInTerminal={onOpen} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent (experimental)' }));
    await screen.findByRole('radio', { name: 'Grok' });
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Grok' })).toBeEnabled());
    fireEvent.click(screen.getByRole('radio', { name: 'Grok' }));
    await screen.findByText('Grok work');
    await waitFor(() => expect(terminalButton()).toBeEnabled());
    fireEvent.click(terminalButton());
    await waitFor(() => expect(onOpen).toHaveBeenCalledExactlyOnceWith('grok', '/repo', null, 'Grok'));
    expect(window.localStorage.getItem(AGENT_DIALOG_STORAGE_KEY)).toContain('claude');
    await act(async () => finish());
    expect(window.localStorage.getItem(AGENT_DIALOG_STORAGE_KEY)).toContain('grok');
    expect(api.agent.startSession).not.toHaveBeenCalled();
  });

  it('Open in terminal opens the picked session, named by its title, or by the harness when it has none', async () => {
    await openGrok();
    expect(screen.queryByRole('button', { name: 'Show archived' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: /Grok work/ }));
    fireEvent.click(terminalButton());
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('grok', '/repo', GROK.id, 'Grok work'));
    cleanup();
    await openGrok();
    fireEvent.click(screen.getByRole('radio', { name: new RegExp(BARE.id) }));
    fireEvent.click(terminalButton());
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('grok', '/repo', BARE.id, 'Grok'));
  });

  it('offers Show, and no second open, for a session a tab holds', async () => {
    await openGrok({ [GROK.id]: 'term:mux:e:w1' });
    fireEvent.click(screen.getByRole('radio', { name: /Grok work/ }));
    expect(screen.getByRole('button', { name: 'Show' })).toBeInTheDocument();
    expect(terminalButton()).toBeDisabled();
    // A grok tab has no view switch: the hint never points at one.
    expect(terminalButton().getAttribute('title')).toMatch(/show it there/);
    expect(terminalButton().getAttribute('title')).not.toMatch(/switch/);
    fireEvent.keyDown(screen.getByRole('radio', { name: /Grok work/ }), { key: 'Enter' });
    await act(async () => {});
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('shows the terminal-UI disclosure for an unapproved folder, records it first, and lists nothing before', async () => {
    api.agent.consentCheck.mockResolvedValue({ consented: false, path: '/repo' });
    render(<AgentLauncher projectId="p1" onCreated={created} onOpenInTerminal={onOpen} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent (experimental)' }));
    await waitFor(() => expect(document.querySelector('[data-consent-disclosure]')).toHaveTextContent('no sandbox'));
    expect(document.querySelector('[data-consent-disclosure]')).toHaveTextContent('are kept by grok');
    await waitFor(() => expect(terminalButton()).toBeEnabled());
    // Past the listing's debounce.
    await act(() => new Promise((r) => setTimeout(r, 400)));
    expect(api.agent.listSessions).not.toHaveBeenCalled();
    fireEvent.click(terminalButton());
    await waitFor(() => expect(onOpen).toHaveBeenCalled());
    expect(api.agent.consentRecord).toHaveBeenCalledWith('grok', '/repo', 'p1');
  });

  it('says the list could not be read, rather than showing none (T9)', async () => {
    api.agent.listSessions.mockRejectedValue(new Error('timed out'));
    render(<AgentLauncher projectId="p1" onCreated={created} onOpenInTerminal={onOpen} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent (experimental)' }));
    expect(await screen.findByText(/Could not list grok's earlier sessions: timed out/)).toBeInTheDocument();
    expect(screen.queryByText('No earlier sessions in this directory.')).toBeNull();
  });

  it('the older Cursor agent: Open in terminal only, Start unavailable with why, no list and no native option', async () => {
    const why = cursorAgentTerminalOnly('This computer');
    api.agent.availability.mockResolvedValue({ claude: { available: true }, grok: { available: true, terminalOnly: why } });
    render(<AgentLauncher projectId="p1" onCreated={created} onOpenInTerminal={onOpen} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent (experimental)' }));
    await waitFor(() => expect(document.querySelector('[data-agent-terminal-only]')).toHaveTextContent(why));
    expect(screen.getByRole('radio', { name: 'Grok' })).toBeChecked();
    const start = screen.getByRole('button', { name: 'Start' });
    expect(start).toBeDisabled();
    expect(start.getAttribute('title')).toBe(why);
    expect(document.querySelector('[data-agent-terminal-only-list]')).toHaveTextContent(CURSOR_AGENT_NO_LIST);
    expect(document.querySelector('[data-agent-sessions]')).toBeNull();
    expect(document.querySelector('[data-agent-options]')).toBeNull();
    expect(document.querySelector('[data-agent-grok-approval-note]')).toBeNull();
    // ↵ never starts a native session of it.
    fireEvent.keyDown(screen.getByRole('radio', { name: 'Grok' }), { key: 'Enter' });
    // Past the approval check (the listing waits for it) and the listing's debounce.
    await waitFor(() => expect(api.agent.consentCheck).toHaveBeenCalled());
    await act(() => new Promise((r) => setTimeout(r, 1000)));
    expect(api.agent.listSessions).not.toHaveBeenCalled();
    expect(api.agent.startSession).not.toHaveBeenCalled();
    await waitFor(() => expect(terminalButton()).toBeEnabled());
    fireEvent.click(terminalButton());
    await waitFor(() => expect(onOpen).toHaveBeenCalledExactlyOnceWith('grok', '/repo', null, 'Grok'));
    expect(api.agent.startSession).not.toHaveBeenCalled();
  });

  it('says why where the backend cannot run a harness window; the native Start is still there', async () => {
    render(<AgentLauncher projectId="p1" onCreated={created} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent (experimental)' }));
    await screen.findByText('Grok work');
    expect(screen.queryByRole('button', { name: 'Open in terminal' })).toBeNull();
    expect(document.querySelector('[data-agent-grok-note]')).toHaveTextContent('cannot run a harness in a terminal tab');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start' })).toBeEnabled());
  });
});
