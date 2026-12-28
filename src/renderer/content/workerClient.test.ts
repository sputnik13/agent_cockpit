import { afterEach, describe, expect, it } from 'vitest';
import { createWorkerClient } from './workerClient';

interface FakeWorker {
  onmessage: ((e: { data: Record<string, unknown> }) => void) | null;
  onerror: (() => void) | null;
  postMessage: (m: { id: number }) => void;
}
const fake = (post: (self: FakeWorker, m: { id: number }) => void): FakeWorker => {
  const w: FakeWorker = { onmessage: null, onerror: null, postMessage: (m) => post(w, m) };
  return w;
};
const mk = () => createWorkerClient<{ q: number }, number>(() => Promise.reject(new Error('no real worker')), (d) => d.value as number | undefined);
const asWorker = (w: FakeWorker): Worker => w as unknown as Worker;

describe('createWorkerClient', () => {
  const c = mk();
  afterEach(() => c.setFactoryForTest(null));

  it('is null under test by default (inline fallback)', async () => {
    expect(await c.request({ q: 1 })).toBeNull();
  });
  it('resolves the picked result of a reply', async () => {
    c.setFactoryForTest(() => asWorker(fake((w, m) => w.onmessage?.({ data: { id: m.id, value: 7 } }))));
    expect(await c.request({ q: 1 })).toBe(7);
  });
  it('maps an error reply to null', async () => {
    c.setFactoryForTest(() => asWorker(fake((w, m) => w.onmessage?.({ data: { id: m.id, error: 'x', value: 7 } }))));
    expect(await c.request({ q: 1 })).toBeNull();
  });
  it('a throwing postMessage resolves null', async () => {
    c.setFactoryForTest(() => asWorker(fake(() => { throw new Error('clone'); })));
    expect(await c.request({ q: 1 })).toBeNull();
  });
  it('a crash resolves waiters null and latches the worker off', async () => {
    let made = 0;
    c.setFactoryForTest(() => { made += 1; return asWorker(fake((w) => w.onerror?.())); });
    expect(await c.request({ q: 1 })).toBeNull();
    expect(await c.request({ q: 2 })).toBeNull();
    expect(made).toBe(1);
  });
  it('a failing factory latches off without throwing', async () => {
    let made = 0;
    c.setFactoryForTest(() => { made += 1; throw new Error('boom'); });
    expect(await c.request({ q: 1 })).toBeNull();
    expect(await c.request({ q: 1 })).toBeNull();
    expect(made).toBe(1);
  });
});
