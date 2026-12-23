/**
 * The host-owned bounded event log and folded snapshot of one session.
 * `seq` is monotonic within `epoch` (one per host start).
 */
import { emptyAgentView, foldAgentEvent, VIEW_CAPS, type AgentView, type ViewCaps } from '@shared/agent/fold';
import type { AgentEvent, AgentLogEntry } from '@shared/agent/types';

export const LOG_CAPS: ViewCaps = { entries: 5000, chars: 8_000_000 };

export type Replay = { kind: 'events'; events: AgentLogEntry[] } | { kind: 'snapshot'; snapshot: AgentView };

export class EventLog {
  private view: AgentView;
  private entries: Array<{ entry: AgentLogEntry; size: number }> = [];
  private size = 0;
  private seq = 0;
  /** Highest seq evicted by a cap: a client behind it cannot be replayed. */
  private floor = 0;

  constructor(
    readonly epoch: string,
    private readonly caps: ViewCaps = LOG_CAPS,
    private readonly viewCaps: ViewCaps = VIEW_CAPS,
  ) {
    this.view = emptyAgentView(epoch);
  }

  append(event: AgentEvent): AgentLogEntry {
    this.seq += 1;
    let recorded = event;
    this.view = foldAgentEvent(this.view, { epoch: this.epoch, seq: this.seq, event }, this.viewCaps);
    if (event.type === 'item' && event.item.status !== 'running') {
      // The completed item carries the final text, so its deltas can go.
      const id = event.item.id;
      const folded = this.view.entries.find((e) => e.type === 'item' && e.item.id === id);
      if (folded?.type === 'item') recorded = { type: 'item', item: folded.item };
      this.entries = this.entries.filter((e) => {
        const drop = e.entry.event.type === 'delta' && e.entry.event.itemId === id;
        if (drop) this.size -= e.size;
        return !drop;
      });
    }
    const entry: AgentLogEntry = { epoch: this.epoch, seq: this.seq, event: recorded };
    const size = JSON.stringify(recorded).length;
    this.entries.push({ entry, size });
    this.size += size;
    while (this.entries.length > this.caps.entries || (this.size > this.caps.chars && this.entries.length > 1)) {
      const gone = this.entries.shift()!;
      this.size -= gone.size;
      this.floor = gone.entry.seq;
    }
    return entry;
  }

  /** What a client that has seen up to `lastSeq` of `epoch` needs. */
  since(epoch?: string, lastSeq?: number): Replay {
    if (epoch === this.epoch && lastSeq !== undefined && lastSeq >= this.floor) {
      return { kind: 'events', events: this.entries.filter((e) => e.entry.seq > lastSeq).map((e) => e.entry) };
    }
    return { kind: 'snapshot', snapshot: this.view };
  }

  snapshot(): AgentView {
    return this.view;
  }

  /** The newest sequence number given out. */
  get head(): number {
    return this.seq;
  }
}
