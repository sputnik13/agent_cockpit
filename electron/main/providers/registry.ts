/**
 * ProviderRegistry — maps a project's connection kind to a factory that builds
 * a WorkspaceProvider. Keeps SessionManager decoupled from concrete providers
 * (and testable with fakes). main wires the Local/Remote factories at startup.
 */
import type { ConnectionSpec, ProjectKind, WorkspaceProvider } from './types';

export interface ProviderInput {
  projectId: string;
  spec: ConnectionSpec;
  /**
   * The session is a project's attachment to a host other than its home (step 4, P4.5), not the project's own
   * session. An attachment serves NO terminal callback: no socket is bound or injected for it, local or remote, and no
   * callback request is handled for it (a request would be attributed to the project and classified against the
   * home's root). Absent: the project's home session.
   */
  attachment?: boolean;
}

/** The terminal callback hooks a provider of `input` gets: none for an attachment, `hooks` for a home session. */
export function callbackHooksFor<T extends object>(input: ProviderInput, hooks: T): Partial<T> {
  return input.attachment === true ? {} : hooks;
}

export type ProviderFactory = (input: ProviderInput) => WorkspaceProvider;

export class ProviderRegistry {
  private factories = new Map<ProjectKind, ProviderFactory>();

  register(kind: ProjectKind, factory: ProviderFactory): void {
    this.factories.set(kind, factory);
  }

  create(input: ProviderInput): WorkspaceProvider {
    const factory = this.factories.get(input.spec.kind);
    if (!factory) {
      throw new Error(`no provider factory registered for kind '${input.spec.kind}'`);
    }
    return factory(input);
  }

  has(kind: ProjectKind): boolean {
    return this.factories.has(kind);
  }
}
