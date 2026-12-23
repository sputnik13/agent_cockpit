/**
 * The location chip (step 4, P4.3; docs/design/ui-host-project-model.md "Panels and the location chip"): at the left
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
 * "Pin to" lists only locations on the home's host: the panels never show another host's directory (follow refuses
 * one, and main refuses such a pin with `host-mismatch`).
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
import { keyOfLocation, useActiveScope, type PanelScope } from '@renderer/workspace/navigationStore';

/** Middle-truncate a directory for the chip (the full path is in its tooltip and name). */
export function middleTruncate(dir: string, max = 32): string {
  if (dir.length <= max) return dir;
  const head = Math.ceil((max - 1) * 0.4);
  const tail = max - 1 - head;
  return `${dir.slice(0, head)}…${dir.slice(dir.length - tail)}`;
}

/** The host's display name for the chip's accessible name and announcement. */
function useHostName(hostId: string, projectId: string): string {
  return useHostsStore((s) => {
    const host = s.hosts.find((h) => h.hostId === hostId) ?? s.hosts.find((h) => h.projectIds.includes(projectId));
    return host?.name ?? (hostId === 'local' ? 'this computer' : hostId);
  });
}

/** The chip's accessible name. */
export function locationChipName(directory: string, hostName: string, following: boolean): string {
  return `Panels show ${directory} on ${hostName}, ${following ? 'following the active window' : 'pinned'}`;
}

/** The setting that pins the panels to `location` (the home is stored symbolically). */
function pinTo(scope: PanelScope, location: Location): PanelLocation {
  return scope.home && sameLocation(scope.home, location)
    ? { mode: 'pinned-home' }
    : { mode: 'pinned', hostId: location.hostId, root: location.root };
}

/**
 * The other locations of the project's windows (and its home), distinct, excluding the shown one, and only those on
 * the home's host: a window on another host is never offered (main would refuse the pin, `host-mismatch`).
 */
function useOtherLocations(scope: PanelScope): Location[] {
  const windows = useAgentWindowsStore((s) => s.locations[scope.projectId]);
  const out: Location[] = [];
  const seen = new Set<string>(scope.key ? [scope.key] : []);
  for (const loc of [scope.home, ...Object.values(windows ?? {})]) {
    if (!loc) continue;
    if (scope.home && loc.hostId !== scope.home.hostId) continue;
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
  const hostName = useHostName(location.hostId, scope.projectId);
  const host = useHostsStore((s) => s.hosts.find((h) => h.hostId === location.hostId));
  const setPanelLocation = useProjectsStore((s) => s.setPanelLocation);
  const others = useOtherLocations(scope);
  const following = scope.following;
  const name = locationChipName(location.root, hostName, following);
  const elsewhere =
    !following && scope.activeWindow && !sameLocation(scope.activeWindow, location) ? scope.activeWindow : null;
  const tooltip = elsewhere
    ? `${location.root} on ${hostName}. Pinned: the active window is in ${elsewhere.root}.`
    : `${location.root} on ${hostName}${following ? ', following the active window' : ', pinned'}`;

  const apply = (next: PanelLocation): void => {
    void setPanelLocation(scope.projectId, next).catch((err: unknown) => {
      showToast({ tone: 'error', message: 'Could not change where the panels look', detail: ipcErrorText(err) });
    });
  };
  const items: MenuEntry[] = [
    { label: 'Follow the active window', checked: following, onSelect: () => apply({ mode: 'follow' }) },
    { label: 'Pin to this directory', checked: !following, onSelect: () => apply(pinTo(scope, location)) },
  ];
  if (others.length > 0) {
    items.push({ type: 'separator' }, { type: 'label', label: 'Pin to' });
    for (const loc of others) {
      const isHome = scope.home !== null && sameLocation(scope.home, loc);
      items.push({
        label: middleTruncate(loc.root, 48),
        description: isHome ? 'The project directory' : 'A window of this project',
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
            ) : (
              <ProjectHostChip projectId={scope.projectId} tooltip={false} />
            )}
            <span aria-hidden="true" className="min-w-0 truncate font-mono text-[11px]">
              {middleTruncate(location.root)}
            </span>
            <span aria-hidden="true" className="shrink-0 whitespace-nowrap text-dim">
              {following ? '⇄ following' : '⊙ pinned'}
            </span>
          </button>
        }
      />
      {announces ? <Announcer scope={scope} hostName={hostName} /> : null}
    </>
  );
}
