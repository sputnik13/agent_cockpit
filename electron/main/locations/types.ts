/**
 * Types of the location layer (docs/ARCHITECTURE.md "Watch ownership by location (host and root)"): a location is a
 * directory root on one host (`Location` in `@shared/hostProject/keys`), read and watched independently of which
 * project shows it.
 */
import type { WorkspaceProvider } from '../providers/types';

/** The read (and beads write) methods a location serves: the provider's read surface, by name. */
export type LocationReadMethod =
  | 'listWorktrees'
  | 'getChangeset'
  | 'getFileDiff'
  | 'getDiffBundle'
  | 'resolveBranchPoint'
  | 'readFile'
  | 'stat'
  | 'listDir'
  | 'resolvePath'
  | 'readFileBytes'
  | 'exportFile'
  | 'detectBeads'
  | 'getTaskGraph'
  | 'getTask'
  | 'beadsClose'
  | 'beadsReopen'
  | 'beadsComment'
  | 'beadsCreate'
  | 'beadsListComments';

/** The read surface of one location. A provider delegates its own reads to one rooted at its project's home. */
export type LocationReads = Pick<WorkspaceProvider, LocationReadMethod>;

/**
 * What a holder subscribes a location's watches through (today: the holder's provider). `rooted`: the source's primary
 * watch covers the working tree only (a provider's worktree watch rooted at a directory that is not its root, P4.3's
 * panel hold), with none of the git-state and `.beads` signals a provider's own `subscribeWatch` has. A location whose
 * primary is rooted takes a full source's primary as soon as a holder with one joins (see `LocationManager.hold`).
 */
export type LocationWatchSource = Pick<WorkspaceProvider, 'subscribeWatch' | 'subscribeWorktreeWatch'> & {
  readonly rooted?: true;
};
