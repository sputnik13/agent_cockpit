// @vitest-environment jsdom
/**
 * The line editor in a real agent pane (docs/design/ui-pane-keybindings.md): the key order (the `/` list, a queued
 * message's Up and the confirms before the line editor, Enter after it), kills and yanks through the edit seam into
 * the draft, recall of sent messages and the draft set aside, a recalled `/word` not opening the command list,
 * reverse search (Enter uses the match without sending, primary+Enter sends, Escape restores), the history recorded on
 * a send, and the System key set claiming nothing. jsdom runs as a platform other than macOS.
 */
import { describe, expect, it } from 'vitest';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { LOCAL, agentApi as api, flush, mountAgentPane, setupAgentPaneTest } from '../../testing/agentPaneHarness';
import type { AgentEvent, HarnessCapabilities } from '@shared/agent/types';
import { useComposerKeySetStore } from './keySetStore';
import { useDraftStore } from '../draftStore';
import { killRing } from './killRing';
import { usePromptHistoryStore } from './promptHistoryStore';

/** Main's side of the history, as the fake answers it: what `add` recorded, newest first. */
let stored: Record<string, string[]> = {};

setupAgentPaneTest({
  reset: () => {
    useDraftStore.setState({ byKey: {}, browseByKey: {} });
    usePromptHistoryStore.setState({ byProject: {} });
    killRing.clear();
    useComposerKeySetStore.setState({ keySet: 'readline', loaded: true });
    stored = {};
    api.promptHistory.list.mockReset();
    api.promptHistory.list.mockImplementation((projectId: string) => Promise.resolve([...(stored[projectId] ?? [])]));
    api.promptHistory.add.mockReset();
    api.promptHistory.add.mockImplementation((projectId: string, text: string) => {
      stored[projectId] = [text, ...(stored[projectId] ?? []).filter((t) => t !== text)];
      return Promise.resolve();
    });
  },
});

const session: AgentEvent = {
  type: 'session',
  sessionId: 'S',
  harness: 'claude',
  capabilities: { steer: false } as unknown as HarnessCapabilities,
  setup: { permissionMode: 'default', settingSources: [], mcp: [], notLoaded: [], unsupported: [] },
};

async function mount(extra: AgentEvent[] = [], commands: { name: string; description: string }[] = []) {
  const events: AgentEvent[] = [session, { type: 'status', state: 'idle' } as AgentEvent, ...extra];
  if (commands.length > 0) events.push({ type: 'commands', commands } as unknown as AgentEvent);
  return mountAgentPane(events, { settleMs: 30 });
}

const box = (r: ReturnType<typeof render>) => r.getByRole('textbox', { name: /Message to/ }) as HTMLTextAreaElement;

/** Put `marked` in the box (`|` the caret) as typing would. */
function typeIn(r: ReturnType<typeof render>, marked: string): HTMLTextAreaElement {
  const el = box(r);
  const caret = marked.indexOf('|');
  const text = marked.replace('|', '');
  fireEvent.change(el, { target: { value: text } });
  el.focus();
  el.setSelectionRange(caret < 0 ? text.length : caret, caret < 0 ? text.length : caret);
  return el;
}

const ctrl = (r: ReturnType<typeof render>, key: string): boolean => fireEvent.keyDown(box(r), { key, ctrlKey: true });
const draftOf = (): string => useDraftStore.getState().byKey[`${LOCAL}\u0000ag`] ?? Object.values(useDraftStore.getState().byKey)[0] ?? '';

async function send(r: ReturnType<typeof render>, text: string): Promise<void> {
  typeIn(r, text);
  fireEvent.keyDown(box(r), { key: 'Enter' });
  await flush();
}

describe('editing keys in the message box', () => {
  it('Ctrl+K cuts to the end of the line and Ctrl+Y puts it back, both reaching the draft', async () => {
    const r = await mount();
    typeIn(r, 'keep| this away');
    expect(ctrl(r, 'k')).toBe(false); // prevented: the line editor took it
    expect(box(r).value).toBe('keep');
    expect(draftOf()).toBe('keep');
    typeIn(r, '|keep');
    ctrl(r, 'y');
    expect(box(r).value).toBe(' this awaykeep');
    expect(draftOf()).toBe(' this awaykeep');
  });

  it('consecutive kills join, so one Ctrl+Y restores them all', async () => {
    const r = await mount();
    typeIn(r, 'one\ntwo|');
    ctrl(r, 'u'); // "two"
    ctrl(r, 'u'); // the line break
    ctrl(r, 'u'); // "one"
    expect(box(r).value).toBe('');
    ctrl(r, 'y');
    expect(box(r).value).toBe('one\ntwo');
  });

  it('Alt+Y right after a yank replaces it with the older kill and says which', async () => {
    const r = await mount();
    typeIn(r, 'first|');
    fireEvent.keyDown(box(r), { key: 'Backspace', altKey: true });
    fireEvent.keyDown(box(r), { key: 'x' }); // ends the run
    typeIn(r, 'second|');
    fireEvent.keyDown(box(r), { key: 'Backspace', altKey: true });
    fireEvent.keyDown(box(r), { key: 'x' });
    typeIn(r, '|');
    ctrl(r, 'y');
    expect(box(r).value).toBe('second');
    fireEvent.keyDown(box(r), { key: 'y', altKey: true });
    expect(box(r).value).toBe('first');
    expect(r.container.querySelector('[data-composer-status]')).toHaveTextContent('Kill 2 of 2');
    fireEvent.keyDown(box(r), { key: 'ArrowLeft' });
    expect(r.container.querySelector('[data-composer-status]')).toHaveTextContent('');
  });

  it('moves the caret by line and character, deletes, and Ctrl+J makes a new line without sending', async () => {
    const r = await mount();
    const el = typeIn(r, 'ab|cd');
    ctrl(r, 'e');
    expect(el.selectionStart).toBe(4);
    ctrl(r, 'b');
    expect(el.selectionStart).toBe(3);
    ctrl(r, 'd');
    expect(el.value).toBe('abc');
    ctrl(r, 'h');
    expect(el.value).toBe('ab');
    ctrl(r, 'j');
    expect(el.value).toBe('ab\n');
    expect(api.agent.send).not.toHaveBeenCalled();
  });

  it('off macOS Ctrl+A, Ctrl+T and Ctrl+W are left as they were', async () => {
    const r = await mount();
    typeIn(r, 'some words|');
    expect(ctrl(r, 'a')).toBe(true);
    expect(ctrl(r, 't')).toBe(true);
    expect(ctrl(r, 'w')).toBe(true);
    expect(box(r).value).toBe('some words');
  });

  it('the System key set claims nothing', async () => {
    useComposerKeySetStore.setState({ keySet: 'system', loaded: true });
    const r = await mount();
    typeIn(r, 'keep| this');
    expect(ctrl(r, 'k')).toBe(true);
    expect(ctrl(r, 'r')).toBe(true);
    expect(box(r).value).toBe('keep this');
    expect(r.queryByRole('searchbox')).toBeNull();
    expect(r.getByRole('button', { name: 'Composer keys: system' })).toBeInTheDocument();
  });

  it('typing still reaches the draft and Enter still sends', async () => {
    const r = await mount();
    await send(r, 'plain message');
    expect(api.agent.send).toHaveBeenCalledWith({ projectId: LOCAL, agentId: 'ag' }, 'plain message');
  });
});

describe('sent messages', () => {
  it('a send is recorded for the project, and Up in an empty box recalls it', async () => {
    const r = await mount();
    await send(r, 'fix the build');
    expect(api.promptHistory.add).toHaveBeenCalledWith(LOCAL, 'fix the build');
    expect(box(r).value).toBe('');
    expect(fireEvent.keyDown(box(r), { key: 'ArrowUp' })).toBe(false);
    expect(box(r).value).toBe('fix the build');
  });

  it('the draft is set aside on recall, said under the box, and Down past the newest brings it back', async () => {
    stored[LOCAL] = ['newer', 'older'];
    const r = await mount();
    await flush();
    typeIn(r, 'my draft');
    // The caret is on the first line and, without layout, on its top row.
    fireEvent.keyDown(box(r), { key: 'ArrowUp' });
    expect(box(r).value).toBe('newer');
    expect(r.container.querySelector('[data-composer-status]')).toHaveTextContent('Draft set aside · Down to restore');
    fireEvent.keyDown(box(r), { key: 'ArrowUp' });
    expect(box(r).value).toBe('older');
    fireEvent.keyDown(box(r), { key: 'ArrowDown' });
    fireEvent.keyDown(box(r), { key: 'ArrowDown' });
    expect(box(r).value).toBe('my draft');
    expect(r.container.querySelector('[data-composer-status]')).toHaveTextContent('');
  });

  it('Up below the first line is an ordinary caret move', async () => {
    stored[LOCAL] = ['earlier'];
    const r = await mount();
    await flush();
    typeIn(r, 'line one\nline| two');
    expect(fireEvent.keyDown(box(r), { key: 'ArrowUp' })).toBe(true);
    expect(box(r).value).toBe('line one\nline two');
  });

  it('a recalled slash command does not open the command list; typing does', async () => {
    stored[LOCAL] = ['/review'];
    const r = await mount([], [{ name: 'review', description: 'Review the changes' }]);
    await flush();
    fireEvent.keyDown(box(r), { key: 'ArrowUp' });
    expect(box(r).value).toBe('/review');
    expect(r.queryByRole('listbox', { name: 'Commands and skills' })).toBeNull();
    typeIn(r, '/revie');
    expect(r.getByRole('listbox', { name: 'Commands and skills' })).toBeInTheDocument();
  });

  it('with the command list open its keys win over recall', async () => {
    stored[LOCAL] = ['earlier'];
    const r = await mount([], [{ name: 'review', description: 'r' }, { name: 'rename', description: 'n' }]);
    await flush();
    typeIn(r, '/re');
    fireEvent.keyDown(box(r), { key: 'ArrowUp' });
    expect(box(r).value).toBe('/re');
  });

  it('with messages queued, Up in an empty box takes the newest back, never a sent message', async () => {
    stored[LOCAL] = ['earlier'];
    api.agent.cancelQueued.mockResolvedValue('queued text');
    const r = await mount([
      { type: 'status', state: 'running' } as AgentEvent,
      { type: 'queue', items: [{ id: 'q1', text: 'queued text' }] } as unknown as AgentEvent,
    ]);
    await flush();
    fireEvent.keyDown(box(r), { key: 'ArrowUp' });
    await flush();
    expect(api.agent.cancelQueued).toHaveBeenCalledTimes(1);
    expect(box(r).value).toBe('queued text');
  });
});

describe('sent messages while a queued message is being taken back', () => {
  it('a second Up in the empty box recalls nothing', async () => {
    stored[LOCAL] = ['earlier'];
    api.agent.cancelQueued.mockReturnValue(new Promise(() => {}));
    const r = await mount([
      { type: 'status', state: 'running' } as AgentEvent,
      { type: 'queue', items: [{ id: 'q1', text: 'queued text' }] } as unknown as AgentEvent,
    ]);
    await flush();
    fireEvent.keyDown(box(r), { key: 'ArrowUp' });
    expect(fireEvent.keyDown(box(r), { key: 'ArrowUp' })).toBe(true);
    expect(box(r).value).toBe('');
  });
});

describe('reverse search', () => {
  it('while the box previews a match, Enter in the box sends nothing', async () => {
    stored[LOCAL] = ['run tests'];
    const r = await mount();
    await flush();
    ctrl(r, 'r');
    await flush();
    fireEvent.keyDown(box(r), { key: 'Enter' });
    await flush();
    expect(api.agent.send).not.toHaveBeenCalled();
  });

  it('Ctrl+R opens the search, typing narrows, Enter puts the match in the box without sending', async () => {
    stored[LOCAL] = ['deploy staging', 'fix the Build', 'run tests'];
    const r = await mount();
    await flush();
    typeIn(r, 'half typed');
    expect(ctrl(r, 'r')).toBe(false);
    await flush();
    const field = r.getByRole('searchbox', { name: 'Search sent messages in this project' }) as HTMLInputElement;
    expect(document.activeElement).toBe(field);
    // An empty query shows the newest; the box previews it read-only.
    expect(box(r).value).toBe('deploy staging');
    expect(box(r)).toHaveAttribute('readonly');
    fireEvent.change(field, { target: { value: 'build' } });
    expect(box(r).value).toBe('fix the Build');
    expect(r.container.querySelector('[data-composer-search-count]')).toHaveTextContent('1 of 1');
    fireEvent.keyDown(field, { key: 'Enter' });
    await flush();
    expect(r.queryByRole('searchbox')).toBeNull();
    expect(box(r).value).toBe('fix the Build');
    expect(draftOf()).toBe('fix the Build');
    expect(document.activeElement).toBe(box(r));
    expect(api.agent.send).not.toHaveBeenCalled();
  });

  it('Escape closes the search and restores the draft exactly', async () => {
    stored[LOCAL] = ['something'];
    const r = await mount();
    await flush();
    typeIn(r, 'my draft');
    ctrl(r, 'r');
    await flush();
    fireEvent.keyDown(r.getByRole('searchbox'), { key: 'Escape' });
    await flush();
    expect(r.queryByRole('searchbox')).toBeNull();
    expect(box(r).value).toBe('my draft');
    expect(document.activeElement).toBe(box(r));
  });

  it('primary+Enter uses the match and sends it', async () => {
    stored[LOCAL] = ['run tests'];
    const r = await mount();
    await flush();
    ctrl(r, 'r');
    await flush();
    fireEvent.keyDown(r.getByRole('searchbox'), { key: 'Enter', ctrlKey: true });
    await flush();
    expect(api.agent.send).toHaveBeenCalledWith({ projectId: LOCAL, agentId: 'ag' }, 'run tests');
  });

  it('says "No match" and keeps the last match; Ctrl+R and Ctrl+S walk older and newer', async () => {
    stored[LOCAL] = ['b fix', 'a fix'];
    const r = await mount();
    await flush();
    ctrl(r, 'r');
    await flush();
    const field = r.getByRole('searchbox');
    fireEvent.change(field, { target: { value: 'fix' } });
    expect(box(r).value).toBe('b fix');
    fireEvent.keyDown(field, { key: 'r', ctrlKey: true });
    expect(box(r).value).toBe('a fix');
    fireEvent.keyDown(field, { key: 's', ctrlKey: true });
    expect(box(r).value).toBe('b fix');
    fireEvent.change(field, { target: { value: 'fixz' } });
    expect(r.container.querySelector('[data-composer-search-count]')).toHaveTextContent('No match');
    expect(box(r).value).toBe('b fix');
  });

  it('with nothing sent yet it says so', async () => {
    const r = await mount();
    ctrl(r, 'r');
    await flush();
    expect(r.container.querySelector('[data-composer-search-excerpt]')).toHaveTextContent('No sent messages in this project yet');
  });

  it('closes when the pane is no longer the shown tab', async () => {
    stored[LOCAL] = ['x'];
    const r = await mount();
    await flush();
    typeIn(r, 'draft');
    ctrl(r, 'r');
    await flush();
    const { AgentPane } = await import('../AgentPane');
    r.rerender(<AgentPane projectId={LOCAL} agentId="ag" active={false} />);
    await flush();
    expect(r.queryByRole('searchbox')).toBeNull();
    expect(box(r).value).toBe('draft');
  });
});

describe('the Keys button and the cheat sheet', () => {
  it('F1 opens "Composer keys" and Escape returns the keyboard to the box', async () => {
    const r = await mount();
    box(r).focus();
    fireEvent.keyDown(box(r), { key: 'F1' });
    await flush();
    const dialog = r.getByRole('dialog', { name: 'Composer keys' });
    expect(dialog).toHaveTextContent('In a message box only. Terminal panes are unchanged.');
    // Off macOS the keys that stay the platform's are listed as off, with why.
    expect(dialog.querySelector('[data-composer-key="line-start"]')).toHaveAttribute('data-composer-key-on', 'false');
    expect(dialog.querySelector('[data-composer-key="kill-word-back-ws"]')).toHaveTextContent('Closes the agent tab');
    await act(async () => {
      fireEvent.keyDown(document.activeElement ?? dialog, { key: 'Escape' });
    });
    await flush();
    expect(r.queryByRole('dialog')).toBeNull();
    // Radix returns focus a task after the dialog closed.
    await waitFor(() => expect(document.activeElement).toBe(box(r)));
  });

  it('the button names the key set and opens the sheet', async () => {
    const r = await mount();
    fireEvent.click(r.getByRole('button', { name: 'Composer keys: readline' }));
    await flush();
    expect(r.getByRole('dialog', { name: 'Composer keys' })).toBeInTheDocument();
  });
});

describe('nothing sends the draft a search hides', () => {
  it('the Send button is off and Enter or primary+Enter in the box send nothing while the match is previewed', async () => {
    stored[LOCAL] = ['run tests'];
    const r = await mount();
    await flush();
    typeIn(r, 'my hidden draft');
    expect(r.getByRole('button', { name: 'Send' })).toBeEnabled();
    ctrl(r, 'r');
    await flush();
    expect(box(r).value).toBe('run tests');
    const sendButton = r.getByRole('button', { name: 'Send' });
    expect(sendButton).toBeDisabled();
    fireEvent.click(sendButton);
    fireEvent.keyDown(box(r), { key: 'Enter' });
    fireEvent.keyDown(box(r), { key: 'Enter', ctrlKey: true });
    await flush();
    expect(api.agent.send).not.toHaveBeenCalled();
    // The search's own primary+Enter still sends, and it sends the match.
    fireEvent.keyDown(r.getByRole('searchbox'), { key: 'Enter', ctrlKey: true });
    await flush();
    expect(api.agent.send).toHaveBeenCalledTimes(1);
    expect(api.agent.send).toHaveBeenCalledWith({ projectId: LOCAL, agentId: 'ag' }, 'run tests');
  });

  it('the `/` list of the hidden draft is not shown and takes no key while the match is previewed', async () => {
    stored[LOCAL] = ['run tests'];
    const r = await mount([], [{ name: 'review', description: 'r' }, { name: 'rename', description: 'n' }]);
    await flush();
    typeIn(r, '/re');
    expect(r.getByRole('listbox', { name: 'Commands and skills' })).toBeInTheDocument();
    ctrl(r, 'r');
    await flush();
    expect(r.queryByRole('listbox', { name: 'Commands and skills' })).toBeNull();
    fireEvent.keyDown(box(r), { key: 'Tab' });
    fireEvent.keyDown(box(r), { key: 'Enter' });
    await flush();
    expect(api.agent.send).not.toHaveBeenCalled();
    fireEvent.keyDown(r.getByRole('searchbox'), { key: 'Escape' });
    await flush();
    expect(box(r).value).toBe('/re');
  });
});

describe('the set-aside draft survives a remount', () => {
  it('after a project switch (the pane unmounted and mounted again) Down still brings the draft back', async () => {
    stored[LOCAL] = ['newer', 'older'];
    let r = await mount();
    await flush();
    typeIn(r, 'my draft');
    fireEvent.keyDown(box(r), { key: 'ArrowUp' });
    expect(box(r).value).toBe('newer');
    r.unmount();
    r = await mount();
    await flush();
    expect(box(r).value).toBe('newer');
    expect(r.container.querySelector('[data-composer-status]')).toHaveTextContent('Draft set aside · Down to restore');
    box(r).focus();
    box(r).setSelectionRange(5, 5);
    fireEvent.keyDown(box(r), { key: 'ArrowDown' });
    expect(box(r).value).toBe('my draft');
    expect(draftOf()).toBe('my draft');
  });

  it('a recalled /command mounted again opens no command list, so Down still brings the draft back', async () => {
    stored[LOCAL] = ['/review'];
    const commands = [{ name: 'review', description: 'Review the changes' }];
    let r = await mount([], commands);
    await flush();
    typeIn(r, 'my draft');
    fireEvent.keyDown(box(r), { key: 'ArrowUp' });
    expect(box(r).value).toBe('/review');
    r.unmount();
    r = await mount([], commands);
    await flush();
    expect(r.queryByRole('listbox', { name: 'Commands and skills' })).toBeNull();
    box(r).focus();
    box(r).setSelectionRange(7, 7);
    fireEvent.keyDown(box(r), { key: 'ArrowDown' });
    expect(box(r).value).toBe('my draft');
  });

  it('accepting a search match over a draft sets the draft aside the same way, across a remount', async () => {
    stored[LOCAL] = ['run tests'];
    let r = await mount();
    await flush();
    typeIn(r, 'half typed');
    ctrl(r, 'r');
    await flush();
    fireEvent.keyDown(r.getByRole('searchbox'), { key: 'Enter' });
    await flush();
    expect(box(r).value).toBe('run tests');
    expect(r.container.querySelector('[data-composer-status]')).toHaveTextContent('Draft set aside · Down to restore');
    r.unmount();
    r = await mount();
    await flush();
    box(r).focus();
    box(r).setSelectionRange(9, 9);
    fireEvent.keyDown(box(r), { key: 'ArrowDown' });
    expect(box(r).value).toBe('half typed');
  });

  it('editing the recalled message ends it: nothing comes back over the newer text, after a remount too', async () => {
    stored[LOCAL] = ['newer'];
    let r = await mount();
    await flush();
    typeIn(r, 'my draft');
    fireEvent.keyDown(box(r), { key: 'ArrowUp' });
    typeIn(r, 'newer, edited');
    expect(r.container.querySelector('[data-composer-status]')).toHaveTextContent('');
    r.unmount();
    r = await mount();
    await flush();
    box(r).focus();
    fireEvent.keyDown(box(r), { key: 'ArrowDown' });
    expect(box(r).value).toBe('newer, edited');
    expect(useDraftStore.getState().browseByKey).toEqual({});
  });

  it('a send ends it, and primary+Enter in the search gives the set-aside draft back after sending the match', async () => {
    stored[LOCAL] = ['run tests'];
    const r = await mount();
    await flush();
    typeIn(r, 'my draft');
    ctrl(r, 'r');
    await flush();
    fireEvent.keyDown(r.getByRole('searchbox'), { key: 'Enter', ctrlKey: true });
    await flush();
    expect(api.agent.send).toHaveBeenCalledWith({ projectId: LOCAL, agentId: 'ag' }, 'run tests');
    expect(box(r).value).toBe('my draft');
    expect(useDraftStore.getState().browseByKey).toEqual({});
  });
});
