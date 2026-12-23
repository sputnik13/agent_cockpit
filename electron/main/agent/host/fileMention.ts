/**
 * `@` file mentions (docs/design/agent-pane-controls.md "File mentions"): the files of a session's directory that match
 * what follows the `@`, the same for every harness that reports `capabilities.fileMentions`. The search runs in the
 * helper on the session's host (local or remote), in the directory the session runs in, which main started it in after
 * resolving it for consent (`consentedRoot`). Only paths come back; the cockpit reads no file for a mention.
 */
import { HIDDEN_TEXT, MENTION_QUERY_LIMIT } from '@shared/agent/mention';
import type { MentionSearch } from '@shared/agent/types';
import type { BrokerClient } from './broker';

/** Throws when the session has no helper to search with, or the search text is not one a mention can hold. */
export async function searchMentionFiles(client: BrokerClient | null | undefined, cwd: string, query: string): Promise<MentionSearch> {
  if (!client || !cwd) throw new Error('This session cannot search its files');
  if (query.length > MENTION_QUERY_LIMIT || HIDDEN_TEXT.test(query) || /\s/.test(query)) throw new Error('That is not a file name to search for');
  return client.files(cwd, query);
}
