/**
 * The location chip (step 4; docs/design/ui-host-project-model.md "Panels and the location chip"): at the left
 * of the first toolbar row of Changes, Explorer and Workgraph, it says which location the active project's panels show
 * (the host chip and the directory) and whether they follow the active window (`⇄ following`, outlined) or are pinned
 * (`⊙ pinned`, filled). Its menu sets the mode: follow the active window, pin to this directory, or pin to another
 * location of the project's windows. All three chips read the one navigation value, so they never disagree.
 *
 * One polite live region announces "Panels now show <directory> on <host>" when the active project's shown location
 * changes while the project stays the same (a project switch is not announced here). The first mounted chip owns it,
 * but the region is portalled to `document.body`, outside every panel: Dockview detaches the DOM of a panel in a
 * hidden tab (the React tree stays mounted), so a region inside the owning chip's panel would be off the document and
 * silent whenever that panel's tab is not the visible one.
 *
 * "Pin to" lists every location of the project, on any host: its folder and where its windows are (agent windows,
 * terminal windows on other hosts, and the folders its terminals on the project folder's host were started in). They
 * are the locations main accepts a pin on; one on another host names that host.
 *
 * A shown location main holds with no watch (too broad a directory: `panelWatchStore`) is marked "not live" on the
 * chip, in its name and tooltip and at the top of its menu: the panels there are read when shown and on Refresh,
 * and nothing else updates them.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import type { Location } from '@shared/hostProject/keys';
import type { PanelLocation } from '@shared/hostProject/panelLocation';
import { sameLocation } from '@shared/hostProject/panelLocation';
import { DropdownMenu, cn, showToast, type MenuEntry } from '@renderer/ui';
import { useProjectsStore } from '@renderer/providerClient/projectsStore';
import { ipcErrorText } from '@renderer/providerClient/ipcError';
import { useAgentWindowsStore } from '@renderer/agent/agentWindowsStore';
import { HostChip, ProjectHostChip } from '@renderer/hosts/HostChip';
import { useHostsStore } from '@renderer/hosts/hostsStore';
import { selectTerminalFolders, useTerminalFoldersStore } from '@renderer/windows/terminalFoldersStore';
import { selectTerminalWindows, useTerminalWindowsStore } from '@renderer/windows/terminalWindowsStore';
import { selectPanelUnwatched, usePanelWatchStore } from '@renderer/workspace/panelWatchStore';
import {
  keyOfLocation,
  useActiveScope,
  windowLocationsFrom,
  type PanelScope,
} from '@renderer/workspace/navigationStore';

/** Middle-truncate a directory for the chip (the full path is in its tooltip and name). */
export function middleTruncate(dir: string, max = 32): string {
  if (dir.length <= max) return dir;
  const head = Math.ceil((max - 1) * 0.4);
  const tail = max - 1 - head;
  return `${dir.slice(0, head)}…${dir.slice(dir.length - tail)}`;
}

/**
 * The host's display name for the chip's accessible name and announcement. A host the list does not have by id is
 * the project's own host only for a location on the project folder's host (a project main could not key); a
 * location on another host is never named after the project's host.
 */
function useHostName(hostId: string, projectId: string, onProjectHost: boolean): string {
  return useHostsStore((s) => {
    const host =
      s.hosts.find((h) => h.hostId === hostId) ?? (onProjectHost ? s.hosts.find((h) => h.projectIds.includes(projectId)) : undefined);
    return host?.name ?? (hostId === 'local' ? 'this computer' : hostId);
  });
}

/** The chip's accessible name. */
export function locationChipName(directory: string, hostName: string, following: boolean, notLive = false): string {
  return `Panels show ${directory} on ${hostName}, ${following ? 'following the active window' : 'pinned'}${notLive ? ', not updated live' : ''}`;
}

/** Why a shown location does not update by itself, and what does update it. */
export const NOT_LIVE_DETAIL =
  'Not updated live: this folder is too broad to watch. The panels are read again when you come back to it or refresh a panel.';

/** The setting that pins the panels to `location` (the home is stored symbolically). */
function pinTo(scope: PanelScope, location: Location): PanelLocation {
  return scope.home && sameLocation(scope.home, location)
    ? { mode: 'pinned-home' }
    : { mode: 'pinned', hostId: location.hostId, root: location.root };
}

/**
 * The other locations of the project (its home and where its windows are, on any host), distinct, excluding the shown
 * one. Main accepts a pin on exactly these.
 */
function useOtherLocations(scope: PanelScope): Location[] {
  const agents = useAgentWindowsStore((s) => s.locations[scope.projectId]);
  const terminals = useTerminalWindowsStore(selectTerminalWindows(scope.projectId));
  const folders = useTerminalFoldersStore(selectTerminalFolders(scope.projectId));
  const out: Location[] = [];
  const seen = new Set<string>(scope.key ? [scope.key] : []);
  const windows = windowLocationsFrom({ home: scope.home, agents, terminals, folders });
  for (const loc of [scope.home, ...windows]) {
    if (!loc) continue;
    const k = keyOfLocation(loc);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(loc);
  }
  return out;
}

// ---- the one announcer ----
const useAnnouncerOwners = create<{ owners: string[] }>(() => ({ owners: [] }));

function useAnnouncer(id: string): boolean {
  useEffect(() => {
    useAnnouncerOwners.setState((s) => ({ owners: [...s.owners, id] }));
    return () => useAnnouncerOwners.setState((s) => ({ owners: s.owners.filter((o) => o !== id) }));
  }, [id]);
  return useAnnouncerOwners((s) => s.owners[0] === id);
}

function Announcer({ scope, hostName }: { scope: PanelScope; hostName: string }): JSX.Element {
  const [text, setText] = useState('');
  const last = useRef<{ projectId: string; key: string | null } | null>(null);
  useEffect(() => {
    const prev = last.current;
    last.current = { projectId: scope.projectId, key: scope.key };
    if (prev && prev.projectId === scope.projectId && prev.key !== scope.key && scope.location) {
      setText(`Panels now show ${scope.location.root} on ${hostName}`);
    }
  }, [scope.projectId, scope.key, scope.location, hostName]);
  // Outside every panel (see the module comment): a hidden Dockview tab's DOM is detached from the document.
  return createPortal(
    <span aria-live="polite" aria-atomic="true" className="sr-only" data-testid="location-announcer">
      {text}
    </span>,
    document.body,
  );
}

export function LocationChip({ panel }: { panel: 'Changes' | 'Explorer' | 'Workgraph' }): JSX.Element | null {
  const scope = useActiveScope();
  const id = useId();
  const announces = useAnnouncer(id);
  if (!scope || !scope.location) return null;
  return <LocationChipBody scope={scope} location={scope.location} panel={panel} announces={announces} />;
}

function LocationChipBody({
  scope,
  location,
  panel,
  announces,
}: {
  scope: PanelScope;
  location: Location;
  panel: string;
  announces: boolean;
}): JSX.Element {
  const onProjectHost = scope.home === null || scope.home.hostId === location.hostId;
  const hostName = useHostName(location.hostId, scope.projectId, onProjectHost);
  const host = useHostsStore((s) => s.hosts.find((h) => h.hostId === location.hostId));
  const setPanelLocation = useProjectsStore((s) => s.setPanelLocation);
  const others = useOtherLocations(scope);
  const hosts = useHostsStore((s) => s.hosts);
  const nameOfHost = (hostId: string): string =>
    hosts.find((h) => h.hostId === hostId)?.name ?? (hostId === 'local' ? 'this computer' : hostId);
  const following = scope.following;
  // Main holds this location with no watch (too broad a directory): said here, never implied live.
  const notLive = usePanelWatchStore(selectPanelUnwatched(scope.projectId, scope.key));
  const name = locationChipName(location.root, hostName, following, notLive);
  const elsewhere =
    !following && scope.activeWindow && !sameLocation(scope.activeWindow, location) ? scope.activeWindow : null;
  const where = elsewhere
    ? `${location.root} on ${hostName}. Pinned: the active window is in ${elsewhere.root}.`
    : `${location.root} on ${hostName}${following ? ', following the active window' : ', pinned'}`;
  const tooltip = notLive ? `${where}${where.endsWith('.') ? '' : '.'} ${NOT_LIVE_DETAIL}` : where;

  const apply = (next: PanelLocation): void => {
    void setPanelLocation(scope.projectId, next).catch((err: unknown) => {
      showToast({ tone: 'error', message: 'Could not change where the panels look', detail: ipcErrorText(err) });
    });
  };
  const items: MenuEntry[] = [
    ...(notLive ? ([{ type: 'note', text: NOT_LIVE_DETAIL }, { type: 'separator' }] satisfies MenuEntry[]) : []),
    { label: 'Follow the active window', checked: following, onSelect: () => apply({ mode: 'follow' }) },
    { label: 'Pin to this directory', checked: !following, onSelect: () => apply(pinTo(scope, location)) },
  ];
  if (others.length > 0) {
    items.push({ type: 'separator' }, { type: 'label', label: 'Pin to' });
    for (const loc of others) {
      const isHome = scope.home !== null && sameLocation(scope.home, loc);
      // A location on another host than the shown one says which host: the same path can exist on two.
      const elsewhere = loc.hostId !== location.hostId ? ` on ${nameOfHost(loc.hostId)}` : '';
      items.push({
        label: middleTruncate(loc.root, 48),
        description: `${isHome ? 'The project folder' : 'A window of this project'}${elsewhere}`,
        onSelect: () => apply(pinTo(scope, loc)),
      });
    }
  }

  return (
    <>
      <DropdownMenu
        label={`Where the ${panel} panel looks`}
        items={items}
        trigger={
          <button
            type="button"
            aria-label={name}
            title={tooltip}
            data-testid="location-chip"
            data-mode={following ? 'following' : 'pinned'}
            className={cn(
              'inline-flex h-[22px] min-w-0 max-w-[260px] shrink items-center gap-[4px] rounded-sm border px-[5px] text-[11px] leading-none',
              'focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-focus)]',
              following ? 'border-control-edge bg-transparent text-fg' : 'border-control-edge bg-elev text-fg-strong',
            )}
          >
            {host ? (
              <HostChip host={host} tooltip={false} />
            ) : onProjectHost ? (
              <ProjectHostChip projectId={scope.projectId} tooltip={false} />
            ) : null}
            <span aria-hidden="true" className="min-w-0 truncate font-mono text-[11px]">
              {middleTruncate(location.root)}
            </span>
            <span aria-hidden="true" className="shrink-0 whitespace-nowrap text-dim">
              {following ? '⇄ following' : '⊙ pinned'}
            </span>
            {notLive ? (
              <span aria-hidden="true" data-testid="location-not-live" className="shrink-0 whitespace-nowrap text-warn">
                not live
              </span>
            ) : null}
          </button>
        }
      />
      {announces ? <Announcer scope={scope} hostName={hostName} /> : null}
    </>
  );
}
