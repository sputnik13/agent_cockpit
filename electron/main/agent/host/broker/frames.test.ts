import { describe, expect, it } from 'vitest';
import { FrameError, FrameParser, MAX_LINE_BYTES, type BrokerEvent } from './frames';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const STREAM =
  '{"ok":true,"nextSeq":3}\n1 {"a":"héllo ✓ 😀"}\n0 {"id":1,"result":2}\ngap 7\n7 x\nexit 3\nerror input-full\n';
const EXPECTED: BrokerEvent[] = [
  { type: 'reply', reply: { ok: true, nextSeq: 3 } },
  { type: 'frame', seq: 1, line: '{"a":"héllo ✓ 😀"}' },
  { type: 'direct', line: '{"id":1,"result":2}' },
  { type: 'gap', firstSeq: 7 },
  { type: 'frame', seq: 7, line: 'x' },
  { type: 'exit', code: 3 },
  { type: 'input-full' },
];

describe('FrameParser', () => {
  it('reads every line kind', () => {
    expect(new FrameParser().feed(enc(STREAM))).toEqual(EXPECTED);
  });

  it('gives the same events however the bytes are split, including inside a multibyte character', () => {
    const bytes = enc(STREAM);
    for (let cut = 1; cut < bytes.length; cut++) {
      const p = new FrameParser();
      const got = [...p.feed(bytes.subarray(0, cut)), ...p.feed(bytes.subarray(cut))];
      expect(got).toEqual(EXPECTED);
    }
    const p = new FrameParser();
    const got = Array.from(bytes).flatMap((b) => p.feed(Uint8Array.of(b)));
    expect(got).toEqual(EXPECTED);
  });

  it('keeps a frame line whole when it holds spaces and braces', () => {
    const p = new FrameParser();
    p.feed(enc('{"ok":true}\n'));
    expect(p.feed(enc('12 {"x": "a b  c"} tail\n'))).toEqual([{ type: 'frame', seq: 12, line: '{"x": "a b  c"} tail' }]);
  });

  it('refuses a first line that is not a reply', () => {
    expect(() => new FrameParser().feed(enc('1 {"a":1}\n'))).toThrow(FrameError);
    expect(() => new FrameParser().feed(enc('[1]\n'))).toThrow(FrameError);
  });

  it('refuses a bad sequence number', () => {
    const p = new FrameParser();
    p.feed(enc('{"ok":true}\n'));
    expect(() => p.feed(enc('abc x\n'))).toThrow(FrameError);
    expect(() => p.feed(enc('gap x\n'))).toThrow(FrameError);
  });

  it('reads a payload that looks like a control word as a frame', () => {
    const p = new FrameParser();
    p.feed(enc('{"ok":true}\n'));
    expect(p.feed(enc('5 exit 3\n6 error input-full\n7 gap 9\n'))).toEqual([
      { type: 'frame', seq: 5, line: 'exit 3' },
      { type: 'frame', seq: 6, line: 'error input-full' },
      { type: 'frame', seq: 7, line: 'gap 9' },
    ]);
  });

  it('refuses numbers that are not plain sequence numbers, and keeps the events before the bad line', () => {
    for (const bad of ['-0 x', '-5 z', '007 y', '9007199254740993 w', '1.5 v', ' 1 u']) {
      const p = new FrameParser();
      p.feed(enc('{"ok":true}\n'));
      let err: FrameError | undefined;
      try {
        p.feed(enc(`1 fine\n${bad}\n`));
      } catch (e) {
        err = e as FrameError;
      }
      expect(err, bad).toBeInstanceOf(FrameError);
      expect(err?.events).toEqual([{ type: 'frame', seq: 1, line: 'fine' }]);
    }
  });

  it('refuses a line over the limit, whole or built up from pieces', () => {
    const p = new FrameParser();
    p.feed(enc('{"ok":true}\n'));
    expect(() => p.feed(new Uint8Array(MAX_LINE_BYTES + 1).fill(120))).toThrow(FrameError);
    const q = new FrameParser();
    q.feed(enc('{"ok":true}\n'));
    q.feed(new Uint8Array(MAX_LINE_BYTES - 10).fill(120));
    expect(() => q.feed(new Uint8Array(20).fill(120))).toThrow(FrameError);
  });
});
