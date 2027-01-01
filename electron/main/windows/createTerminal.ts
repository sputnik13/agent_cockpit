/**
 * Main creates a terminal window (`windows:create`, docs/ARCHITECTURE.md "Windows on Other Hosts"): through the
 * provider of the scope the request resolved to (the project's own session on its project folder's host, or its
 * attachment to another host), in the directory main resolved, and answers with what the renderer needs to show the
 * tab without waiting for a listing.
 *
 * Order, each step for a reason:
 * 1. A local session's callback socket bind is awaited BEFORE the pane exists: a pane keeps the variables it was
 *    started with (docs/ARCHITECTURE.md "Environment injection (invariant)").
 * 2. The provider creates the window under a key chosen here (`t<digits>`, the shape every terminal key has), a
 *    shell or the guarded harness session the caller passes. No
 *    view is attached: the body that mounts for the key attaches it, as for a pane listed after a restart.
 * 3. The folder is kept (`TerminalRecorder.created`): by pane key on the project folder's host, as the record's
 *    directory on another host.
 * 4. On another host the scope is listed once so the window's record exists, and the record is the answer. A listing
 *    that fails leaves the window in place and the answer without a record: the next listing records it.
 * 5. The folder becomes a recent folder of its host (not for a Claude, Codex or Pi window on a remote host or
 *    another host). A failure here never fails the create.
 */
import type { HarnessTerminalSpec } from '@shared/agent/terminalCommand';
import { parseTerminalScopeId } from '@shared/hostProject/scope';
import type { MuxTopologySnapshot, TerminalHandle } from '@shared/providers/types';
import type { TerminalWindowInfo } from '@shared/windows';

export interface CreateTerminalDeps {
  /** The live provider of a terminal scope, or undefined when it is gone. */
  provider: (scopeId: string) =>
    | {
        kind: 'local' | 'remote';
        projectId: string;
        createMuxWindow(id: string, cwd: string, harness?: HarnessTerminalSpec): Promise<TerminalHandle>;
        listMuxTopology(): Promise<MuxTopologySnapshot>;
      }
    | undefined;
  /** Resolves once a local project's callback socket is bound (or failed to bind). */
  callbackReady: (projectId: string) => Promise<void>;
  /** A New agent terminal is only offered when no named launch profile applies. */
  assertOrdinaryHarnessLaunch?: (projectId: string) => void;
  recorder: {
    created(scopeId: string, paneKey: string, directory: string): void;
    listed(scopeId: string, snapshot: MuxTopologySnapshot): void;
  };
  /** The recorded terminal windows of a project on hosts other than its project folder's. */
  windowsOf: (projectId: string) => TerminalWindowInfo[];
  /** The host of the project's own folder, or null. */
  homeHostOf: (projectId: string) => string | null;
  /** `directory` on `hostId` was used to start something. */
  folderUsed: (hostId: string, directory: string) => void;
  /** A new terminal key (tests). */
  newKey?: () => string;
  warn?: (message: string) => void;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A terminal key in the shape the mux has always used; effectively unique across reloads and projects. */
export const newTerminalKey = (): string => `t${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;

export function terminalCreator(deps: CreateTerminalDeps) {
  return async (
    scopeId: string,
    directory: string,
    harness?: HarnessTerminalSpec,
  ): Promise<{ terminalId: string; window?: TerminalWindowInfo }> => {
    const scope = parseTerminalScopeId(scopeId);
    const provider = deps.provider(scopeId);
    if (!scope || !provider) throw new Error('the project is no longer connected there');
    if (provider.kind === 'local') await deps.callbackReady(provider.projectId);
    if (harness) deps.assertOrdinaryHarnessLaunch?.(scope.projectId);
    const { id } = await provider.createMuxWindow((deps.newKey ?? newTerminalKey)(), directory, ...(harness ? [harness] : []));
    deps.recorder.created(scopeId, id, directory);
    let window: TerminalWindowInfo | undefined;
    if (scope.hostId !== null) {
      try {
        deps.recorder.listed(scopeId, await provider.listMuxTopology());
        window = deps.windowsOf(scope.projectId).find((w) => w.scopeId === scopeId && w.backendRef === id);
      } catch (err) {
        deps.warn?.(`a new terminal window was not recorded yet: ${errorText(err)}`);
      }
    }
    // A Claude, Codex or Pi window notes a recent folder only where it did before harness windows ran elsewhere:
    // this computer as the project folder's host. Grok's is noted wherever it runs.
    const unnoted = harness !== undefined && harness.harness !== 'grok' && (provider.kind === 'remote' || scope.hostId !== null);
    const hostId = scope.hostId ?? deps.homeHostOf(scope.projectId);
    if (hostId !== null && !unnoted) {
      try {
        deps.folderUsed(hostId, directory);
      } catch (err) {
        deps.warn?.(`recent folder not saved: ${errorText(err)}`);
      }
    }
    return { terminalId: id, ...(window ? { window } : {}) };
  };
}
