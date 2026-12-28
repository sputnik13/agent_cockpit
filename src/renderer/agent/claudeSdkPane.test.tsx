// @vitest-environment jsdom
/**
 * The actionable state of a Claude tab while Anthropic's Claude Agent SDK is not in the app's profile: a running
 * session's view says so and offers Install (and attaches by itself once main installed it); a pending start that
 * main refused offers Install, then tries the start again; the refusal code never reaches the reader.
 */
import '@testing-library/jest-dom/vitest';
import { agentApi, flush, LOCAL, mountAgentPane, setupAgentPaneTest } from '../testing/agentPaneHarness';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { claudeSdkRequiredText } from '@shared/agent/claudeSdk';
import { PendingAgentBody } from './PendingAgentBody';
import type { HarnessTab } from './harnessStore';

const resolvePending = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('./pendingAgent', async (orig) => ({ ...(await orig<typeof import('./pendingAgent')>()), resolvePending }));

setupAgentPaneTest();

const WAIT = "claude-sdk-required: Anthropic's Claude Agent SDK is not installed";

describe('a Claude view waiting for the SDK', () => {
  it('says why in words, without the code, and Install calls main (which asks itself)', async () => {
    agentApi.agent.installClaudeSdk.mockResolvedValue({ status: 'installed' });
    await mountAgentPane([], { over: { link: 'connecting', linkDetail: WAIT } });
    expect(document.querySelector('[data-agent-link="connecting"]')).toHaveTextContent("this app needs Anthropic's Claude Agent SDK");
    expect(document.body).not.toHaveTextContent('claude-sdk-required');
    fireEvent.click(screen.getByRole('button', { name: 'Install Claude Agent SDK…' }));
    await waitFor(() => expect(agentApi.agent.installClaudeSdk).toHaveBeenCalledWith());
  });

  it('a Codex tab is never offered the SDK', async () => {
    await mountAgentPane([], { harness: 'codex', over: { link: 'connecting', linkDetail: WAIT } });
    expect(screen.queryByRole('button', { name: 'Install Claude Agent SDK…' })).toBeNull();
  });

  it('a tab a restore left not running says so without the code', async () => {
    await mountAgentPane([], {
      over: { link: 'not-running', linkDetail: `${claudeSdkRequiredText({ status: 'missing' })}; restart the tab to install it` },
    });
    await flush();
    expect(document.querySelector('[data-agent-link="not-running"]')).toHaveTextContent('restart the tab to install it');
    expect(document.body).not.toHaveTextContent('claude-sdk-required');
  });
});

describe('a pending Claude start refused for the SDK', () => {
  const tab = (error: string): HarnessTab => ({
    agentId: 'pending-1',
    title: 'Claude',
    harness: 'claude',
    sessionId: null,
    pending: { cwd: '/repo', phase: 'error', error },
  });

  it('offers Install; once installed the start is tried again', async () => {
    agentApi.agent.installClaudeSdk.mockResolvedValue({ status: 'installed' });
    render(<PendingAgentBody projectId={LOCAL} tab={tab(claudeSdkRequiredText({ status: 'declined' }))} active={false} />);
    expect(screen.getByRole('alert')).toHaveTextContent('its download was cancelled');
    expect(screen.getByRole('alert')).not.toHaveTextContent('claude-sdk-required');
    fireEvent.click(screen.getByRole('button', { name: 'Install Claude Agent SDK…' }));
    await waitFor(() => expect(resolvePending).toHaveBeenCalledWith(LOCAL, 'pending-1'));
  });

  it('a download that failed again says why and starts nothing', async () => {
    resolvePending.mockClear();
    agentApi.agent.installClaudeSdk.mockResolvedValue({ status: 'failed', kind: 'integrity', detail: '' });
    render(
      <PendingAgentBody projectId={LOCAL} tab={tab(claudeSdkRequiredText({ status: 'failed', kind: 'offline', detail: '' }))} active={false} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Retry download' }));
    await screen.findByText(/did not match the expected checksum/);
    expect(resolvePending).not.toHaveBeenCalled();
  });

  it('another error offers no Install', () => {
    render(<PendingAgentBody projectId={LOCAL} tab={tab('not a directory: /repo')} active={false} />);
    expect(screen.queryByRole('button', { name: /Claude Agent SDK/ })).toBeNull();
  });
});
