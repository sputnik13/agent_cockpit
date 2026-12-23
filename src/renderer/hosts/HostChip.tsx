import type { ReactNode } from 'react';
import type { HostHue, HostInfo } from '@shared/hosts';
import { LOCAL_HOST_NAME, LOCAL_SHORT_CODE, suggestShortCode } from '@shared/hosts';
import type { ConnectionState } from '@shared/providers/types';
import { useProjectsStore } from '../providerClient';
import { cn, Tooltip } from '../ui';
import { selectHostOfProject, useHostsStore } from './hostsStore';

/**
 * The host chip (docs/design/ui-design-language.md "Hosts, locations and the attention inbox"): the host's short
 * code in a 1px outlined pill, text and border in the host's identity hue (this computer: the neutral secondary
 * tone). The state is drawn on the border and with a mark, never by hue alone: solid when connected, dotted in the
 * warn role while connecting or reconnecting, dashed in the removed role with a leading `!` when not connected or
 * failed. Its accessible name says the host and the state in words; hover (and focus, for a chip that is a button)
 * shows the name, address and state.
 */
export type HostChipModel = Pick<HostInfo, 'name' | 'shortCode' | 'hue' | 'address' | 'detail' | 'since'> & {
  /** Null: not known yet (the host list has not loaded); drawn plain, with no state. */
  state: ConnectionState | null;
};

const HUE_TEXT: Record<HostHue, string> = {
  1: 'text-host-1',
  2: 'text-host-2',
  3: 'text-host-3',
  4: 'text-host-4',
};

/** The words for a host's state (no duration). */
export function hostStateWord(state: ConnectionState | null): string {
  switch (state) {
    case 'connected':
      return 'connected';
    case 'connecting':
      return 'connecting';
    case 'reconnecting':
      return 'reconnecting';
    case 'failed':
      return 'failed';
    case 'disconnected':
      return 'offline';
    default:
      return 'state unknown';
  }
}

/** How long, in one unit: "40s", "5m", "2h", "3d". */
export function shortDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

/** "Connected · 2h", "Connecting…", "Failed · <reason>", "Not connected": a host's state as a row states it. */
export function hostStateText(host: Pick<HostChipModel, 'state' | 'detail' | 'since'>, now: number): string {
  const since = host.since ? Date.parse(host.since) : NaN;
  const age = Number.isFinite(since) ? ` · ${shortDuration(now - since)}` : '';
  switch (host.state) {
    case 'connected':
      return `Connected${age}`;
    case 'connecting':
      return 'Connecting…';
    case 'reconnecting':
      return 'Reconnecting…';
    case 'failed':
      return host.detail ? `Failed · ${host.detail}` : 'Failed';
    case 'disconnected':
      return host.detail ? `Not connected · ${host.detail}` : 'Not connected';
    default:
      return '';
  }
}

const offline = (state: ConnectionState | null): boolean => state === 'disconnected' || state === 'failed';
const inFlight = (state: ConnectionState | null): boolean => state === 'connecting' || state === 'reconnecting';

export function HostChip({
  host,
  onClick,
  className,
  tooltip = true,
}: {
  host: HostChipModel;
  /** Makes the chip a button (the status bar's chip opens the Hosts dialog). */
  onClick?: () => void;
  className?: string;
  /**
   * Show the name, address and state in a tooltip (the default). False gives the same words as a native `title`
   * instead: for long lists (a Logs row per entry) and windows without a tooltip provider (the Logs window).
   */
  tooltip?: boolean;
}): JSX.Element {
  const name = `host ${host.name}${host.state ? `, ${hostStateWord(host.state)}` : ''}`;
  const body: ReactNode = (
    <>
      {offline(host.state) ? (
        <span aria-hidden="true" className="mr-px text-removed">
          !
        </span>
      ) : null}
      <span aria-hidden="true">{host.shortCode}</span>
    </>
  );
  const classes = cn(
    'inline-flex h-[15px] shrink-0 items-center rounded-sm border px-[4px] font-mono text-[10px] leading-none whitespace-nowrap',
    host.hue ? HUE_TEXT[host.hue] : 'text-dim',
    offline(host.state)
      ? 'border-dashed border-removed'
      : inFlight(host.state)
        ? 'border-dotted border-warn'
        : 'border-solid border-current',
    className,
  );
  const tip = (
    <span className="flex flex-col gap-[2px]">
      <span className="text-fg-strong">{host.name}</span>
      {host.address ? <span className="font-mono text-dim">{host.address}</span> : null}
      {host.state ? <span>{hostStateText(host, Date.now())}</span> : null}
    </span>
  );
  const data = { 'data-host-chip': host.shortCode, 'data-host-state': host.state ?? 'unknown' };
  if (!tooltip) {
    const title = [host.name, host.address, host.state ? hostStateText(host, Date.now()) : null].filter(Boolean).join('\n');
    return onClick ? (
      <button type="button" aria-label={name} title={title} onClick={onClick} className={cn(classes, 'cursor-pointer focus-ring')} {...data}>
        {body}
      </button>
    ) : (
      <span role="img" aria-label={name} title={title} className={classes} {...data}>
        {body}
      </span>
    );
  }
  return (
    <Tooltip content={tip}>
      {onClick ? (
        <button type="button" aria-label={name} onClick={onClick} className={cn(classes, 'cursor-pointer focus-ring')} {...data}>
          {body}
        </button>
      ) : (
        <span role="img" aria-label={name} className={classes} {...data}>
          {body}
        </span>
      )}
    </Tooltip>
  );
}

/**
 * The chip of the host a project runs on. Before the host list has loaded (or for a project it does not list yet)
 * the chip is built from the project itself: `loc` for this computer, else the host as typed, with no hue or state.
 */
export function ProjectHostChip({
  projectId,
  onClick,
  className,
  tooltip = true,
}: {
  projectId: string;
  onClick?: () => void;
  className?: string;
  /** As `HostChip`'s: false gives a native `title` (inside another control that has its own). */
  tooltip?: boolean;
}): JSX.Element | null {
  const host = useHostsStore(selectHostOfProject(projectId));
  const project = useProjectsStore((s) => s.projects.find((p) => p.id === projectId));
  const model: HostChipModel | null = host
    ? host
    : project
      ? project.connection.kind === 'remote'
        ? {
            name: project.connection.host,
            shortCode: suggestShortCode(project.connection.host, new Set()),
            hue: null,
            address: `${project.connection.user}@${project.connection.host}:${project.connection.port}`,
            detail: null,
            since: null,
            state: null,
          }
        : { name: LOCAL_HOST_NAME, shortCode: LOCAL_SHORT_CODE, hue: null, address: null, detail: null, since: null, state: null }
      : null;
  if (!model) return null;
  return (
    <HostChip host={model} tooltip={tooltip} {...(onClick ? { onClick } : {})} {...(className ? { className } : {})} />
  );
}
