/**
 * Where a Content tab's file is read (step 4, P4.3). A tab opened from panels that show a location other than the
 * project's home carries that location (`ContentSelection.location`); every other tab reads at its project's home.
 * `ContentViewer` provides both here, and every reader of the tab's file (raw, rendered, folding, CSV, image, diff
 * bundle) reads through `contentReads`, which names the location by host and directory, or the tab's project. No
 * read is left to main's ambient active project: a tab with neither a location nor a project is refused.
 */
import { createContext, useContext, useMemo } from 'react';
import type { Location } from '@shared/hostProject/keys';
import type { DiffBundle, FileBytesOptions, FileBytesResult, FileReadOptions, FileReadResult } from '@shared/providers/types';
import { agentCockpit, useProjectsStore } from '@renderer/providerClient';

export const ContentLocationContext = createContext<Location | null>(null);

/**
 * The project whose Content panel shows the tab, provided by `ContentViewer`. Undefined outside a viewer: a reader
 * rendered on its own reads at the active project (still named in the request, never left to main).
 */
export const ContentProjectContext = createContext<string | null | undefined>(undefined);

/** The location the current Content tab reads at (null: the project's home, as before step 4). */
export function useContentLocation(): Location | null {
  return useContext(ContentLocationContext);
}

/** What a Content read is addressed to: the tab's location, else its project's home. */
export interface ContentAddress {
  projectId: string | null;
  location: Location | null;
}

/** The address of the current Content tab's reads (stable while neither part changes). */
export function useContentAddress(): ContentAddress {
  const provided = useContext(ContentProjectContext);
  const activeId = useProjectsStore((s) => s.activeId);
  const projectId = provided === undefined ? activeId : provided;
  const location = useContext(ContentLocationContext);
  return useMemo(() => ({ projectId, location }), [projectId, location]);
}

/** Thrown (as a rejected read) for a tab with no location and no project: nothing to address. */
export class ContentUnaddressedError extends Error {
  constructor() {
    super('no project to read this file from');
    this.name = 'ContentUnaddressedError';
  }
}

function projectOf(at: ContentAddress): string {
  if (at.projectId === null) throw new ContentUnaddressedError();
  return at.projectId;
}

export const contentReads = {
  async readFile(at: ContentAddress, path: string, opts?: FileReadOptions): Promise<FileReadResult> {
    return at.location
      ? agentCockpit.location.readFile(at.location, path, opts)
      : window.api.provider.readFile(path, opts, projectOf(at));
  },
  async readFileBytes(at: ContentAddress, path: string, opts?: FileBytesOptions): Promise<FileBytesResult> {
    return at.location
      ? agentCockpit.location.readFileBytes(at.location, path, opts)
      : window.api.provider.readFileBytes(path, opts, projectOf(at));
  },
  async getDiffBundle(at: ContentAddress, worktreePath: string, path: string, baseline?: string): Promise<DiffBundle> {
    return at.location
      ? agentCockpit.location.getDiffBundle(at.location, worktreePath, path, baseline)
      : agentCockpit.provider.getDiffBundle(worktreePath, path, baseline, projectOf(at));
  },
};
