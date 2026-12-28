// @vitest-environment jsdom
/** UT8 (command into a terminal tab) and UT9 (selection into a composer): the approval card, the choosers, their keyboard. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

const api = vi.hoisted(() => ({ approve: vi.fn(), decline: vi.fn() }));
vi.mock('../providerClient', () => ({ agentCockpit: { agent: api } }));

import type { AgentApproval } from '@shared/agent/fold';
import { PendingStack } from '../agent/PendingCards';
import { AskAgentChooser, TypeInTerminalChooser } from './HandoffChoosers';
import {
  MULTILINE_MESSAGE,
  registerHandoffHost,
  type HandoffHost,
  type HandoffResult,
} from './handoff';

const approval = (over: Partial<AgentApproval> = {}): AgentApproval => ({
  type: 'approval',
  requestId: 'r1',
  kind: 'command',
  title: 'Claude wants to use Bash',
  detail: '{"command":"git status"}',
  command: 'git status',
  choices: [
    { id: 'once', label: 'Allow once', scope: 'once' },
    { id: 'deny', label: 'Deny', scope: 'deny' },
  ],
  ...over,
});

interface Fake {
  host: HandoffHost;
  typeInTerminal: ReturnType<typeof vi.fn>;
  attachToAgent: ReturnType<typeof vi.fn>;
  tabs: { id: string; label: string; active: boolean }[];
  agents: { agentId: string; label: string; harness: 'claude' | 'codex' | null }[];
  notify(): void;
  canStart: boolean;
  dirs: Record<string, string | null>;
  /** The source each terminal listing was asked for. */
  sources: ({ agentId: string } | undefined)[];
  /** What the host says about terminal tabs it does not list. */
  note: string | null;
}

function fakeHost(): Fake {
  const listeners = new Set<() => void>();
  const typeInTerminal = vi.fn<HandoffHost['typeInTerminal']>(async () => ({ ok: true }));
  const attachToAgent = vi.fn<HandoffHost['attachToAgent']>(async () => ({ ok: true }));
  const fake: Fake = {
    tabs: [
      { id: 'term:mux:e:w1', label: 'server', active: true },
      { id: 'term:mux:e:w2', label: 'logs', active: false },
    ],
    agents: [
      { agentId: 'a1', label: 'Fix login', harness: 'claude' },
      { agentId: 'a2', label: 'Review', harness: 'codex' },
    ],
    canStart: true,
    dirs: { a1: '/repo/sub' },
    sources: [],
    note: null,
    typeInTerminal,
    attachToAgent,
    notify: () => listeners.forEach((l) => l()),
    host: {
      terminalTabs: (source) => {
        fake.sources.push(source);
        return fake.tabs;
      },
      terminalHostNote: (source) => {
        fake.sources.push(source);
        return fake.note;
      },
      agentTabs: () => fake.agents,
      activeTerminalLabel: () => 'server',
      agentDirectory: (id) => fake.dirs[id] ?? null,
      canStartAgent: () => fake.canStart,
      typeInTerminal,
      attachToAgent,
      subscribe: (l) => {
        listeners.add(l);
        return () => void listeners.delete(l);
      },
    },
  };
  return fake;
}

let fake: Fake;
let off: () => void;
beforeEach(() => {
  api.approve.mockReset().mockResolvedValue(undefined);
  api.decline.mockReset().mockResolvedValue(undefined);
  fake = fakeHost();
  off = registerHandoffHost('p1', fake.host);
});
afterEach(() => {
  off();
  cleanup();
});

const card = (a: AgentApproval) => (
  <PendingStack target={{ projectId: 'p1', agentId: 'a1' }} pending={[a]} name="Claude" where={{ host: null, dir: '/repo' }} denyWithMessage onError={() => {}} />
);
const typeBtn = () => screen.getByRole('button', { name: 'Type in terminal tab' });

describe('UT8: Type in terminal tab on an approval card', () => {
  it('is offered for a command approval that carries command text, and for nothing else', () => {
    const offered = (a: AgentApproval): boolean => {
      const { unmount } = render(card(a));
      const found = screen.queryByRole('button', { name: 'Type in terminal tab' }) !== null;
      unmount();
      return found;
    };
    expect(offered(approval())).toBe(true);
    expect(offered(approval({ kind: 'tool' }))).toBe(false);
    expect(offered(approval({ kind: 'file-change' }))).toBe(false);
    // An older host reports no command text: no action, never a guess from the display text.
    const { command: _drop, ...older } = approval();
    expect(offered(older as AgentApproval)).toBe(false);
  });

  it('opens a chooser of the live terminal tabs by their strip labels plus New terminal, and says what typing into a program does', async () => {
    render(card(approval()));
    fireEvent.click(typeBtn());
    const dialog = await screen.findByRole('dialog', { name: 'Type in terminal tab' });
    const list = within(dialog).getByRole('listbox', { name: 'Terminal tabs' });
    expect(within(list).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'servershowing now',
      'logs',
      'New terminalOpens a terminal tab in /repo/sub',
    ]);
    expect(dialog).toHaveTextContent('arrives as keystrokes');
    expect(dialog).toHaveTextContent('not run');
    expect(dialog.querySelector('[data-handoff-command]')).toHaveTextContent('git status');
    // The agent's working directory is shown.
    expect(dialog.querySelector('[data-handoff-directory]')).toHaveTextContent('/repo/sub');
  });

  it('lists the terminal tabs of the AGENT the command comes from, and says which host they are on when others are left out', async () => {
    fake.note = 'Only terminal tabs on host-b are listed: the agent runs there, and the paths in its command are paths on that host.';
    render(card(approval()));
    fireEvent.click(typeBtn());
    const dialog = await screen.findByRole('dialog', { name: 'Type in terminal tab' });
    // The host is asked for the tabs of this card's agent, never for every terminal tab of the project.
    expect(fake.sources.length).toBeGreaterThan(0);
    expect(fake.sources.every((source) => source?.agentId === 'a1')).toBe(true);
    expect(dialog.querySelector('[data-handoff-host-note]')).toHaveTextContent('Only terminal tabs on host-b are listed');
  });

  it('says nothing about hosts when every terminal tab is listed', async () => {
    render(card(approval()));
    fireEvent.click(typeBtn());
    const dialog = await screen.findByRole('dialog', { name: 'Type in terminal tab' });
    expect(dialog.querySelector('[data-handoff-host-note]')).toBeNull();
  });

  it('says so when the agent\'s directory is unknown (and New terminal does not claim one)', async () => {
    fake.dirs = {};
    render(card(approval()));
    fireEvent.click(typeBtn());
    const dialog = await screen.findByRole('dialog', { name: 'Type in terminal tab' });
    expect(dialog.querySelector('[data-handoff-directory]')).toHaveTextContent('not known');
    expect(screen.getByRole('option', { name: /^New terminal/ })).toHaveTextContent('not known');
  });

  it('typing into a chosen tab sends the exact command, closes the chooser, and leaves the approval unanswered', async () => {
    render(card(approval({ command: 'echo "a  b" && ls' })));
    fireEvent.click(typeBtn());
    fireEvent.click(await screen.findByRole('option', { name: /^logs/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fake.typeInTerminal).toHaveBeenCalledExactlyOnceWith({ tabId: 'term:mux:e:w2' }, 'echo "a  b" && ls', { agentId: 'a1' });
    expect(api.approve).not.toHaveBeenCalled();
    expect(api.decline).not.toHaveBeenCalled();
    // The card still waits: its answer buttons are live.
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeEnabled();
  });

  it('New terminal asks the host for a new tab', async () => {
    render(card(approval()));
    fireEvent.click(typeBtn());
    fireEvent.click(await screen.findByRole('option', { name: /^New terminal/ }));
    await waitFor(() => expect(fake.typeInTerminal).toHaveBeenCalledWith('new', 'git status', { agentId: 'a1' }));
  });

  it('a multi-line command is refused with the clear message, opens no chooser, and answers nothing', () => {
    render(card(approval({ command: 'echo one\nrm -rf x' })));
    fireEvent.click(typeBtn());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(MULTILINE_MESSAGE)).toBeInTheDocument();
    expect(fake.typeInTerminal).not.toHaveBeenCalled();
    expect(api.approve).not.toHaveBeenCalled();
  });

  it('a tab closed between choosing and sending is reported in the chooser, which stays open for another choice', async () => {
    fake.typeInTerminal.mockResolvedValueOnce({ ok: false, reason: 'tab-gone', message: 'That terminal tab was closed. Choose another one.' });
    render(card(approval()));
    fireEvent.click(typeBtn());
    fireEvent.click(await screen.findByRole('option', { name: /^logs/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That terminal tab was closed');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    // The list follows the host: the closed tab is gone, and a second choice goes through.
    act(() => {
      fake.tabs = fake.tabs.filter((t) => !t.id.endsWith('w2'));
      fake.notify();
    });
    expect(screen.queryByRole('option', { name: /^logs/ })).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: /^server/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fake.typeInTerminal).toHaveBeenLastCalledWith({ tabId: 'term:mux:e:w1' }, 'git status', { agentId: 'a1' });
  });

  it('the chooser re-checks the command when it sends, whatever the card checked', async () => {
    const { rerender } = render(
      <TypeInTerminalChooser projectId="p1" command="git status" open onOpenChange={() => {}} />,
    );
    await screen.findByRole('dialog');
    rerender(<TypeInTerminalChooser projectId="p1" command={'a\nb'} open onOpenChange={() => {}} />);
    fireEvent.click(await screen.findByRole('option', { name: /^logs/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('more than one line');
    expect(fake.typeInTerminal).not.toHaveBeenCalled();
  });

  it('says so when the workspace is not mounted', () => {
    off();
    render(card(approval()));
    fireEvent.click(typeBtn());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(/not available/)).toBeInTheDocument();
    off = registerHandoffHost('p1', fake.host);
  });
});

describe('C: chooser keyboard and focus (Radix dialog + listbox)', () => {
  it('opens with focus on the first option; ArrowDown/ArrowUp/Home/End move it; Enter chooses', async () => {
    render(card(approval()));
    fireEvent.click(typeBtn());
    const opts = await screen.findAllByRole('option');
    await waitFor(() => expect(opts[0]).toHaveFocus());
    fireEvent.keyDown(opts[0]!, { key: 'ArrowDown' });
    expect(opts[1]).toHaveFocus();
    expect(opts[1]).toHaveAttribute('tabindex', '0');
    expect(opts[0]).toHaveAttribute('tabindex', '-1');
    fireEvent.keyDown(opts[1]!, { key: 'End' });
    expect(opts[2]).toHaveFocus();
    fireEvent.keyDown(opts[2]!, { key: 'ArrowDown' });
    expect(opts[2]).toHaveFocus(); // no wrap past the end
    fireEvent.keyDown(opts[2]!, { key: 'Home' });
    expect(opts[0]).toHaveFocus();
    fireEvent.keyDown(opts[0]!, { key: 'ArrowUp' });
    expect(opts[0]).toHaveFocus();
    fireEvent.keyDown(opts[0]!, { key: 'ArrowDown' });
    // A button's own Enter/Space activation is a click.
    fireEvent.click(opts[1]!);
    await waitFor(() => expect(fake.typeInTerminal).toHaveBeenCalledWith({ tabId: 'term:mux:e:w2' }, 'git status', { agentId: 'a1' }));
  });

  it('Escape closes without sending and returns focus to the button that opened it', async () => {
    render(card(approval()));
    typeBtn().focus();
    fireEvent.click(typeBtn());
    await screen.findByRole('dialog');
    fireEvent.keyDown(screen.getAllByRole('option')[0]!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(typeBtn()).toHaveFocus());
    expect(fake.typeInTerminal).not.toHaveBeenCalled();
  });

  it('Cancel closes without sending', async () => {
    render(card(approval()));
    fireEvent.click(typeBtn());
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fake.typeInTerminal).not.toHaveBeenCalled();
  });

  it('is modal: the dialog is named, and the rest of the page is hidden from assistive technology while it is open', async () => {
    render(card(approval()));
    fireEvent.click(typeBtn());
    const dialog = await screen.findByRole('dialog', { name: 'Type in terminal tab' });
    expect(dialog).toHaveAccessibleDescription(/not run/);
    expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull(); // aria-hidden outside the dialog
  });
});

describe('UT9: Ask an agent chooser', () => {
  const request = (text: string, label = 'server') => ({ seq: 1, projectId: 'p1', text, sourceLabel: label });

  it('lists the agent tabs and the two new-session choices, and says what is attached', async () => {
    render(<AskAgentChooser request={request('error: boom')} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog', { name: 'Ask an agent' });
    expect(within(dialog).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Fix loginClaude',
      'ReviewCodex',
      'New Claude sessionOpens a tab in this directory; asks first if the directory is new to it',
      'New Codex sessionOpens a tab in this directory; asks first if the directory is new to it',
    ]);
    expect(dialog.querySelector('[data-handoff-size]')).toHaveTextContent('11 characters from "server"');
    expect(dialog).toHaveTextContent('Nothing is sent');
  });

  it('attaches the quoted block to the chosen tab, appending nothing else, then closes', async () => {
    const onClose = vi.fn();
    render(<AskAgentChooser request={request('error: boom\nat x')} onClose={onClose} />);
    fireEvent.click(await screen.findByRole('option', { name: /^Review/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(fake.attachToAgent).toHaveBeenCalledExactlyOnceWith(
      { agentId: 'a2' },
      'Terminal output from "server":\n```\nerror: boom\nat x\n```\n\n',
    );
  });

  it('a new session choice passes the harness', async () => {
    render(<AskAgentChooser request={request('x')} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('option', { name: /^New Codex session/ }));
    await waitFor(() => expect(fake.attachToAgent).toHaveBeenCalledWith({ newHarness: 'codex' }, expect.stringContaining('```')));
  });

  it('offers no new session where none can be started (a remote project)', async () => {
    fake.canStart = false;
    render(<AskAgentChooser request={request('x')} onClose={() => {}} />);
    await screen.findByRole('dialog');
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Fix loginClaude', 'ReviewCodex']);
  });

  it('with no agent tab and none startable, says so rather than showing an empty list', async () => {
    fake.canStart = false;
    fake.agents = [];
    render(<AskAgentChooser request={request('x')} onClose={() => {}} />);
    expect(await screen.findByRole('status')).toHaveTextContent('no agent tab');
  });

  it('refuses a whitespace-only selection: a message and no choices', async () => {
    render(<AskAgentChooser request={request('  \n\t ')} onClose={() => {}} />);
    await screen.findByRole('dialog');
    expect(screen.getByRole('alert')).toHaveTextContent('nothing is selected');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
  });

  it('warns before choosing when the selection is over the limit, and the block it sends says so', async () => {
    const big = 'x'.repeat(20_000);
    render(<AskAgentChooser request={request(big)} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.querySelector('[data-handoff-size]')).toHaveTextContent('only the first 16,000');
    fireEvent.click(screen.getByRole('option', { name: /^Fix login/ }));
    await waitFor(() => expect(fake.attachToAgent).toHaveBeenCalled());
    const block = fake.attachToAgent.mock.calls[0]![1] as string;
    expect(block.split('\n')[0]).toBe('Terminal output from "server" (cut: the first 16,000 of 20,000 characters):');
    expect(block.length).toBeLessThan(16_200);
  });

  it('shows the host\'s refusal (the agent tab closed) and stays open', async () => {
    fake.attachToAgent.mockResolvedValueOnce({ ok: false, reason: 'tab-gone', message: 'That agent tab was closed. Choose another one.' } satisfies HandoffResult);
    const onClose = vi.fn();
    render(<AskAgentChooser request={request('x')} onClose={onClose} />);
    fireEvent.click(await screen.findByRole('option', { name: /^Fix login/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('agent tab was closed');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Escape closes it and attaches nothing', async () => {
    const onClose = vi.fn();
    render(<AskAgentChooser request={request('x')} onClose={onClose} />);
    fireEvent.keyDown((await screen.findAllByRole('option'))[0]!, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(fake.attachToAgent).not.toHaveBeenCalled();
  });
});
