/** Images in a prompt through the session engine: gated by the harness's flag, bytes to the adapter only. */
import { describe, expect, it } from 'vitest';
import type { AgentImage } from '@shared/agent/images';
import type { AgentEvent, AgentLogEntry } from '@shared/agent/types';
import { pngImage } from '@shared/agent/fixtures/images';
import type { Emit, HarnessAdapter } from './adapter';
import { EventLog } from './log';
import { HostSession, IMAGES_REFUSED } from './session';

class ImageAdapter implements HarnessAdapter {
  readonly harness = 'pi' as const;
  calls: unknown[][] = [];
  emit: Emit = () => {};
  images = true;
  probe = async () => ({ available: true });
  capabilities = () => ({ steer: true, images: this.images }) as never;
  async start(_o: { cwd: string }, emit: Emit): Promise<void> {
    this.emit = emit;
  }
  send(text: string, images?: AgentImage[]): void {
    this.calls.push(images ? ['send', text, images] : ['send', text]);
    this.emit({ type: 'turn', phase: 'started', turnId: text });
  }
  async steer(text: string, images?: AgentImage[]): Promise<void> {
    this.calls.push(images ? ['steer', text, images] : ['steer', text]);
  }
  setModel = async (): Promise<void> => {};
  rename = async (): Promise<void> => {};
  setSetting = async (): Promise<void> => {};
  mcpAction = async (): Promise<void> => {};
  interrupt = async (): Promise<void> => {};
  approve(): void {}
  answer(): void {}
  decline(): void {}
  async stop(): Promise<void> {}
}

async function setup() {
  const adapter = new ImageAdapter();
  const out: AgentLogEntry[] = [];
  const session = new HostSession(adapter, (e) => out.push(e), () => {}, new EventLog('e1'));
  await session.start('/x');
  const of = <T extends AgentEvent['type']>(t: T) => out.map((e) => e.event).filter((e): e is Extract<AgentEvent, { type: T }> => e.type === t);
  return { adapter, out, session, of };
}

const shot: AgentImage = { ...pngImage(), thumbnail: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==' };

describe('HostSession: images in a prompt', () => {
  it('hands the images to the adapter and puts only their refs in the log', async () => {
    const { adapter, out, session, of } = await setup();
    expect(await session.handle({ op: 'send', text: 'look', images: [shot] })).toEqual({ ok: true });
    expect(adapter.calls).toEqual([['send', 'look', [shot]]]);
    expect(of('user')).toEqual([{ type: 'user', text: 'look', images: [{ mimeType: 'image/png', bytes: 70, name: 'shot.png', thumbnail: shot.thumbnail }] }]);
    // The bytes are never in the log (the thumbnail is main's own small copy).
    expect(JSON.stringify(out).split(shot.data).length - 1).toBe(1);
    expect(JSON.stringify(out)).not.toContain(`"data":`);
  });

  it('refuses images where the harness, or the model in use, takes none', async () => {
    const { adapter, session, of } = await setup();
    adapter.images = false;
    expect(await session.handle({ op: 'send', text: 'look', images: [shot] })).toEqual({ ok: false, error: IMAGES_REFUSED });
    expect(adapter.calls).toEqual([]);
    expect(of('user')).toEqual([]);
    // A text-only message still goes.
    expect(await session.handle({ op: 'send', text: 'plain' })).toEqual({ ok: true });
    expect(adapter.calls).toEqual([['send', 'plain']]);
  });

  it('queues images with their message, counts them in the list and gives them back on a cancel', async () => {
    const { adapter, session, of } = await setup();
    await session.handle({ op: 'send', text: 'first' });
    await session.handle({ op: 'send', text: 'with', images: [shot, shot] });
    expect(of('queue').at(-1)).toEqual({ type: 'queue', items: [{ id: 'q2', text: 'with', images: 2 }] });
    expect(await session.handle({ op: 'queue-cancel', queueId: 'q2' })).toEqual({ ok: true, text: 'with', images: [shot, shot] });
    expect(adapter.calls).toEqual([['send', 'first']]);
  });

  it('does not send a queued message without its images when the model changed meanwhile, and keeps its text', async () => {
    const { adapter, session, of } = await setup();
    await session.handle({ op: 'send', text: 'first' });
    await session.handle({ op: 'send', text: 'my words', images: [shot] });
    await session.handle({ op: 'send', text: 'after' });
    adapter.images = false;
    adapter.emit({ type: 'turn', phase: 'ended', turnId: 'first', outcome: 'ok' });
    expect(adapter.calls).toEqual([['send', 'first'], ['send', 'after']]);
    expect(of('error').at(-1)?.message).toMatch(/^A queued message with an image was not sent: .*Its text: my words$/);
  });

  it('send now takes the images into the running turn, and refuses them for a model that takes none', async () => {
    const { adapter, session, of } = await setup();
    await session.handle({ op: 'send', text: 'first' });
    await session.handle({ op: 'send', text: 'now', images: [shot] });
    expect(await session.handle({ op: 'queue-send-now', queueId: 'q2' })).toEqual({ ok: true });
    expect(adapter.calls.at(-1)).toEqual(['steer', 'now', [shot]]);
    expect(of('user').at(-1)).toMatchObject({ text: 'now', images: [{ name: 'shot.png' }] });
    await session.handle({ op: 'send', text: 'later', images: [shot] });
    adapter.images = false;
    expect(await session.handle({ op: 'queue-send-now', queueId: 'q3' })).toEqual({ ok: false, error: IMAGES_REFUSED });
    expect(of('queue').at(-1)?.items).toEqual([{ id: 'q3', text: 'later', images: 1 }]);
  });
});
