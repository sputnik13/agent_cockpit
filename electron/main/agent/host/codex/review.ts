/**
 * Codex `/review [target]`: the pane's typed form of Codex's review picker, run as `review/start` (delivery
 * `inline`, so the review is a turn of the session's own thread). Pure.
 *
 * Every target only names what codex reads: the working tree's uncommitted changes, the changes against a base
 * branch, one commit, or the user's own instructions. A branch or commit is passed to codex as a name only after it
 * passed the checks below, so nothing that reads as a git option reaches it.
 */
import type { AgentCommand } from '@shared/agent/types';

export type ReviewTarget =
  | { type: 'uncommittedChanges' }
  | { type: 'baseBranch'; branch: string }
  | { type: 'commit'; sha: string; title: null }
  | { type: 'custom'; instructions: string };

export const REVIEW_COMMAND: AgentCommand = {
  name: 'review',
  description: 'Ask Codex to review changes: uncommitted (default), against a base branch, one commit, or your own instructions',
  argumentHint: '[uncommitted | base <branch> | commit <sha> | <instructions>]',
  source: 'builtin',
};

/** A branch name as git accepts it, never one that starts like an option (`git check-ref-format`, simplified). */
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*@\{)(?!.*\/\/)(?!.*\.lock$)(?!.*[/.]$)[A-Za-z0-9._/+-]+$/;
/** An abbreviated or full commit id. */
const SHA = /^[0-9a-f]{4,64}$/i;

/**
 * The review a `/review` line asks for; null when the text is not `/review`. `error` when a target keyword names
 * something that is not a branch or a commit (the line is refused, nothing is sent).
 *
 *  - `/review` or `/review uncommitted`: the working tree's uncommitted changes;
 *  - `/review base <branch>`: the changes against that branch;
 *  - `/review commit <sha>`: that commit;
 *  - `/review <anything else>`: a review following those instructions.
 */
export function parseReviewCommand(text: string): { target: ReviewTarget } | { error: string } | null {
  const m = /^\/review(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return null;
  const rest = (m[1] ?? '').trim();
  if (!rest || rest.toLowerCase() === 'uncommitted') return { target: { type: 'uncommittedChanges' } };
  const words = rest.split(/\s+/);
  const keyword = words[0]!.toLowerCase();
  if ((keyword === 'base' || keyword === 'commit') && words.length <= 2) {
    const name = words[1];
    if (!name) return { error: keyword === 'base' ? 'Name the base branch: /review base <branch>' : 'Name the commit: /review commit <sha>' };
    if (keyword === 'base') return BRANCH.test(name) ? { target: { type: 'baseBranch', branch: name } } : { error: `Not a branch name: ${name}` };
    return SHA.test(name) ? { target: { type: 'commit', sha: name, title: null } } : { error: `Not a commit id: ${name}` };
  }
  return { target: { type: 'custom', instructions: rest } };
}
