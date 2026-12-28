// @vitest-environment jsdom
/**
 * The location chip: its accessible name and mode, its menu (follow, pin here, pin to another location
 * of the project), and the one polite announcement when the shown location changes within a project.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { useProjectsStore } from '@renderer/providerClient/projectsStore';
import { useAgentWindowsStore } from '@renderer/agent/agentWindowsStore';
import { useWorkspaceTabsStore } from '@renderer/workspace/workspaceTabsStore';
import { useHostsStore } from '@renderer/hosts/hostsStore';
import { useTerminalFoldersStore } from '@renderer/windows/terminalFoldersStore';
import { useTerminalWindowsStore } from '@renderer/windows/terminalWindowsStore';
import { localProject, seedProjects, terminalOn } from '@renderer/testing/locationFixtures';
import { usePanelWatchStore } from '@renderer/workspace/panelWatchStore';
import { keyAt } from '@renderer/testing/locationFixtures';
import { LocationChip, locationChipName, middleTruncate, NOT_LIVE_DETAIL } from './LocationChip';
import { installFakeLocalStorage } from '../testing/fakeLocalStorage';

const AGENT_DIR = { hostId: 'local', root: '/agent-dir' };
const setPanelLocation = vi.fn(async () => undefined);

beforeEach(() => {
    installFakeLocalStorage();
  useWorkspaceTabsStore.setState({ byProject: {} });
  useAgentWindowsStore.setState({ byProject: {}, locations: {} });
  useTerminalWindowsStore.setState({ byProject: {}, opened: {} });
  useTerminalFoldersStore.setState({ byProject: {} });
  useHostsStore.setState({ hosts: [] });
  usePanelWatchStore.setState({ unwatched: {} });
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

  it('"Pin to" offers the project\'s locations on every host, names the host of one elsewhere, and pins it with its host', async () => {
    seedProjects([localProject('A', '/a')]);
    act(() => {
      useHostsStore.setState({
        hosts: [
          { hostId: 'local', name: 'this computer', projectIds: ['A'] },
          { hostId: 'h-other', name: 'host-b', projectIds: [] },
        ] as never,
      });
      useAgentWindowsStore.getState().set('A', new Set(['x', 'y']), {
        x: AGENT_DIR,
        y: { hostId: 'h-other', root: '/elsewhere' },
      });
      // A terminal window on a third host, and a terminal on this computer started outside the project folder.
      useTerminalWindowsStore.getState().set('A', [terminalOn('A', 'h-third', '/srv/repo', 'r1')]);
      useTerminalFoldersStore.getState().set('A', { k1: '/other/checkout' });
    });
    render(<LocationChip panel="Changes" />);
    fireEvent.keyDown(chip(), { key: 'Enter' });
    // Same host as the shown location: no host named.
    const here = await screen.findByRole('menuitem', { name: /^\/agent-dir/ });
    expect(here).not.toHaveTextContent(/ on /);
    expect(screen.getByRole('menuitem', { name: /^\/other\/checkout/ })).not.toHaveTextContent(/ on /);
    // Another host: named (by its name; by its id when the host list does not have it).
    expect(screen.getByRole('menuitem', { name: /^\/elsewhere/ })).toHaveTextContent('A window of this project on host-b');
    expect(screen.getByRole('menuitem', { name: /^\/srv\/repo/ })).toHaveTextContent('A window of this project on h-third');
    fireEvent.click(screen.getByRole('menuitem', { name: /^\/elsewhere/ }));
    expect(setPanelLocation).toHaveBeenLastCalledWith('A', { mode: 'pinned', hostId: 'h-other', root: '/elsewhere' });
  });

  it('a location on another host is named by THAT host, never by the project\'s own', () => {
    act(() => {
      useHostsStore.setState({ hosts: [{ hostId: 'local', name: 'this computer', projectIds: ['A'] }] as never });
    });
    seedProjects([localProject('A', '/a', { mode: 'pinned', hostId: 'h-other', root: '/elsewhere' })]);
    render(<LocationChip panel="Changes" />);
    // The host list does not have h-other: its id, not "this computer" (the host that lists the project).
    expect(chip()).toHaveAccessibleName(locationChipName('/elsewhere', 'h-other', false));
    act(() => {
      useHostsStore.setState({
        hosts: [
          { hostId: 'local', name: 'this computer', projectIds: ['A'] },
          { hostId: 'h-other', name: 'host-b', projectIds: [] },
        ] as never,
      });
    });
    expect(chip()).toHaveAccessibleName(locationChipName('/elsewhere', 'host-b', false));
  });

  it('a shown location main holds with no watch says "not live": on the chip, in its name and tooltip, and in its menu', async () => {
    seedProjects([localProject('A', '/a', { mode: 'follow' })]);
    showAgent('A', 'x');
    render(<LocationChip panel="Changes" />);
    // Watched (nothing recorded): nothing is said.
    expect(screen.queryByTestId('location-not-live')).toBeNull();
    expect(chip()).toHaveAccessibleName(locationChipName('/agent-dir', 'this computer', true));
    expect(chip().getAttribute('title')).not.toContain('Not updated live');

    act(() => usePanelWatchStore.setState({ unwatched: { A: keyAt('/agent-dir') } }));
    expect(screen.getByTestId('location-not-live')).toHaveTextContent('not live');
    expect(chip()).toHaveAccessibleName('Panels show /agent-dir on this computer, following the active window, not updated live');
    expect(chip()).toHaveAttribute('title', `/agent-dir on this computer, following the active window. ${NOT_LIVE_DETAIL}`);
    fireEvent.keyDown(chip(), { key: 'Enter' });
    expect(await screen.findByText(NOT_LIVE_DETAIL)).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

    // It is about the location SHOWN: another project's record, or another location of this one, says nothing here.
    act(() => usePanelWatchStore.setState({ unwatched: { B: keyAt('/agent-dir'), A: keyAt('/somewhere/else') } }));
    expect(screen.queryByTestId('location-not-live')).toBeNull();
    expect(chip()).toHaveAccessibleName(locationChipName('/agent-dir', 'this computer', true));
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
