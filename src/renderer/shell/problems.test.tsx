// @vitest-environment jsdom
/** Package 9 of docs/design/ui-ux-revamp.md: the status bar's problems indicator, and the app name leaving the bar. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { LogEntry } from '@shared/logs';
import { useProjectsStore } from '../providerClient';
import { TooltipProvider } from '../ui';
import { initProblemsSync, problemsText, useProblemsStore } from './problemsStore';
import { StatusRegion } from './StatusRegion';
import { resetWelcomeForTest, useWelcomeStore } from './welcomeStore';

let push: ((e: LogEntry) => void) | null;
const openDiagnostics = vi.fn(async () => undefined);
const entry = (level: LogEntry['level']): LogEntry =>
  ({ ts: '2026-12-21T00:00:00.000Z', level, source: 'connection', message: 'm' }) as LogEntry;

beforeEach(() => {
  push = null;
  openDiagnostics.mockClear();
  useProblemsStore.getState().reset();
  resetWelcomeForTest();
  (window as unknown as { api: unknown }).api = {
    openDiagnostics,
    events: {
      onLog: (h: (e: LogEntry) => void) => {
        push = h;
        return () => {
          push = null;
        };
      },
    },
  };
});
afterEach(() => {
  cleanup();
  useProjectsStore.setState({ projects: [], activeId: null });
  delete (window as unknown as { api?: unknown }).api;
});

describe('the problems count', () => {
  it('counts the warnings and errors logged after it starts, and stops when released', () => {
    const off = initProblemsSync();
    push!(entry('info'));
    push!(entry('warn'));
    push!(entry('debug'));
    push!(entry('error'));
    push!(entry('warn'));
    expect(useProblemsStore.getState()).toMatchObject({ warnings: 2, errors: 1 });
    off();
    expect(push).toBeNull();
  });

  it('reads in words', () => {
    expect(problemsText(2, 1)).toBe('2 warnings and 1 error');
    expect(problemsText(1, 0)).toBe('1 warning');
    expect(problemsText(0, 3)).toBe('3 errors');
  });
});

describe('the status bar', () => {
  it('shows nothing for problems while there are none, and no app name', () => {
    render(<StatusRegion />, { wrapper: TooltipProvider });
    expect(document.querySelector('[data-problems]')).toBeNull();
    expect(screen.queryByText('Agent Cockpit')).toBeNull();
  });

  it('shows each level with its word, and opens Logs filtered to warnings and errors', () => {
    const off = initProblemsSync();
    render(<StatusRegion />, { wrapper: TooltipProvider });
    act(() => {
      push!(entry('warn'));
      push!(entry('warn'));
      push!(entry('error'));
    });
    const button = screen.getByRole('button', {
      name: '2 warnings and 1 error since this window opened. Open Logs filtered to warnings and errors',
    });
    expect(button).toHaveTextContent('2 warnings1 error');
    fireEvent.click(button);
    expect(openDiagnostics).toHaveBeenCalledWith({ levels: ['warn', 'error'] });
    off();
  });

  it('says what the setup check found while there is no project', () => {
    render(<StatusRegion />, { wrapper: TooltipProvider });
    expect(document.querySelector('[data-setup-summary]')).toBeNull();
    act(() =>
      useWelcomeStore.setState({
        setup: { tools: [{ name: 'git', path: '/usr/bin/git' }, { name: 'tmux', path: null }], pathDirs: 3 },
      }),
    );
    expect(screen.getByText('Setup check: 1 of 2 tools found')).toBeInTheDocument();
    act(() =>
      useProjectsStore.setState({
        projects: [{ id: 'p1', label: 'a', kind: 'local', connection: { kind: 'local', rootPath: '/a' } }] as never,
      }),
    );
    expect(document.querySelector('[data-setup-summary]')).toBeNull();
  });
});
