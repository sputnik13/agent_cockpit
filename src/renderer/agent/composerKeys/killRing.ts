/**
 * The kill ring of the message boxes (docs/design/ui-pane-keybindings.md "Kill ring"): the text the cut keys took, newest
 * first, at most {@link KILL_RING_SIZE} entries, ONE per window (every pane's box shares it, as a shell's line editor
 * shares one per process). Memory only: never written anywhere, never the system clipboard, gone when the window is.
 *
 * Consecutive kills join into one entry (forward cuts append, backward cuts prepend), as in readline; any other key
 * ends the run (`breakRun`).
 */

export const KILL_RING_SIZE = 10;

export class KillRing {
  private entries: string[] = [];
  /** The last command was a kill: the next kill joins its entry. */
  private joining = false;
  /** The box the last kill was made in: a kill in another box starts an entry of its own. */
  private owner: unknown = null;

  /** Record a cut made in `owner` (a message box). */
  kill(text: string, direction: 'forward' | 'backward', owner: unknown = null): void {
    if (text.length === 0) return;
    if (this.joining && this.owner === owner && this.entries.length > 0) {
      const head = this.entries[0]!;
      this.entries[0] = direction === 'forward' ? head + text : text + head;
    } else {
      this.entries.unshift(text);
      if (this.entries.length > KILL_RING_SIZE) this.entries.length = KILL_RING_SIZE;
    }
    this.joining = true;
    this.owner = owner;
  }

  /** A key that is not a kill ends the run of joined kills. */
  breakRun(): void {
    this.joining = false;
  }

  get size(): number {
    return this.entries.length;
  }

  /** The entry `index` places back from the newest (wrapping), or null on an empty ring. */
  at(index: number): string | null {
    if (this.entries.length === 0) return null;
    const n = this.entries.length;
    return this.entries[((index % n) + n) % n]!;
  }

  clear(): void {
    this.entries = [];
    this.joining = false;
    this.owner = null;
  }
}

/** The window's one ring. */
export const killRing = new KillRing();
