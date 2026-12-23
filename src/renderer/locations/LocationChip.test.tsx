// @vitest-environment jsdom
/**
 * The location chip (step 4, P4.3): its accessible name and mode, its menu (follow, pin here, pin to another location
 * of the project), and the one polite announcement when the shown location changes within a project.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { useProjectsStore } from '@renderer/providerClient/projectsStore';
import { useAgentWindowsStore } from '@renderer/agent/agentWindowsStore';
import { useWorkspaceTabsStore } from '@renderer/workspace/workspaceTabsStore';
import { localProject, seedProjects } from '@renderer/testing/locationFixtures';
import { LocationChip, locationChipName, middleTruncate } from './LocationChip';

const AGENT_DIR = { hostId: 'local', root: '/agent-dir' };
const setPanelLocation = vi.fn(async () => undefined);

beforeEach(() => {
  const store = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  } as unknown as Storage;
  useWorkspaceTabsStore.setState({ byProject: {} });
  useAgentWindowsStore.setState({ byProject: {}, locations: {} });
  setPanelLocation.mockClear();
  useProjectsStore.setState({ setPanelLocation } as never);
});
afterEach(() => cleanup());

function showAgent(projectId: string, agentId: string, location = AGENT_DIR): void {
  act(() => {
    useAgentWindowsStore.getState().set(projectId, new Set([agentId]), { [agentId]: location });
    useWorkspaceTabsStore.getState().setActive(projectId, `agent:${agentId}`);
  });
}

const chip = (): HTMLElement => screen.getByTestId('location-chip');

describe('LocationChip', () => {
  it('names the directory, the host and the mode; pinned is filled, following outlined', () => {
    seedProjects([localProject('A', '/a')]);
    render(<LocationChip panel="Changes" />);
    expect(chip()).toHaveAccessibleName(locationChipName('/a', 'this computer', false));
    expect(chip()).toHaveAttribute('data-mode', 'pinned');
    expect(chip().className).toContain('bg-elev');
    act(() => seedProjects([localProject('A', '/a', { mode: 'follow' })]));
    expect(chip()).toHaveAttribute('data-mode', 'following');
    expect(chip().className).toContain('bg-transparent');
  });

  it('says where the active window is when pinned elsewhere', () => {
    seedProjects([localProject('A', '/a')]);
    showAgent('A', 'x');
    render(<LocationChip panel="Changes" />);
    expect(chip()).toHaveAttribute('title', '/a on this computer. Pinned: the active window is in /agent-dir.');
  });

  it('the menu follows, pins here, and pins to another location of the project (the home symbolically)', async () => {
    seedProjects([localProject('A', '/a', { mode: 'follow' })]);
    showAgent('A', 'x');
    render(<LocationChip panel="Changes" />);
    expect(chip()).toHaveAccessibleName(locationChipName('/agent-dir', 'this computer', true));
    fireEvent.keyDown(chip(), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: /Pin to this directory/ }));
    expect(setPanelLocation).toHaveBeenLastCalledWith('A', { mode: 'pinned', hostId: 'local', root: '/agent-dir' });
    fireEvent.keyDown(chip(), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /^\/a/ }));
    expect(setPanelLocation).toHaveBeenLastCalledWith('A', { mode: 'pinned-home' });
  });

  it('announces a change of the shown location within a project, once, and not a project switch', () => {
    seedProjects([localProject('A', '/a', { mode: 'follow' }), localProject('B', '/b')], 'A');
    render(
      <>
        <LocationChip panel="Changes" />
        <LocationChip panel="Explorer" />
      </>,
    );
    expect(screen.getAllByTestId('location-announcer')).toHaveLength(1);
    const announcer = screen.getByTestId('location-announcer');
    expect(announcer).toHaveAttribute('aria-live', 'polite');
    expect(announcer).toHaveTextContent('');
    act(() => useProjectsStore.setState({ activeId: 'B' }));
    expect(announcer).toHaveTextContent('');
    act(() => useProjectsStore.setState({ activeId: 'A' }));
    showAgent('A', 'x');
    expect(announcer).toHaveTextContent('Panels now show /agent-dir on this computer');
  });

  it('the live region lives outside every panel, so a detached (hidden-tab) owner still announces', () => {
    seedProjects([localProject('A', '/a', { mode: 'follow' })], 'A');
    // The owner is the first chip; its panel's DOM is detached the way Dockview detaches a hidden tab's content.
    const owner = render(<LocationChip panel="Changes" />);
    render(<LocationChip panel="Explorer" />);
    const announcer = screen.getByTestId('location-announcer');
    expect(announcer.parentElement).toBe(document.body);
    expect(owner.container.contains(announcer)).toBe(false);
    owner.container.remove();
    expect(document.body.contains(owner.container)).toBe(false);
    showAgent('A', 'x');
    expect(document.body.contains(announcer)).toBe(true);
    expect(announcer).toHaveTextContent('Panels now show /agent-dir on this computer');
  });

  it('"Pin to" offers only locations on the home\'s host, never a window on another host', async () => {
    seedProjects([localProject('A', '/a')]);
    act(() => {
      useAgentWindowsStore.getState().set('A', new Set(['x', 'y']), {
        x: AGENT_DIR,
        y: { hostId: 'h-other', root: '/elsewhere' },
      });
    });
    render(<LocationChip panel="Changes" />);
    fireEvent.keyDown(chip(), { key: 'Enter' });
    expect(await screen.findByRole('menuitem', { name: /^\/agent-dir/ })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /elsewhere/ })).not.toBeInTheDocument();
  });

  it('middle-truncates a long directory', () => {
    expect(middleTruncate('/short')).toBe('/short');
    const long = `/very/long/${'x'.repeat(40)}/leaf`;
    const t = middleTruncate(long, 32);
    expect(t).toHaveLength(32);
    expect(t.startsWith('/very')).toBe(true);
    expect(t.endsWith('leaf')).toBe(true);
  });
});
