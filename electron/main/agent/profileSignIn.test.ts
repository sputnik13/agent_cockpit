import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { expect, it, vi } from 'vitest';
import { ProfileSignIn } from './profileSignIn';

const webContents = () => Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as WebContents;

it('shows a device challenge only to its owner and verifies readiness after completion', async () => {
  const subject = new ProfileSignIn();
  const owner = webContents();
  const gate = Promise.withResolvers<void>();
  const profileAccountStatus = vi.fn().mockResolvedValue({ chatgpt: true, ready: true });
  const id = subject.start(owner, {
    revalidate: vi.fn(),
    named: { reserve: vi.fn(), client: {
      namespace: 'content', list: async () => [], profileAccountStatus,
      signInToProfile: async (_signal: AbortSignal, check: () => void, onCode: (code: string) => void) => {
        check();
        onCode('TEST-ONLY');
        await gate.promise;
      },
    } as never },
  });
  await vi.waitFor(() => expect(subject.status(owner, id)).toEqual({ state: 'pending', code: 'TEST-ONLY' }));
  expect(() => subject.status(webContents(), id)).toThrow('no longer available');
  gate.resolve();
  await vi.waitFor(() => expect(subject.status(owner, id)).toEqual({ state: 'complete' }));
  expect(profileAccountStatus).toHaveBeenCalledOnce();
  subject.cancel(owner, id);
});

it('requires a ChatGPT account even when another provider is runnable', async () => {
  const subject = new ProfileSignIn();
  const owner = webContents();
  const id = subject.start(owner, {
    revalidate: vi.fn(),
    named: { reserve: vi.fn(), client: {
      namespace: 'content', list: async () => [],
      signInToProfile: async () => undefined,
      profileAccountStatus: async () => ({ ready: true, chatgpt: false }),
    } as never },
  });
  await vi.waitFor(() => expect(subject.status(owner, id)).toMatchObject({ state: 'failed' }));
  subject.cancel(owner, id);
});

it('uses Pi device sign-in and verifies Pi’s own account in the selected home', async () => {
  const subject = new ProfileSignIn();
  const owner = webContents();
  const exchange = Promise.withResolvers<void>();
  const profileSubscriptionReady = vi.fn().mockResolvedValue(true);
  const signInToProfile = vi.fn(async (_signal: AbortSignal, revalidate: () => void, code: (value: string) => void) => {
    revalidate();
    code('TEST-ONLY');
    await exchange.promise;
  });
  const id = subject.start(owner, {
    revalidate: vi.fn(),
    named: { reserve: vi.fn(), client: {
      namespace: 'pi-content', list: async () => [], signInToProfile, profileSubscriptionReady,
    } as never },
  }, 'pi');
  await vi.waitFor(() => expect(subject.status(owner, id)).toEqual({ state: 'pending', code: 'TEST-ONLY' }));
  expect(signInToProfile).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), expect.any(Function), expect.any(Function), 'pi');
  expect(subject.page(owner, id)).toBe('https://auth.openai.com/codex/device');
  exchange.resolve();
  await vi.waitFor(() => expect(subject.status(owner, id)).toEqual({ state: 'complete' }));
  expect(profileSubscriptionReady).toHaveBeenCalledExactlyOnceWith('pi');
  subject.cancel(owner, id);
});

it.each(['claude', 'codex', 'pi', 'agy', 'grok'] as const)(
  'scopes the %s sign-in terminal to its owner and checks the selected account', async (harness) => {
    const subject = new ProfileSignIn();
    const owner = webContents();
    const stranger = webContents();
    const exchange = Promise.withResolvers<void>();
    const write = vi.fn();
    const profileSubscriptionReady = vi.fn().mockResolvedValue(true);
    const profileAccountStatus = vi.fn().mockResolvedValue({ chatgpt: true, ready: true });
    const signInThroughProfileTerminal = vi.fn(async (_harness: string, _signal: AbortSignal, check: () => void,
      ready: (send: typeof write) => void, output: (data: string) => void, browser: (url: string) => void) => {
      check();
      ready(write);
      output('c2lnbi1pbg==');
      browser('https://example.invalid/fixture');
      await exchange.promise;
    });
    const id = subject.start(owner, {
      revalidate: vi.fn(),
      named: { reserve: vi.fn(), client: {
        namespace: 'content', list: async () => [], profileSubscriptionReady, profileAccountStatus, signInThroughProfileTerminal,
      } as never },
    }, harness, true);
    await vi.waitFor(() => expect(subject.page(owner, id)).toBe('https://example.invalid/fixture'));
    expect(() => subject.status(stranger, id)).toThrow('no longer available');
    expect(() => subject.terminalInput(stranger, id, { data: 'wrong owner' })).toThrow('no longer available');
    expect(subject.status(owner, id)).toEqual({ state: 'terminal', chunks: ['c2lnbi1pbg=='], canOpenBrowser: true });
    expect(subject.status(owner, id)).toEqual({ state: 'terminal', chunks: [], canOpenBrowser: true });
    subject.terminalInput(owner, id, { data: '/login\r' });
    expect(write).toHaveBeenCalledExactlyOnceWith({ data: '/login\r' });
    exchange.resolve();
    await vi.waitFor(() => expect(subject.status(owner, id)).toEqual({ state: 'complete' }));
    expect(signInThroughProfileTerminal.mock.calls[0]?.[0]).toBe(harness);
    if (harness === 'codex') {
      expect(profileAccountStatus).toHaveBeenCalledOnce();
      expect(profileSubscriptionReady).not.toHaveBeenCalled();
    } else {
      expect(profileSubscriptionReady).toHaveBeenCalledExactlyOnceWith(harness);
      expect(profileAccountStatus).not.toHaveBeenCalled();
    }
    subject.cancel(owner, id);
  });

it('opens the Grok browser page only for the requesting launcher and verifies its saved account', async () => {
  const subject = new ProfileSignIn();
  const owner = webContents();
  const exchange = Promise.withResolvers<void>();
  const link = 'https://cursor.com/api/auth/login?redirect_uri=%2FloginDeepControl%3FredirectTarget%3Dcli';
  const profileSubscriptionReady = vi.fn().mockResolvedValue(true);
  const id = subject.start(owner, {
    revalidate: vi.fn(),
    named: { reserve: vi.fn(), client: {
      namespace: 'grok-content', list: async () => [], profileSubscriptionReady,
      signInToGrokProfile: async (_signal: AbortSignal, check: () => void, browser: (url: string) => void) => {
        check();
        browser(link);
        await exchange.promise;
      },
    } as never },
  }, 'grok');
  await vi.waitFor(() => expect(subject.status(owner, id)).toEqual({ state: 'awaiting-browser' }));
  expect(subject.page(owner, id)).toBe(link);
  expect(() => subject.page(webContents(), id)).toThrow('no longer available');
  expect(() => subject.submit(owner, id, 'fixture')).toThrow('no longer expected');
  exchange.resolve();
  await vi.waitFor(() => expect(subject.status(owner, id)).toEqual({ state: 'complete' }));
  expect(profileSubscriptionReady).toHaveBeenCalledExactlyOnceWith('grok');
  subject.cancel(owner, id);
});

it.each([
  ['claude', 'https://claude.ai/oauth/authorize?fixture'],
  ['agy', 'https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback'],
] as const)('keeps the %s browser link private and accepts a code only from its owner', async (harness, link) => {
  const subject = new ProfileSignIn();
  const owner = webContents();
  const stranger = webContents();
  const exchange = Promise.withResolvers<void>();
  const submit = vi.fn(() => exchange.resolve());
  const profileSubscriptionReady = vi.fn().mockResolvedValue(true);
  const id = subject.start(owner, {
    revalidate: vi.fn(),
    named: { reserve: vi.fn(), client: {
      namespace: 'content',
      list: async () => [{ harness: 'codex', live: true }],
      profileSubscriptionReady,
      signInToProfileWithCode: async (_signal: AbortSignal, _check: () => void, challenge: (url: string, send: typeof submit) => void) => {
        challenge(link, submit);
        await exchange.promise;
      },
    } as never },
  }, harness);
  await vi.waitFor(() => expect(subject.status(owner, id)).toEqual({ state: 'awaiting-code' }));
  expect(() => subject.page(stranger, id)).toThrow('no longer available');
  expect(() => subject.submit(stranger, id, 'fixture-code')).toThrow('no longer available');
  expect(subject.page(owner, id)).toBe(link);
  subject.submit(owner, id, 'fixture-code');
  expect(subject.status(owner, id)).toEqual({ state: 'submitting' });
  expect(() => subject.submit(owner, id, 'fixture-code')).toThrow('no longer expected');
  expect(() => subject.page(owner, id)).toThrow('no longer active');
  expect(submit).toHaveBeenCalledExactlyOnceWith('fixture-code');
  await vi.waitFor(() => expect(subject.status(owner, id)).toEqual({ state: 'complete' }));
  expect(profileSubscriptionReady).toHaveBeenCalledExactlyOnceWith(harness);
  subject.cancel(owner, id);
});

it.each(['destroyed', 'render-process-gone', 'did-start-navigation'])('cancels scoped sign-in on %s', async (event) => {
  const subject = new ProfileSignIn();
  const owner = webContents();
  const signal = Promise.withResolvers<AbortSignal>();
  const id = subject.start(owner, {
    revalidate: vi.fn(),
    named: { reserve: vi.fn(), client: {
      namespace: 'content', list: async () => [],
      signInToProfile: (request: AbortSignal) => {
        signal.resolve(request);
        return new Promise((_, reject) => request.addEventListener('abort', () => reject(request.reason), { once: true }));
      },
    } as never },
  });
  const request = await signal.promise;
  owner.emit(event, { isMainFrame: true, isSameDocument: false });
  expect(request.aborted).toBe(true);
  expect(() => subject.status(owner, id)).toThrow('no longer available');
});
