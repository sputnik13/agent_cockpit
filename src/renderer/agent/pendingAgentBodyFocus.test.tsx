// @vitest-environment jsdom
/**
 * A pending agent tab's Start button takes the keyboard when the tab is shown, but never from the All projects area
 * (docs/design/ui-global-area.md, decision 6: a project switch leaves the keyboard there).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { PendingAgentBody } from './PendingAgentBody';
import type { HarnessTab } from './harnessStore';

const tab: HarnessTab = {
  agentId: 'pending-1',
  title: 'Claude',
  harness: 'claude',
  sessionId: null,
  pending: { cwd: '/repo', phase: 'asking' },
};

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

describe('PendingAgentBody focus', () => {
  it('focuses Start when shown', () => {
    render(<PendingAgentBody projectId="p1" tab={tab} active />);
    expect(screen.getByRole('button', { name: 'Start' })).toHaveFocus();
  });

  it('leaves the keyboard in the All projects area', () => {
    const aside = document.createElement('aside');
    aside.setAttribute('data-global-area', '');
    const row = document.createElement('button');
    aside.appendChild(row);
    document.body.appendChild(aside);
    row.focus();
    render(<PendingAgentBody projectId="p1" tab={tab} active />);
    expect(row).toHaveFocus();
  });
});

describe('PendingAgentBody for the harness terminal UI (Open in terminal on a host that was down)', () => {
  const terminal = (phase: NonNullable<HarnessTab['pending']>['phase'], error?: string): HarnessTab => ({
    ...tab,
    hostId: 'h2',
    pending: { cwd: '/srv/app', phase, view: 'terminal', ...(error ? { error } : {}) },
  });

  it('says a terminal opens, and its button is Open in terminal (focused when shown)', () => {
    render(<PendingAgentBody projectId="p1" tab={terminal('asking')} active />);
    expect(screen.getByRole('heading')).toHaveTextContent('Open this session in a terminal?');
    expect(screen.getByRole('button', { name: 'Open in terminal' })).toHaveFocus();
  });

  it('waiting and failing say the terminal, the failure with main’s reason and Try again', () => {
    render(<PendingAgentBody projectId="p1" tab={terminal('waiting')} active={false} />);
    expect(screen.getByRole('status')).toHaveTextContent('Claude opens in a terminal in /srv/app when its host is connected.');
    cleanup();
    render(<PendingAgentBody projectId="p1" tab={terminal('error', 'claude was not found there')} active={false} />);
    expect(screen.getByRole('heading')).toHaveTextContent('Claude could not open in a terminal');
    expect(screen.getByRole('alert')).toHaveTextContent('claude was not found there');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});
