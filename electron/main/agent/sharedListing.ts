/**
 * One helper listing shared by the restore passes that ask it at the same time
 * (docs/ARCHITECTURE.md "Remote mux bridge per host": the restore pass per host).
 *
 * Every remote project on a host is served by the host's ONE helper, and `agent-list`
 * answers with every session of the profile on that helper; each project keeps only
 * its own. So when several projects of a host start their restore pass together (a
 * host whose projects reconnect at once), they share ONE listing: a pass that asks
 * while a listing of the same scope is in flight joins it. A pass that asks later
 * lists again, so each pass still sees the helper as it is at (or after) its own
 * connect. The scope names the helper process (the host and its helper epoch), so a
 * listing of a helper that has since been replaced is never handed out.
 */
export class SharedListing<T> {
  private readonly inFlight = new Map<string, Promise<T>>();

  constructor(
    private readonly deps: {
      /**
       * Which helper answers this project (projects with the same scope share a listing). `hostId`: the helper of
       * the project's presence on another host than its folder's.
       */
      scope: (projectId: string, hostId?: string) => string;
      /** List on that helper, through the project's presence there. */
      list: (projectId: string, hostId?: string) => Promise<T>;
    },
  ) {}

  list(projectId: string, hostId?: string): Promise<T> {
    const scope = this.deps.scope(projectId, hostId);
    const running = this.inFlight.get(scope);
    if (running) return running;
    let run: Promise<T>;
    try {
      run = this.deps.list(projectId, hostId);
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    this.inFlight.set(scope, run);
    const clear = (): void => {
      if (this.inFlight.get(scope) === run) this.inFlight.delete(scope);
    };
    run.then(clear, clear);
    return run;
  }
}

/**
 * The restore pass's `sessions` as main wires it (agent/index.ts): each project's own sessions (`listed`, the
 * manager's filter), taken from a helper listing it shares with the passes of the same scope that ask together.
 */
export function sharedRestoreSessions<L, S>(deps: {
  scope: (projectId: string, hostId?: string) => string;
  list: (projectId: string, hostId?: string) => Promise<L>;
  listed: (projectId: string, listing: () => Promise<L>, hostId?: string) => Promise<S>;
}): (projectId: string, hostId?: string) => Promise<S> {
  const listings = new SharedListing<L>({ scope: deps.scope, list: deps.list });
  return (projectId, hostId) => deps.listed(projectId, () => listings.list(projectId, hostId), hostId);
}
