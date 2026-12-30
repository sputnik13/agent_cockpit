// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it } from 'vitest';
import { HarnessTerminalBar } from './HarnessTerminalBar';

afterEach(cleanup);

const bar = (harness: 'claude' | 'grok') => (
  <HarnessTerminalBar link={{ harness, sessionId: 'id', cwd: '/r', title: 't', draft: '' }} busy={false} onSwitchToNative={() => {}} />
);

describe('HarnessTerminalBar', () => {
  it('offers no native view for grok, which has none', () => {
    render(bar('grok'));
    expect(screen.queryByRole('button', { name: 'Native view' })).toBeNull();
    cleanup();
    render(bar('claude'));
    expect(screen.getByRole('button', { name: 'Native view' })).toBeInTheDocument();
  });
});
