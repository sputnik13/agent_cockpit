/**
 * Codex's history rewind (`thread/revert`): docs/design/agent-pane-controls.md "Rewind". Codex has no dry run, so
 * the adapter keeps the turns of its own thread it has seen, oldest first: read back from the history (every item
 * names its turn) and started live. A revert to a turn removes it and every later one.
 */

/** Most turn ids kept; a point older than these is refused as not one of the thread's. */
export const TURN_ORDER_LIMIT = 10_000;

export class TurnOrder {
  private ids: string[] = [];
  /** What came before the turns known is no longer known in order (`afterUnanswered`): older reads are not added. */
  private sealed = false;

  /** A turn that started now (the newest). Seen again: nothing changes. */
  add(id: string): void {
    if (!id || this.ids.includes(id)) return;
    this.ids.push(id);
    if (this.ids.length > TURN_ORDER_LIMIT) this.ids.shift();
  }

  /** Turns read back from the history, oldest first, all older than every turn known (one may be known already). */
  addOlder(ids: readonly string[]): void {
    if (this.sealed) return;
    const known = new Set(this.ids);
    const older = [...new Set(ids)].filter((id) => id && !known.has(id));
    this.ids = [...older, ...this.ids].slice(-TURN_ORDER_LIMIT);
  }

  /** How many turns a revert to `id` removes (it and every later one); null when it is not a known turn. */
  removedBy(id: string): number | null {
    const at = this.ids.indexOf(id);
    return at < 0 ? null : this.ids.length - at;
  }

  /** The thread was reverted to `id`: it and every later turn are gone. */
  revertTo(id: string): void {
    const at = this.ids.indexOf(id);
    if (at >= 0) this.ids = this.ids.slice(0, at);
  }

  has(id: string): boolean {
    return this.ids.includes(id);
  }

  /**
   * A revert to `point` got no answer; `newest` is the thread's newest turn as a fresh read gives it (null: the
   * thread has no turn; undefined: it could not be read). `reverted`: the thread now ends right before the point (or
   * is empty and the point was its first turn), so the point and every later turn are dropped here too. `kept`: it
   * still ends with the newest turn known, which says only that the revert had not run when it was read. `unknown`:
   * anything else; every turn known is forgotten, and older ones read later are not added, so no earlier message is
   * offered as a point with a count that may be wrong (turns that start from now on are counted as before).
   */
  afterUnanswered(point: string, newest: string | null | undefined): 'reverted' | 'kept' | 'unknown' {
    const at = this.ids.indexOf(point);
    let outcome: 'reverted' | 'kept' | 'unknown' = 'unknown';
    if (at >= 0 && newest === null && at === 0) outcome = 'reverted';
    else if (at >= 0 && newest && newest === this.ids.at(-1)) outcome = 'kept';
    else if (at > 0 && newest && newest === this.ids[at - 1]) outcome = 'reverted';
    if (outcome === 'reverted') this.revertTo(point);
    if (outcome === 'unknown') {
      this.ids = [];
      this.sealed = true;
    }
    return outcome;
  }

  get length(): number {
    return this.ids.length;
  }
}

/** Refused while a revert codex did not answer may still run. */
export const UNANSWERED_REVERT_WAITS =
  'Codex has not answered an earlier rewind, which may still run: attach the tab again to read the thread; nothing was removed';

/** The transcript's notice when codex reports a revert it did not answer. */
export const LATE_REVERT_TEXT =
  "Codex has now removed the chosen message and everything after it from its history (the rewind it did not answer). Codex no longer remembers them; the files on disk are unchanged.";

export const THREAD_CHANGED_SINCE_CONFIRM = 'The thread changed since you confirmed; nothing was removed';

/** The transcript's notice after a revert. */
export function revertedText(turns: number): string {
  return `Removed from Codex's history: ${turns} ${turns === 1 ? 'turn' : 'turns'}, from the chosen message on. Codex no longer remembers them; the files on disk are unchanged.`;
}

/** The transcript's notice when codex did not answer a revert, by what a read of the thread found right after. */
export function unansweredText(found: 'reverted' | 'kept' | 'unknown', turns: number): string {
  const lead = 'Codex did not answer the rewind.';
  if (found === 'reverted') return `${lead} The thread read right after ends before the chosen message, so it ran. ${revertedText(turns)}`;
  if (found === 'kept') {
    return (
      `${lead} The thread read right after still holds the chosen message, but codex may still remove it: if it ` +
      'does, this transcript says so. No other rewind is sent until then or until the tab attaches again.'
    );
  }
  return (
    `${lead} The thread could not be read in a way that tells whether it ran. No other rewind is sent until codex ` +
    'reports it or the tab attaches again (which reads the thread again).'
  );
}
