/**
 * A request/reply client for one shared Web Worker with an inline fallback left to the caller: `request`
 * resolves `null` whenever the worker cannot answer (not available, failed to start, crashed, a throwing
 * `postMessage`, an error reply), and the caller then computes inline. the `disabled` latch is set under test (no
 * functional Worker in vitest) and after the worker ever fails, so a broken worker is never retried.
 *
 * `load` must import the `?worker` virtual module dynamically so it is never evaluated under test.
 */
export interface WorkerClient<Req extends object, Res> {
  /** Posts `{ id, ...req }`; resolves the reply's value, or `null` when the worker cannot answer. */
  request(req: Req): Promise<Res | null>;
  /** Test-only: obtain the Worker from `factory` (un-latching the test default); `null` restores the default. */
  setFactoryForTest(factory: (() => Worker) | null): void;
}

export function createWorkerClient<Req extends object, Res>(
  load: () => Promise<Worker>,
  /** Reads the reply's result; the client maps an `error` reply to `null` itself. */
  pickResult: (data: Record<string, unknown>) => Res | null | undefined,
): WorkerClient<Req, Res> {
  const testMode = (): boolean => import.meta.env?.MODE === 'test';
  let worker: Worker | null = null;
  let disabled = testMode();
  let factoryOverride: (() => Worker) | null = null;
  let seq = 0;
  const pending = new Map<number, (r: Res | null) => void>();

  async function ensureWorker(): Promise<Worker | null> {
    if (disabled) return null;
    if (worker) return worker;
    try {
      const w = factoryOverride ? factoryOverride() : await load();
      w.onmessage = (e: MessageEvent<Record<string, unknown> & { id: number }>): void => {
        const resolve = pending.get(e.data.id);
        if (!resolve) return;
        pending.delete(e.data.id);
        resolve(e.data.error != null ? null : (pickResult(e.data) ?? null));
      };
      w.onerror = (): void => {
        // Worker crashed: disable it, and unblock anything waiting (null → inline).
        disabled = true;
        worker = null;
        for (const resolve of pending.values()) resolve(null);
        pending.clear();
      };
      worker = w;
      return w;
    } catch {
      disabled = true;
      return null;
    }
  }

  return {
    async request(req) {
      const w = await ensureWorker();
      if (!w) return null;
      return new Promise<Res | null>((resolve) => {
        const id = (seq += 1);
        pending.set(id, resolve);
        try {
          w.postMessage({ id, ...req });
        } catch {
          pending.delete(id);
          resolve(null);
        }
      });
    },
    setFactoryForTest(factory) {
      factoryOverride = factory;
      disabled = factory ? false : testMode();
      worker = null;
      pending.clear();
    },
  };
}
