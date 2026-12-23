/**
 * Hosts as first-class objects while projects stay 1:1 with a host (step 3c of
 * docs/ARCHITECTURE.md "Hosts (first-class, derived from projects)";
 * ARCHITECTURE.md "Hosts").
 *
 * A host is DERIVED from the projects: this computer for every local project, and
 * one remote host per host identity among the remote projects. The identity is
 * the shared SSH pool key (`hostLinkKey`: resolved user, host, port, identity
 * file), the same key `HostConnectionManager` gives each `HostConnection`, so a
 * host here is exactly one connection owner there. The app store keeps a stable id
 * and the user's name per identity (`agent_cockpit_hosts`), and the typed address of
 * a host added without a project (`agent_cockpit_host_addresses`), which is listed
 * until a project uses it and after.
 *
 * A host's state is its `HostConnection`'s own machine (never a project's
 * projection). Connect and Disconnect act on every project of the host, through
 * the SessionManager, exactly as each project's own Connect and Disconnect do:
 * the host connects when its first project connects and disconnects when its last
 * project lets go of it.
 *
 * An address edit is two calls: `previewEdit` says what changes (every project of the
 * host, the resulting identity, which projects disconnect) with a token, and
 * `editAddress` applies it only with the token of the current state. It disconnects
 * every open project of the host first (the normal disconnect edge; the host goes down
 * with its last project), drops their cached sessions, and then writes the projects'
 * connections and the host's rows in one transaction. Consent is never touched: it is
 * keyed by each project's typed address, so the edited projects ask again.
 *
 * A host added by mistake is removed (`remove`) only while nothing uses it: no project, window record, panel pin or
 * note location, and not connected; the store re-checks that in the transaction that deletes its stored address.
 *
 * Windows on other hosts (step 4, P4.5, plan Q7): a host is also listed while a window record of an existing
 * project names it, with that window's typed address when no project and no stored address gives one, so a host
 * never disappears while a window still runs there (the project that named it removed, the window another
 * project's). Connect and Disconnect also act on each project's attachment to the host (its windows there).
 * An address edit disconnects and closes those attachments too (they are counted in the preview's `disconnects`),
 * and an attachment rebuilt afterwards resolves the host's new address.
 */
import { createHash } from 'node:crypto';
import {
  assignShortCodes,
  formatHostAddress,
  hostRemoveBlock,
  hueAt,
  LOCAL_HOST_ID,
  LOCAL_HOST_NAME,
  LOCAL_SHORT_CODE,
  normalizeHostAddress,
  normalizeHostName,
  type HostActionResult,
  type HostAddress,
  type HostEditPreview,
  type HostEditResult,
  type HostInfo,
  type HostUses,
} from '@shared/hosts';
import type { ConnectionSpec, ConnectionStatus, RemoteConnectionSpec } from '@shared/providers/types';
import type { HostEditWrite, HostRecord, HostRemoveWrite } from '../store/hosts';
import { describeScopeId, parseTerminalScopeId } from '@shared/hostProject/scope';

/** The identity of a remote address and where it resolves to. */
export interface HostIdentity {
  /** The SSH pool key (`hostLinkKey`). */
  key: string;
  /** The resolved target (`~/.ssh/config` applied). */
  target: { user: string; host: string; port: number; identityPath: string | undefined };
}

export interface HostsServiceDeps {
  /** Every project in the user's order (the store). */
  listProjects(): ReadonlyArray<{ id: string; connection: ConnectionSpec }>;
  /** The host rows (store/hosts.ts). */
  records: {
    /** Create the missing records for `keys`; list all (oldest first). */
    ensure(keys: readonly string[]): HostRecord[];
    setLabel(id: string, label: string | null): boolean;
    /** Stored addresses of hosts added in the dialog, by host id. */
    addresses(): ReadonlyMap<string, HostAddress>;
    /** Add a host without a project (record, address, name). */
    add(input: { identityKey: string; label: string | null; address: HostAddress }): HostRecord;
    /** Apply a confirmed address edit (projects and host rows, one transaction, compared first). */
    applyEdit(write: HostEditWrite): void;
    /** What names each host by id besides its projects (window records, panel pins, note locations). */
    uses(): ReadonlyMap<string, HostUses>;
    /** Remove a host added in the dialog: re-checks in one transaction that nothing uses it, else writes nothing. */
    remove(write: HostRemoveWrite): void;
  };
  /** The identity of an address (production: `hostLinkKey` and `resolveSshTarget`). */
  identify(address: HostAddress): HostIdentity;
  /** The live state of the host with this key, when one was created (`HostConnectionManager.peek`). */
  hostStatus(key: string): ConnectionStatus | undefined;
  /** Every transition of every host (`HostConnectionManager.onHostStatus`). */
  onHostStatus(listener: (key: string, status: ConnectionStatus) => void): () => void;
  /** The projects' sessions (the SessionManager). */
  sessions: {
    connect(projectId: string): Promise<unknown>;
    disconnect(projectId: string): Promise<void>;
    /** Drop a session (eviction), as a project's own Edit does: no provider keeps the old address. */
    close(projectId: string): Promise<void>;
    isOpen(projectId: string): boolean;
    /**
     * Forget the persisted active project when it is one of `projectIds`, so `projects:get-active` does not
     * restore it (and connect it to the new address) by itself. A live active one is cleared by `close`.
     */
    forgetActive(projectIds: readonly string[]): void;
  };
  /** The projects changed (an address edit rewrote some): tell the windows. */
  projectsChanged(): void;
  /**
   * Window records of existing projects on hosts other than their home (P4.5), oldest first, with the typed address
   * a remote one was created under (null for this computer) and its directory. Absent: none.
   */
  windowUses?(): ReadonlyArray<{ hostId: string; projectId: string; address: HostAddress | null; directory: string }>;
  /** Attach a project to a host for its windows there, and connect it (`SessionManager.attach`). */
  attach?(projectId: string, hostId: string, directory: string): Promise<unknown>;
  /** The live attachments to `hostId` (scope ids), to disconnect with the host. */
  attachmentsOn?(hostId: string): string[];
}

interface RemoteGroup {
  key: string;
  target: HostIdentity['target'];
  first: RemoteConnectionSpec;
  projectIds: string[];
}

/** An address edit the user has not confirmed in its current form. */
export class HostEditChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostEditChangedError';
  }
}

/** How many times an edit disconnects projects that reconnected meanwhile before giving up. */
const DISCONNECT_ROUNDS = 3;

/** The project of a session id (a scope id of an attachment names its project; a project id is itself). */
function projectOfScope(id: string): string {
  return parseTerminalScopeId(id)?.projectId ?? id;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function addressOf(spec: RemoteConnectionSpec | HostAddress): HostAddress {
  return {
    user: spec.user,
    host: spec.host,
    port: spec.port,
    ...(spec.identityPath !== undefined ? { identityPath: spec.identityPath } : {}),
  };
}

/** A stable text of a value: object keys sorted, undefined dropped (the token's input). */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x as Record<string, unknown>)
            .filter(([, y]) => y !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : x,
  );
}

/** An edit as planned from the current state (the preview, plus what to write). */
interface EditPlan {
  preview: HostEditPreview;
  /** The token's input without the open projects (the state the write needs to be unchanged). */
  stateKey: string;
  memberIds: string[];
  write: HostEditWrite;
  /** The host the projects are on afterwards. */
  resultHostId: string;
}

export class HostsService {
  /** The last transition heard per host key: its `since` is when the state began. */
  private readonly lastStatus = new Map<string, ConnectionStatus>();
  private readonly listeners = new Set<() => void>();
  private readonly offStatus: () => void;

  constructor(private readonly deps: HostsServiceDeps) {
    this.offStatus = deps.onHostStatus((key, status) => {
      this.lastStatus.set(key, status);
      this.changed();
    });
  }

  dispose(): void {
    this.offStatus();
    this.listeners.clear();
  }

  /** Hear that the host list or a host's state changed (re-read with `list()`). */
  onChanged(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  /** Remote projects grouped by host identity, in the order of each host's first project. */
  private remoteGroups(): RemoteGroup[] {
    const groups = new Map<string, RemoteGroup>();
    for (const project of this.deps.listProjects()) {
      const spec = project.connection;
      if (spec.kind !== 'remote') continue;
      const { key, target } = this.deps.identify(addressOf(spec));
      const group = groups.get(key);
      if (group) group.projectIds.push(project.id);
      else groups.set(key, { key, target, first: spec, projectIds: [project.id] });
    }
    return [...groups.values()];
  }

  /**
   * Every host: this computer first (when a local project exists), then the remote hosts a project uses or that
   * were added in the dialog, in the order they were first seen. Creates the record (a new id) of a host identity
   * seen for the first time.
   */
  list(): HostInfo[] {
    const projects = this.deps.listProjects();
    const localIds = projects.filter((p) => p.connection.kind === 'local').map((p) => p.id);
    const groups = this.remoteGroups();
    const records = this.deps.records.ensure(groups.map((g) => g.key));
    const stored = this.deps.records.addresses();
    const byKey = new Map(groups.map((g) => [g.key, g]));
    // Hosts that windows of existing projects use besides the projects' homes (P4.5): the first window's address.
    const windowUses = this.deps.windowUses?.() ?? [];
    const byWindow = new Map<string, { address: HostAddress | null; projectIds: string[] }>();
    for (const w of windowUses) {
      const known = byWindow.get(w.hostId);
      if (known) {
        if (!known.projectIds.includes(w.projectId)) known.projectIds.push(w.projectId);
        known.address ??= w.address;
      } else byWindow.set(w.hostId, { address: w.address, projectIds: [w.projectId] });
    }
    // Hues follow the order of ALL records (a host whose projects were removed keeps its slot),
    // so a host's hue never changes because another host went away.
    const listed = records.flatMap((record, index) => {
      const group = byKey.get(record.identityKey);
      const added = stored.get(record.id);
      const windowed = byWindow.get(record.id)?.address ?? undefined;
      if (!group && !added && !windowed) return [];
      // A host's address is its first project's as typed; one with no project shows the address it was added with,
      // else the address its first window was created under.
      const address = group ? addressOf(group.first) : (added ?? windowed!);
      const target = group ? group.target : this.deps.identify(address).target;
      return [
        { record, index, key: record.identityKey, address, target, projectIds: group?.projectIds ?? [], added: !!added },
      ];
    });
    const names = listed.map(({ record, address }) => record.label ?? address.host);
    const uses = listed.length > 0 ? this.deps.records.uses() : new Map<string, HostUses>();
    const codes = assignShortCodes(names);

    const hosts: HostInfo[] = [];
    const windowProjectIds = (hostId: string): string[] => byWindow.get(hostId)?.projectIds ?? [];
    if (localIds.length > 0 || byWindow.has(LOCAL_HOST_ID)) {
      hosts.push({
        hostId: LOCAL_HOST_ID,
        kind: 'local',
        name: LOCAL_HOST_NAME,
        named: false,
        shortCode: LOCAL_SHORT_CODE,
        hue: null,
        address: null,
        addressFields: null,
        target: null,
        identityFile: null,
        state: 'connected',
        detail: null,
        since: null,
        projectIds: localIds,
        ...(byWindow.has(LOCAL_HOST_ID) ? { windowProjectIds: windowProjectIds(LOCAL_HOST_ID) } : {}),
        uses: null,
        added: false,
      });
    }
    listed.forEach(({ record, index, key, address, target, projectIds, added }, i) => {
      const heard = this.lastStatus.get(key);
      const live = heard ?? this.deps.hostStatus(key);
      hosts.push({
        hostId: record.id,
        kind: 'remote',
        name: names[i]!,
        named: record.label !== null,
        shortCode: codes[i]!,
        hue: hueAt(index),
        address: formatHostAddress(address),
        addressFields: address,
        target: `${target.user}@${target.host}:${target.port}`,
        identityFile: target.identityPath ?? null,
        state: live?.state ?? 'disconnected',
        detail: live?.detail ?? null,
        // A status read without a transition carries the read time, not when the state began.
        since: heard?.since ?? null,
        projectIds,
        ...(byWindow.has(record.id) ? { windowProjectIds: windowProjectIds(record.id) } : {}),
        uses: { ...(uses.get(record.id) ?? { windows: 0, orphanWindows: 0, pins: 0, notes: 0 }) },
        added,
      });
    });
    return hosts;
  }

  /** The remote host with this id and its projects; throws for this computer or an unknown id. */
  private remoteHost(hostId: string, action: string): HostInfo {
    if (hostId === LOCAL_HOST_ID) throw new Error(`this computer cannot be ${action}`);
    const host = this.list().find((h) => h.hostId === hostId);
    if (!host) throw new Error(`unknown host: ${hostId}`);
    return host;
  }

  /**
   * Connect every project of the host without making any of them active. They share
   * the host's one connect (single flight in `HostConnection.ensure`). A project
   * that fails is reported; the others still connect.
   */
  async connect(hostId: string): Promise<HostActionResult> {
    const host = this.remoteHost(hostId, 'connected or disconnected');
    // The projects with windows on the host besides their home (P4.5), each by its first window's directory there.
    const attached = new Map<string, string>();
    for (const w of this.deps.windowUses?.() ?? []) {
      if (w.hostId === hostId && !attached.has(w.projectId)) attached.set(w.projectId, w.directory);
    }
    // A host is connected through its projects; one added without a project has nothing to connect yet.
    if (host.projectIds.length === 0 && (attached.size === 0 || !this.deps.attach)) {
      throw new Error(`no project uses ${host.name} yet: add one to connect`);
    }
    const ids = [...host.projectIds, ...(this.deps.attach ? [...attached.keys()].filter((id) => !host.projectIds.includes(id)) : [])];
    for (const id of host.projectIds) attached.delete(id); // a project at home there is connected by its own session
    const results = await Promise.allSettled([
      ...host.projectIds.map((id) => this.deps.sessions.connect(id)),
      ...(this.deps.attach ? [...attached].map(([id, dir]) => this.deps.attach!(id, hostId, dir)) : []),
    ]);
    return {
      projectIds: ids,
      failures: results.flatMap((r, i) =>
        r.status === 'rejected' ? [{ projectId: ids[i]!, message: errorMessage(r.reason) }] : [],
      ),
    };
  }

  /**
   * Disconnect every open project of the host; the host disconnects when its last
   * project lets go. Agent sessions and terminals keep running on the host.
   */
  async disconnect(hostId: string): Promise<HostActionResult> {
    const host = this.remoteHost(hostId, 'connected or disconnected');
    // Each project's attachment to the host (its windows there) goes with it (P4.5): the host lets go with the last.
    const open = [...host.projectIds, ...(this.deps.attachmentsOn?.(hostId) ?? [])].filter((id) =>
      this.deps.sessions.isOpen(id),
    );
    const results = await Promise.allSettled(open.map((id) => this.deps.sessions.disconnect(id)));
    // The result names projects (an attachment's scope id never leaves main).
    return {
      projectIds: [...new Set(open.map(projectOfScope))],
      failures: results.flatMap((r, i) =>
        r.status === 'rejected' ? [{ projectId: projectOfScope(open[i]!), message: errorMessage(r.reason) }] : [],
      ),
    };
  }

  /** Name a remote host (an empty name restores the default). Changes nothing but the name. */
  rename(hostId: string, name: unknown): HostInfo {
    const label = normalizeHostName(name);
    this.remoteHost(hostId, 'renamed');
    if (!this.deps.records.setLabel(hostId, label)) throw new Error(`unknown host: ${hostId}`);
    this.changed();
    return this.list().find((h) => h.hostId === hostId)!;
  }

  /**
   * Add a remote host without a project (Add host…): its record, its address as typed and an optional name. Nothing
   * connects. An address that is already a listed host is refused; one that was a host before (its projects were
   * removed) brings that host back with its id and hue.
   */
  add(name: unknown, rawAddress: unknown): HostInfo {
    const label = name === undefined || name === null ? null : normalizeHostName(name);
    const address = normalizeHostAddress(rawAddress, { withIdentity: true });
    const { key } = this.deps.identify(address);
    const listed = this.list();
    const existing = this.deps.records.ensure([]).find((r) => r.identityKey === key);
    const same = existing ? listed.find((h) => h.hostId === existing.id) : undefined;
    if (same) throw new Error(`${formatHostAddress(address)} is already the host ${same.name}`);
    const record = this.deps.records.add({ identityKey: key, label, address });
    this.changed();
    return this.list().find((h) => h.hostId === record.id)!;
  }

  /**
   * Remove a remote host added by mistake (Remove in the Hosts dialog): only one added in the dialog that nothing uses
   * (no project, window record, panel pin or note location) and that is not connected. `expectAddress` is the address
   * the user confirmed (`HostInfo.address`): a host that changed since is refused. The store checks again inside the
   * transaction that writes (a project added meanwhile refuses). The host is no longer listed; its record stays, so
   * a later Add of the same address works and gets its id and hue back. Nothing connects, and consent (keyed by each
   * project's typed address) is not touched.
   */
  remove(hostId: string, expectAddress: unknown): void {
    const host = this.remoteHost(hostId, 'removed');
    if (typeof expectAddress !== 'string' || expectAddress !== host.address) {
      throw new HostEditChangedError('the host changed since you chose to remove it: review it again');
    }
    const blocked = hostRemoveBlock(host);
    if (blocked !== null) throw new Error(`${host.name} cannot be removed: ${blocked}`);
    const stored = this.deps.records.addresses().get(hostId);
    if (!stored) throw new Error(`${host.name} cannot be removed: only a host added in this dialog can be`);
    this.deps.records.remove({ hostId, expect: stored, keyOf: (spec) => this.deps.identify(addressOf(spec)).key });
    this.changed();
  }

  /** What editing the host's address to `rawAddress` would do, from the current state. */
  previewEdit(hostId: string, rawAddress: unknown): HostEditPreview {
    return this.planEdit(hostId, rawAddress).preview;
  }

  private planEdit(hostId: string, rawAddress: unknown): EditPlan {
    const host = this.remoteHost(hostId, 'edited');
    const next = normalizeHostAddress(rawAddress, { withIdentity: false, current: host.addressFields });
    const records = this.deps.records.ensure([]);
    const record = records.find((r) => r.id === hostId);
    if (!record) throw new Error(`unknown host: ${hostId}`);
    const stored = this.deps.records.addresses().get(hostId);
    const byId = new Map(this.deps.listProjects().map((p) => [p.id, p.connection]));
    // Only user, host and port change: each project keeps its path, identity file and everything else.
    const projects = host.projectIds.map((id) => {
      const expect = byId.get(id) as RemoteConnectionSpec;
      return { id, expect, connection: { ...expect, user: next.user, host: next.host, port: next.port } };
    });
    const storedNext = stored ? { ...stored, user: next.user, host: next.host, port: next.port } : undefined;
    const to = formatHostAddress(next);
    // A host listed only because other projects' windows run there (P4.5) has nothing an edit could rewrite: its
    // address is the one those windows were created with, kept in their records.
    if (projects.length === 0 && !stored) {
      throw new Error(
        `${host.name} is listed only for the windows of other projects: its address is the one they were created with, and an edit does not change it`,
      );
    }
    const unchanged =
      projects.every((p) => formatHostAddress(p.expect) === to) && (!stored || formatHostAddress(stored) === to);
    if (unchanged) throw new Error(`the address of ${host.name} is already ${to}`);

    const keys = new Set([
      ...projects.map((p) => this.deps.identify(addressOf(p.connection)).key),
      ...(storedNext ? [this.deps.identify(storedNext).key] : []),
    ]);
    if (keys.size > 1) {
      throw new Error(
        `the projects of ${host.name} would be on different hosts at ${to} (their identity files differ): edit them in Manage projects`,
      );
    }
    const newKey = [...keys][0]!;
    const listed = this.list();
    let outcome: HostEditPreview['outcome'] = 'new-identity';
    let joins: HostEditPreview['joins'] = null;
    if (newKey === record.identityKey) outcome = 'same-host';
    else {
      const other = records.find((r) => r.identityKey === newKey);
      if (other) {
        const otherName = listed.find((h) => h.hostId === other.id)?.name ?? other.label ?? next.host;
        // A host added in the dialog is its address: it cannot become another host.
        if (stored) throw new Error(`${to} is already the host ${otherName}`);
        outcome = 'joins-host';
        joins = { hostId: other.id, name: otherName };
      }
    }
    // What the write depends on (re-checked after the disconnects, when nothing is open any more) ...
    const stateKey = createHash('sha256')
      .update(
        canonical({
          hostId,
          identityKey: record.identityKey,
          to,
          newKey,
          outcome,
          joins: joins?.hostId ?? null,
          projects: projects.map((p) => [p.id, p.expect]),
          stored: stored ?? null,
        }),
      )
      .digest('hex');
    // ... and the token the user confirms: that state plus exactly the projects the preview says will disconnect,
    // including each project whose windows reach the host through an attachment (P4.5): an attachment built on the
    // old address must not outlive the edit.
    const disconnects = [...new Set(this.openOn(hostId, host.projectIds).map(projectOfScope))];
    const token = createHash('sha256').update(canonical({ stateKey, disconnects })).digest('hex');
    return {
      stateKey,
      preview: {
        hostId,
        from: host.address ?? to,
        to,
        outcome,
        joins,
        projects: projects.map((p) => ({ projectId: p.id, from: formatHostAddress(p.expect), to })),
        disconnects,
        token,
      },
      memberIds: host.projectIds,
      write: {
        projects,
        ...(outcome === 'new-identity' ? { rekey: { hostId, identityKey: newKey } } : {}),
        ...(storedNext ? { address: { hostId, address: storedNext } } : {}),
      },
      resultHostId: joins?.hostId ?? hostId,
    };
  }

  /** The open sessions on `hostId`: its projects' own and every project's attachment to it (scope ids). */
  private openOn(hostId: string, memberIds: readonly string[]): string[] {
    return [...memberIds, ...(this.deps.attachmentsOn?.(hostId) ?? [])].filter((id) => this.deps.sessions.isOpen(id));
  }

  /**
   * Apply an address edit the user confirmed (`token` from `previewEdit`). Every open project of the host, and every
   * project's attachment to it (its windows there, P4.5), is disconnected first, through its session (the normal disconnect edge; the host goes down with its last
   * project), and its cached session is dropped, so nothing keeps a connection to the old address. Only then are
   * the projects' connections and the host's rows written, in one transaction. A state that changed since the
   * preview, a disconnect that failed, or a project that kept reconnecting writes nothing. Projects are not
   * connected again: the new address is verified (host key, consent) when the user connects.
   */
  async editAddress(hostId: string, rawAddress: unknown, token: unknown): Promise<HostEditResult> {
    if (typeof token !== 'string' || token.length === 0) {
      throw new Error('an address edit needs the confirmation of its preview');
    }
    const first = this.planEdit(hostId, rawAddress);
    // The token covers the projects the preview said would disconnect: one opened since is not disconnected unseen.
    if (first.preview.token !== token) {
      throw new HostEditChangedError('the host changed since this change was reviewed: review it again');
    }
    const confirmed = new Set(first.preview.disconnects);
    const disconnected: string[] = [];
    // From here the edit goes ahead: a remembered active project of the host (a cold-boot restore that failed, or
    // one still connecting) must not reconnect by itself when the windows re-read the projects.
    this.deps.sessions.forgetActive(first.memberIds);
    let plan: EditPlan;
    try {
      for (let round = 0; ; round += 1) {
        const open = this.openOn(hostId, first.memberIds);
        if (open.length === 0) break;
        if (round === DISCONNECT_ROUNDS) {
          throw new Error('a project of the host kept reconnecting: the address was not changed');
        }
        // Only projects the user saw listed: another one that connected meanwhile is left alone.
        if (open.some((id) => !confirmed.has(projectOfScope(id)))) {
          throw new HostEditChangedError(
            'another project of the host connected since this change was reviewed: the address was not changed, review it again',
          );
        }
        for (const id of open.map(projectOfScope)) if (!disconnected.includes(id)) disconnected.push(id);
        const results = await Promise.allSettled(
          open.map(async (id) => {
            await this.deps.sessions.disconnect(id);
            await this.deps.sessions.close(id);
          }),
        );
        const failed = results.flatMap((r, i) =>
          r.status === 'rejected' ? [`${describeScopeId(open[i]!)}: ${errorMessage(r.reason)}`] : [],
        );
        if (failed.length > 0) throw new Error(`could not disconnect ${failed.join('; ')}: the address was not changed`);
      }
      // No await from here to the write: the plan, the open check and the write see one state.
      plan = this.planEdit(hostId, rawAddress);
      if (plan.stateKey !== first.stateKey) {
        throw new HostEditChangedError(
          'the host changed while its projects disconnected: the address was not changed, review it again',
        );
      }
      this.deps.records.applyEdit(plan.write);
    } catch (err) {
      // Sessions already closed (main's active project may be cleared): the windows must re-read, edit or not.
      if (disconnected.length > 0) {
        this.changed();
        this.deps.projectsChanged();
      }
      throw err;
    }
    this.changed();
    this.deps.projectsChanged();
    return {
      host: this.list().find((h) => h.hostId === plan.resultHostId)!,
      projectIds: plan.memberIds,
      disconnected,
    };
  }
}

/** Clear the persisted active project (what `projects:get-active` restores) when it is one of `projectIds`. */
export function forgetPersistedActive(
  read: () => string | null,
  write: (projectId: string | null) => void,
  projectIds: readonly string[],
): void {
  const persisted = read();
  if (persisted !== null && projectIds.includes(persisted)) write(null);
}
