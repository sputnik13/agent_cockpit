/**
 * The broker's wire format, read from `helper agent-bridge` (remote-helper/agent_bridge.go):
 * one JSON reply line, then lines `<seq> <line>` (replayable frames), `0 <json>` (a direct
 * line for this attach only), `gap <firstSeq>`, `exit <code>` and `error input-full`.
 * Bytes are split into lines first; only a whole line is decoded.
 */

export interface BrokerReply {
  ok: boolean;
  error?: string;
  attached?: boolean;
  exited?: boolean;
  exitCode?: number;
  nextSeq?: number;
  gap?: boolean;
  firstSeq?: number;
  [key: string]: unknown;
}

export type BrokerEvent =
  | { type: 'reply'; reply: BrokerReply }
  | { type: 'frame'; seq: number; line: string }
  | { type: 'direct'; line: string }
  | { type: 'gap'; firstSeq: number }
  | { type: 'exit'; code: number }
  | { type: 'input-full' };

/** A broker frame is at most 16 MiB; one line carries a little more. */
export const MAX_LINE_BYTES = 17 << 20;

export class FrameError extends Error {
  /** Events parsed from the same chunk before the bad line: they are still good. */
  events: BrokerEvent[] = [];
}

const NL = 0x0a;

export class FrameParser {
  private chunks: Uint8Array[] = [];
  private size = 0;
  private sawReply = false;
  private readonly decoder = new TextDecoder('utf-8');

  /** Feeds raw bytes (split anywhere) and returns the events of every completed line. */
  feed(data: Uint8Array): BrokerEvent[] {
    const out: BrokerEvent[] = [];
    try {
      return this.feedInto(data, out);
    } catch (e) {
      if (e instanceof FrameError) e.events = out;
      throw e;
    }
  }

  private feedInto(data: Uint8Array, out: BrokerEvent[]): BrokerEvent[] {
    let start = 0;
    for (let i = data.indexOf(NL, start); i >= 0; i = data.indexOf(NL, start)) {
      const piece = data.subarray(start, i);
      if (this.size + piece.length > MAX_LINE_BYTES) throw new FrameError('line too long');
      out.push(this.parse(this.take(piece)));
      start = i + 1;
    }
    const rest = data.subarray(start);
    if (rest.length > 0) {
      this.size += rest.length;
      if (this.size > MAX_LINE_BYTES) throw new FrameError('line too long');
      this.chunks.push(rest.slice());
    }
    return out;
  }

  private take(last: Uint8Array): Uint8Array {
    if (this.chunks.length === 0) return last;
    const all = new Uint8Array(this.size + last.length);
    let at = 0;
    for (const c of this.chunks) {
      all.set(c, at);
      at += c.length;
    }
    all.set(last, at);
    this.chunks = [];
    this.size = 0;
    return all;
  }

  private parse(bytes: Uint8Array): BrokerEvent {
    const line = this.decoder.decode(bytes);
    if (!this.sawReply) {
      this.sawReply = true;
      let reply: unknown;
      try {
        reply = JSON.parse(line);
      } catch {
        throw new FrameError('the broker did not answer with a reply line');
      }
      if (typeof reply !== 'object' || reply === null || Array.isArray(reply)) throw new FrameError('bad reply line');
      return { type: 'reply', reply: reply as BrokerReply };
    }
    if (line === 'error input-full') return { type: 'input-full' };
    const sp = line.indexOf(' ');
    const head = sp < 0 ? line : line.slice(0, sp);
    const tail = sp < 0 ? '' : line.slice(sp + 1);
    if (head === 'gap') return { type: 'gap', firstSeq: this.num(tail) };
    if (head === 'exit') return { type: 'exit', code: this.num(tail) };
    const seq = this.num(head);
    return seq === 0 ? { type: 'direct', line: tail } : { type: 'frame', seq, line: tail };
  }

  private num(s: string): number {
    const n = Number(s);
    if (!/^(0|[1-9]\d*)$/.test(s) || !Number.isSafeInteger(n)) throw new FrameError(`bad number in line: ${s.slice(0, 40)}`);
    return n;
  }
}
