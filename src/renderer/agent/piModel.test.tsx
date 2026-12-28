// @vitest-environment jsdom
/**
 * Pi's model picker and its typed `/model` (docs/design/agent-pane-controls.md "Current inventory", Pi): the picker is
 * the generic one, fed by the adapter's `models` event; `/model` runs through it where the session reports
 * `capabilities.modelCommand`, and is sent as text where it does not (an older host).
 */
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { LOCAL, agentApi as api, flush, mountAgentPane, setupAgentPaneTest } from '../testing/agentPaneHarness';
import type { AgentView } from '@shared/agent/fold';
import type { AgentEvent, HarnessCapabilities } from '@shared/agent/types';

import { parseModelCommand } from './modelCommand';

const ref = { projectId: LOCAL, agentId: 'ag' };

const piSession = (caps: Partial<HarnessCapabilities>, model = 'fake-a'): AgentEvent => ({
  type: 'session',
  sessionId: '0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b',
  harness: 'pi',
  model,
  capabilities: caps as HarnessCapabilities,
  setup: { model, permissionMode: 'tools-configured', settingSources: [], mcp: [], notLoaded: [], unsupported: [] },
});

const MODELS: AgentEvent = {
  type: 'models',
  models: [
    { id: 'fake/fake-a', label: 'Fake A', description: 'fake/fake-a · 32k context' },
    { id: 'other/fake-b', label: 'Fake B', description: 'other/fake-b · 64k context' },
  ],
  current: 'fake/fake-a',
};

const mount = (events: AgentEvent[], strip?: (v: AgentView) => void) => mountAgentPane(events, { harness: 'pi', strip });

async function type(r: ReturnType<typeof render>, text: string): Promise<void> {
  fireEvent.change(r.getByRole('textbox'), { target: { value: text } });
  fireEvent.click(r.getByRole('button', { name: 'Send' }));
  await flush();
}

const draftOf = (r: ReturnType<typeof render>): string => (r.getByRole('textbox') as HTMLTextAreaElement).value;

setupAgentPaneTest();

describe('the Pi model picker', () => {
  it('shows the model Pi reports and asks for another when one is picked; the menu says it is for this session only', async () => {
    const r = await mount([piSession({ modelCommand: true }), MODELS, { type: 'status', state: 'idle' }]);
    const trigger = r.container.querySelector('[data-agent-model]')!;
    expect(trigger).toHaveAccessibleName('Model: Fake A');
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    const menu = screen.getByRole('menu');
    expect(menu).toHaveTextContent("Applies to this session only. Pi's own settings are not changed.");
    fireEvent.click(within(menu).getByRole('menuitemcheckbox', { name: 'Fake B' }));
    expect(api.agent.setModel).toHaveBeenCalledWith(ref, 'other/fake-b');
  });

  it("a refused pick shows Pi's reason, and the picker keeps naming the model in use", async () => {
    api.agent.setModel.mockRejectedValue(new Error('Could not change the model: No API key for other/fake-b'));
    const r = await mount([piSession({ modelCommand: true }), MODELS, { type: 'status', state: 'idle' }]);
    const trigger = r.container.querySelector('[data-agent-model]')!;
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitemcheckbox', { name: 'Fake B' }));
    await flush();
    expect(r.getByRole('alert')).toHaveTextContent('Could not change the model: No API key for other/fake-b');
    expect(r.container.querySelector('[data-agent-model]')).toHaveAccessibleName('Model: Fake A');
  });

  it('an older view without models shows no picker, as before', async () => {
    const r = await mount([piSession({}), { type: 'status', state: 'idle' }]);
    expect(r.container.querySelector('[data-agent-model]')).toBeNull();
  });
});

describe('/model typed in a Pi session', () => {
  it('/model <name> switches through the picker, never as a message', async () => {
    const r = await mount([piSession({ modelCommand: true }), MODELS, { type: 'status', state: 'idle' }]);
    await type(r, '/model other/fake-b');
    expect(api.agent.setModel).toHaveBeenLastCalledWith(ref, 'other/fake-b');
    expect(r.getByText('Model set to Fake B')).toBeInTheDocument();
    // By label or bare id, without case.
    await type(r, '/model fake b');
    expect(api.agent.setModel).toHaveBeenLastCalledWith(ref, 'other/fake-b');
    await type(r, '/model FAKE-B');
    expect(api.agent.setModel).toHaveBeenLastCalledWith(ref, 'other/fake-b');
    expect(api.agent.send).not.toHaveBeenCalled();
    expect(draftOf(r)).toBe('');
  });

  it('/model alone names the model in use; the model in use again sends nothing', async () => {
    const r = await mount([piSession({ modelCommand: true }), MODELS, { type: 'status', state: 'idle' }]);
    await type(r, '/model');
    expect(r.getByText(/Pi is using Fake A \(fake\/fake-a\)\. Choose another in the model picker/)).toBeInTheDocument();
    await type(r, '/model fake/fake-a');
    expect(r.getByText('Pi is already using Fake A.')).toBeInTheDocument();
    expect(api.agent.setModel).not.toHaveBeenCalled();
    expect(api.agent.send).not.toHaveBeenCalled();
  });

  it('a name Pi does not list is refused with the text kept in the message box', async () => {
    const r = await mount([piSession({ modelCommand: true }), MODELS, { type: 'status', state: 'idle' }]);
    await type(r, '/model gpt-nonexistent');
    expect(r.getByRole('alert')).toHaveTextContent('Pi lists no model named "gpt-nonexistent": choose one in the model picker.');
    expect(draftOf(r)).toBe('/model gpt-nonexistent');
    expect(api.agent.setModel).not.toHaveBeenCalled();
    expect(api.agent.send).not.toHaveBeenCalled();
  });

  it("a refused switch shows Pi's reason", async () => {
    api.agent.setModel.mockRejectedValue(new Error('Could not change the model: Model not found: other/fake-b'));
    const r = await mount([piSession({ modelCommand: true }), MODELS, { type: 'status', state: 'idle' }]);
    await type(r, '/model other/fake-b');
    expect(r.getByRole('alert')).toHaveTextContent('Could not change the model: Model not found: other/fake-b');
  });

  it('an older host without the capability sends /model as text, as before', async () => {
    const r = await mount([piSession({}), MODELS, { type: 'status', state: 'idle' }]);
    await type(r, '/model other/fake-b');
    expect(api.agent.send).toHaveBeenCalledWith(ref, '/model other/fake-b');
    expect(api.agent.setModel).not.toHaveBeenCalled();
  });
});

describe('parseModelCommand', () => {
  const models = [
    { id: 'a/x', label: 'Same' },
    { id: 'b/x', label: 'Same' },
    { id: 'b/y', label: 'Y' },
  ];
  it('is null without the capability or for other text', () => {
    expect(parseModelCommand('/model b/y', undefined, models, null, 'Pi')).toBeNull();
    expect(parseModelCommand('/model b/y', { modelCommand: false }, models, null, 'Pi')).toBeNull();
    expect(parseModelCommand('/models', { modelCommand: true }, models, null, 'Pi')).toBeNull();
    expect(parseModelCommand('use /model b/y', { modelCommand: true }, models, null, 'Pi')).toBeNull();
  });
  it('refuses a name that matches several models, naming them', () => {
    expect(parseModelCommand('/model x', { modelCommand: true }, models, null, 'Pi')).toEqual({
      kind: 'refused',
      text: '"x" names several models (a/x, b/x): type /model <provider/model>.',
    });
    expect(parseModelCommand('/model same', { modelCommand: true }, models, null, 'Pi')?.kind).toBe('refused');
  });
  it('says so when Pi listed no models, or reported none in use', () => {
    expect(parseModelCommand('/model', { modelCommand: true }, [], null, 'Pi')).toEqual({
      kind: 'show',
      text: 'Pi has not reported its model. It lists no other model to switch to.',
    });
    expect(parseModelCommand('/model b/y', { modelCommand: true }, [], null, 'Pi')).toEqual({ kind: 'refused', text: 'Pi lists no model to switch to.' });
  });
});
