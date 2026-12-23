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
