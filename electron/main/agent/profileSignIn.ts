import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import type { NamedProfileHarness, ProfileSignInStatus, ProfileTerminalInput } from '@shared/agent/launchProfiles';
import { HARNESS_LABELS } from '@shared/agent/types';
import type { ResolvedAgentLaunch } from './brokerManager';

export const CODEX_DEVICE_SIGN_IN_URL = 'https://auth.openai.com/codex/device';

export function watchSignInOwner(owner: WebContents, gone: () => void): () => void {
  const navigating = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
    if (details.isMainFrame && !details.isSameDocument) gone();
  };
  owner.once('destroyed', gone);
  owner.once('render-process-gone', gone);
  owner.on('did-start-navigation', navigating);
  return () => {
    owner.removeListener('destroyed', gone);
    owner.removeListener('render-process-gone', gone);
    owner.removeListener('did-start-navigation', navigating);
  };
}

interface Attempt {
  owner: WebContents;
  namespace: string;
  harness: NamedProfileHarness;
  status: ProfileSignInStatus;
  browserChallenge?: { url: string; submit?(code: string): void };
  terminal?: { send(input: ProfileTerminalInput): void; chunks: string[]; queued: number };
  stop(): void;
  revalidate(): void;
}

function active(status: ProfileSignInStatus): boolean {
  return status.state !== 'complete' && status.state !== 'failed';
}

/** Sign-in challenges live in memory and only their owners can use them. */
export class ProfileSignIn {
  private readonly attempts = new Map<string, Attempt>();

  start(owner: WebContents, launch: ResolvedAgentLaunch, harness: NamedProfileHarness = 'codex', terminal = false): string {
    if (owner.isDestroyed()) throw new Error('The launcher is closed.');
    const scoped = launch.named?.client;
    if (!scoped) throw new Error('Select a named launch profile first.');
    if ([...this.attempts.values()].some((attempt) => attempt.namespace === scoped.namespace && attempt.harness === harness && active(attempt.status))) {
      throw new Error('This profile already has a sign-in in progress.');
    }
    launch.revalidate();
    const id = randomUUID();
    const controller = new AbortController();
    let entryTimer: ReturnType<typeof setTimeout>;
    const drop = (): void => {
      attempt.stop();
      this.attempts.delete(id);
    };
    const finish = (status: ProfileSignInStatus): void => {
      if (controller.signal.aborted) return;
      delete attempt.browserChallenge;
      delete attempt.terminal;
      attempt.status = status;
      clearInterval(check);
      // Keep only the terminal status long enough for the dialog to see it.
      clearTimeout(entryTimer);
      entryTimer = setTimeout(drop, 60_000);
      entryTimer.unref();
    };
    const revalidate = (): void => launch.revalidate();
    const check = setInterval(() => {
      try {
        revalidate();
      } catch {
        finish({ state: 'failed', message: 'The launch profile or host changed during sign-in.' });
        controller.abort();
      }
    }, 1000);
    entryTimer = setTimeout(drop, 16 * 60_000);
    check.unref();
    entryTimer.unref();
    const attempt: Attempt = {
      owner, harness, namespace: scoped.namespace, status: { state: 'starting' },
      revalidate,
      stop: () => {
        controller.abort();
        clearInterval(check);
        clearTimeout(entryTimer);
        unwatch();
      },
    };
    const unwatch = watchSignInOwner(owner, drop);
    this.attempts.set(id, attempt);
    void (async () => {
      try {
        const running = (await scoped.list()).some((broker) => broker.live && broker.harness === harness);
        if (running) {
          const name = HARNESS_LABELS[harness];
          finish({ state: 'failed', message: `Close the running ${name} windows in this profile before signing in.` });
          return;
        }
        if (terminal) {
          await scoped.signInThroughProfileTerminal(harness, controller.signal, revalidate, (send) => {
            attempt.terminal = { send, chunks: [], queued: 0 };
            attempt.status = { state: 'terminal', chunks: [], canOpenBrowser: false };
          }, (chunk) => {
            const stream = attempt.terminal;
            if (!stream) return;
            stream.queued += chunk.length;
            if (stream.queued > 512 * 1024) throw new Error('The sign-in terminal stopped receiving output.');
            stream.chunks.push(chunk);
          }, (url) => {
            attempt.browserChallenge = { url };
          });
          const ready = harness === 'codex' ? (await scoped.profileAccountStatus()).chatgpt : await scoped.profileSubscriptionReady(harness);
          if (!ready) throw new Error('The account was not saved to this profile.');
        } else if (harness === 'codex' || harness === 'pi') {
          await scoped.signInToProfile(controller.signal, revalidate, (code) => { attempt.status = { state: 'pending', code }; }, harness);
          const ready = harness === 'pi' ? await scoped.profileSubscriptionReady('pi') : (await scoped.profileAccountStatus()).chatgpt;
          if (!ready) throw new Error('The ChatGPT account was not saved to this profile.');
        } else if (harness === 'claude' || harness === 'agy') {
          await scoped.signInToProfileWithCode(controller.signal, revalidate, (url, submit) => {
            attempt.browserChallenge = { url, submit };
            attempt.status = { state: 'awaiting-code' };
          }, harness);
          if (!(await scoped.profileSubscriptionReady(harness))) throw new Error('The account was not saved to this profile.');
        } else {
          await scoped.signInToGrokProfile(controller.signal, revalidate, (url) => {
            attempt.browserChallenge = { url };
            attempt.status = { state: 'awaiting-browser' };
          });
          if (!(await scoped.profileSubscriptionReady('grok'))) throw new Error('The Grok account was not saved to this profile.');
        }
        revalidate();
        finish({ state: 'complete' });
      } catch {
        const message = terminal ? `${HARNESS_LABELS[harness]} could not confirm subscription sign-in. Open the terminal again and finish sign-in before exiting.`
          : harness === 'claude' ? 'Claude could not complete subscription sign-in. Start a new sign-in and use the code from the Claude page.'
          : harness === 'grok' ? 'Grok Build could not complete sign-in. Start a new sign-in and finish it in the browser.'
          : harness === 'agy' ? 'Antigravity could not complete sign-in. Start a new sign-in and use the code from Google.'
          : 'Could not complete sign-in. Check that device-code sign-in is enabled for your ChatGPT account, then try again.';
        finish({ state: 'failed', message });
      }
    })();
    return id;
  }

  status(owner: WebContents, id: string): ProfileSignInStatus {
    const attempt = this.require(owner, id);
    if (active(attempt.status)) attempt.revalidate();
    if (attempt.status.state === 'terminal' && attempt.terminal) {
      const chunks = attempt.terminal.chunks;
      attempt.terminal.chunks = [];
      attempt.terminal.queued = 0;
      return { state: 'terminal', chunks, canOpenBrowser: !!attempt.browserChallenge };
    }
    return attempt.status;
  }

  page(owner: WebContents, id: string): string {
    const attempt = this.require(owner, id);
    attempt.revalidate();
    if (attempt.status.state === 'pending') return CODEX_DEVICE_SIGN_IN_URL;
    if ((attempt.status.state === 'awaiting-code' || attempt.status.state === 'awaiting-browser' || attempt.status.state === 'terminal') && attempt.browserChallenge) {
      return attempt.browserChallenge.url;
    }
    throw new Error('The sign-in page is no longer active.');
  }

  submit(owner: WebContents, id: string, code: string): void {
    const attempt = this.require(owner, id);
    attempt.revalidate();
    if (attempt.status.state !== 'awaiting-code' || !attempt.browserChallenge?.submit) throw new Error('The sign-in code is no longer expected.');
    attempt.browserChallenge.submit(code);
    delete attempt.browserChallenge;
    attempt.status = { state: 'submitting' };
  }

  terminalInput(owner: WebContents, id: string, input: ProfileTerminalInput): void {
    const attempt = this.require(owner, id);
    attempt.revalidate();
    if (!attempt.terminal) throw new Error('The sign-in terminal is closed.');
    attempt.terminal.send(input);
  }

  cancel(owner: WebContents, id: string): void {
    const attempt = this.attempts.get(id);
    if (attempt?.owner !== owner) return;
    attempt.stop();
    this.attempts.delete(id);
  }

  private require(owner: WebContents, id: string): Attempt {
    const attempt = this.attempts.get(id);
    if (!attempt || attempt.owner !== owner) throw new Error('This sign-in attempt is no longer available.');
    return attempt;
  }
}
