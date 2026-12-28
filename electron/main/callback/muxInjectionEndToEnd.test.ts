/**
 * Local injection end to end over the Cockpit mux, short of the Go CLI: the PRODUCTION
 * wiring (SessionManager -> CallbackBroker listener -> `localCallbackEnvironment`) feeds
 * a real `LocalProvider` whose terminals live in a real cockpit-mux daemon. What a pane
 * receives is the socket its project's listener serves at the moment the pane is
 * created; a request sent to that socket the way the CLI sends it (pane identity read
 * from the pane's own environment) is dispatched for exactly that project, with that
 * pane as attribution.
 *
 * The two rules this file holds for the mux (docs/ARCHITECTURE.md "Environment injection
 * (invariant)"):
 *  - the listener bind is awaited before any terminal is created: `SessionManager.open()`
 *    resolves only once it is bound, and an attach made the moment the session reports
 *    `connected` (what the IPC handlers do through `callbackReady()`) carries the socket;
 *  - a project whose listener is not bound injects nothing: no variable and no pane key.
 *    A mux pane's environment is fixed when it is created (operands of its trampoline),
 *    so a pane made earlier keeps its values; nothing is stripped afterwards.
 *
 * The bind is held open deterministically by a gate in front of the real
 * `CallbackListener.start`, so "the bind is still pending" never depends on timing.
 *
 * Isolation: a private userData under /tmp, a private mux home per test with
 * COCKPIT_MUX_EPHEMERAL=1 (owner-pipe shutdown) and the checked-out `cockpit-mux/dist`
 * artifact; `SHELL=/bin/sh` keeps the panes deterministic. The user's profile, mux home
 * and daemon are never touched. Skipped when no artifact for this platform is built.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { paneFromEnv } from '@shared/callback/protocol';
import { FakeProvider } from '@shared/providers/fakeProvider';
import type { ConnectionSpec } from '@shared/providers/types';
import { DEFAULT_SETTINGS } from '@shared/settings';
import { loadMuxArtifactManifest, selectMuxArtifact } from '../providers/muxArtifacts';
import { LocalProvider } from '../providers/local';
import { stopLocalMuxOwners } from '../providers/local/mux';
import { projectHash } from './socketPath';
import { callbackRequest, openRequest } from './testClient';

const fakes = vi.hoisted(() => ({
  userData: '',
  specs: {} as Record<string, ConnectionSpec>,
  /** While set, every listener bind waits for it (the bind stays pending). */
  bindGate: null as Promise<void> | null,
}));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? fakes.userData : '/nonexistent'),
    isPackaged: false,
  },
}));
vi.mock('../store/projects', () => ({
  getProject: (id: string) => (fakes.specs[id] ? { id, connection: fakes.specs[id] } : null),
  setActiveProjectId: () => undefined,
}));
// The settings in force: the defaults on the Cockpit mux (never the user's own file).
vi.mock('../config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config')>()),
  loadSettings: () => ({ ...DEFAULT_SETTINGS, terminalBackend: 'cockpit-mux' as const }),
}));
// The real listener, behind a gate the test can hold shut.
vi.mock('./listener', async (importOriginal) => {
  const real = await importOriginal<typeof import('./listener')>();
  return {
    ...real,
    CallbackListener: {
      start: async (opts: Parameters<typeof real.CallbackListener.start>[0]) => {
        while (fakes.bindGate) await fakes.bindGate;
        return real.CallbackListener.start(opts);
      },
    },
  };
});

import {
  callbackBroker,
  localCallbackEnvironment,
  providerRegistry,
  sessionManager,
} from '../providers';

const DIST = join(process.cwd(), 'cockpit-mux', 'dist');

/** The checked-out daemon binary for this platform, or null when none is built. */
async function muxBinary(): Promise<string | null> {
  try {
    const artifact = selectMuxArtifact(
      await loadMuxArtifactManifest(DIST),
      process.platform === 'darwin' ? 'darwin' : 'linux',
      process.arch === 'arm64' ? 'arm64' : 'amd64',
    );
    return artifact ? join(DIST, artifact.filename) : null;
  } catch {
    return null;
  }
}
/** Set in `beforeAll`; null skips every test (no artifact for this platform). */
let MUX_BIN: string | null = null;

/** Process variables a daemon (and so a pane without injection) would otherwise inherit. */
const SAVED = [
  'COCKPIT_MUX_HOME',
  'COCKPIT_MUX_BIN',
  'COCKPIT_MUX_EPHEMERAL',
  'SHELL',
  'COCKPIT_CALLBACK_SOCK',
  'COCKPIT_CALLBACK_VERSION',
  'COCKPIT_CLI',
  'COCKPIT_CALLBACK_MUX_KEY',
] as const;
const saved: Record<string, string | undefined> = {};
const providers: LocalProvider[] = [];
let testCount = 0;
let releaseBind: (() => void) | null = null;

/** Hold every listener bind until {@link openBind} (the bind of an `open()` stays pending). */
function holdBind(): void {
  fakes.bindGate = new Promise<void>((resolve) => {
    releaseBind = () => {
      fakes.bindGate = null;
      releaseBind = null;
      resolve();
    };
  });
}
function openBind(): void {
  releaseBind?.();
}

const served = (projectId: string): string =>
  join(fakes.userData, 'callback', `${projectHash(projectId)}.sock`);

/** A terminal surface for `projectId` built the way the production registry builds it. */
function terminalsOf(projectId: string): LocalProvider {
  const provider = new LocalProvider(projectId, fakes.userData, {
    callbackEnvironment: localCallbackEnvironment(projectId),
  });
  providers.push(provider);
  return provider;
}

/** Make the shell in pane `key` write its real process environment, and read it back. */
async function paneEnv(provider: LocalProvider, key: string): Promise<Map<string, string>> {
  const dump = join(fakes.userData, `env.${key}.${Date.now().toString(36)}`);
  await provider.writeTerminal(key, `env > ${dump}.tmp && mv ${dump}.tmp ${dump}\n`);
  await vi.waitFor(
    () => {
      if (!existsSync(dump)) throw new Error(`no environment dump for ${key}`);
    },
    { timeout: 12_000, interval: 50 },
  );
  const env = new Map<string, string>();
  for (const line of readFileSync(dump, 'utf8').split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) env.set(line.slice(0, eq), line.slice(eq + 1));
  }
  return env;
}

/** The callback variables a pane holds (its whole callback identity). */
function callbackVars(env: Map<string, string>): Record<string, string> {
  return Object.fromEntries(
    [...env].filter(([name]) => name.startsWith('COCKPIT_CALLBACK_') || name === 'COCKPIT_CLI'),
  );
}

beforeAll(async () => {
  MUX_BIN = await muxBinary();
  fakes.userData = mkdtempSync('/tmp/accb-mux-');
  fakes.specs['m1'] = { kind: 'local', rootPath: '/repo/m1' };
  fakes.specs['m2'] = { kind: 'local', rootPath: '/repo/m2' };
  // The session lifecycle is the production one; only the session's provider is a fake.
  providerRegistry.register('local', ({ projectId }) => new FakeProvider(projectId, 'local'));
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
});

beforeEach((ctx) => {
  if (!MUX_BIN) {
    ctx.skip(`no cockpit-mux artifact for this platform in ${DIST} (npm run mux:build)`);
    return;
  }
  for (const name of SAVED) saved[name] = process.env[name];
  for (const name of SAVED) delete process.env[name];
  process.env['COCKPIT_MUX_HOME'] = join(fakes.userData, `mux-${++testCount}`);
  process.env['COCKPIT_MUX_BIN'] = MUX_BIN;
  process.env['COCKPIT_MUX_EPHEMERAL'] = '1';
  process.env['SHELL'] = '/bin/sh'; // the daemon (and so every pane) inherits it
});

afterEach(async () => {
  openBind();
  try {
    for (const provider of providers.splice(0)) await provider.disconnect();
    await sessionManager.closeAll();
  } finally {
    await stopLocalMuxOwners();
    for (const name of SAVED) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});

afterAll(() => {
  rmSync(fakes.userData, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('local mux injection end to end (production wiring, live daemon)', () => {
  describe('the listener bind is awaited before any terminal is created', () => {
    it('open() resolves only once the listener is bound; a pane made then names that socket, and it answers for exactly that project and pane', async () => {
      const events: unknown[] = [];
      const off = callbackBroker.onOpen((e) => events.push(e));
      holdBind();
      let opened = false;
      const opening = sessionManager.open('m1').then(() => {
        opened = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(opened, 'open() waits for the pending bind').toBe(false);
      expect(callbackBroker.localSocketPath('m1')).toBeNull();
      openBind();
      await opening;
      expect(callbackBroker.localSocketPath('m1')).toBe(served('m1'));

      const terminals = terminalsOf('m1');
      await terminals.openTerminal({ cols: 80, rows: 24, key: 'm1-root' });
      const env = await paneEnv(terminals, 'm1-root');
      expect(env.get('COCKPIT_CALLBACK_SOCK')).toBe(served('m1'));
      expect(env.get('COCKPIT_CALLBACK_VERSION')).toBe('1');
      expect(env.get('COCKPIT_CLI')).toBe(join(fakes.userData, 'callback', 'bin', 'cockpit'));
      expect(env.get('COCKPIT_CALLBACK_MUX_KEY')).toBe('m1-root');

      // What the CLI does: identity from the pane's own environment, then one request.
      const pane = paneFromEnv(Object.fromEntries(env));
      expect(pane).toEqual({ kind: 'mux', id: 'm1-root' });
      expect(
        await callbackRequest(
          env.get('COCKPIT_CALLBACK_SOCK')!,
          openRequest('/repo/m1/src/a.ts', { id: 7, ...(pane ? { pane } : {}) }),
        ),
      ).toEqual({ id: 7, ok: true, result: { status: 'dispatched' } });
      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0]).toEqual({
        projectId: 'm1',
        selection: { kind: 'file', path: 'src/a.ts', worktreePath: '' },
        pane: { kind: 'mux', id: 'm1-root' },
      });
      off();
    }, 40_000);

    it('an attach made the moment the session reports connected carries the socket once it waits for the bind (what the IPC handlers do)', async () => {
      holdBind();
      const opening = sessionManager.open('m1'); // not awaited: `connected` is already out
      await vi.waitFor(() => expect(sessionManager.statusOf('m1')?.state).toBe('connected'));
      // The bind is still pending, so reading the source NOW sees no socket.
      expect(callbackBroker.localSocketPath('m1')).toBeNull();
      expect(localCallbackEnvironment('m1')()).toBeUndefined();

      const terminals = terminalsOf('m1');
      // Without the wait: a pane made now carries nothing, and keeps carrying nothing.
      await terminals.openTerminal({ cols: 80, rows: 24, key: 'm1-early' });
      // With the wait: the attach goes out only once the bind settled.
      let attached = false;
      const late = sessionManager
        .callbackReady('m1')
        .then(() => terminals.newMuxWindow('m1-early', 'm1-late'))
        .then(() => {
          attached = true;
        });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(attached, 'the attach waits for the pending bind').toBe(false);
      openBind();
      await late;
      await opening;

      expect((await paneEnv(terminals, 'm1-late')).get('COCKPIT_CALLBACK_SOCK')).toBe(served('m1'));
      expect(callbackVars(await paneEnv(terminals, 'm1-early'))).toEqual({});
    }, 40_000);
  });

  it('injects nothing for a project whose listener is not bound; a pane made while it was bound keeps its values', async () => {
    await sessionManager.open('m1');
    const terminals = terminalsOf('m1');
    await terminals.openTerminal({ cols: 80, rows: 24, key: 'm1-bound' });
    const bound = callbackVars(await paneEnv(terminals, 'm1-bound'));
    expect(bound['COCKPIT_CALLBACK_SOCK']).toBe(served('m1'));

    await sessionManager.close('m1'); // the listener goes away
    expect(callbackBroker.localSocketPath('m1')).toBeNull();
    expect(localCallbackEnvironment('m1')()).toBeUndefined();
    await terminals.splitMuxTerminal('m1-bound', 'm1-unbound-split', 'vertical');
    await terminals.newMuxWindow('m1-bound', 'm1-unbound-window');
    for (const key of ['m1-unbound-split', 'm1-unbound-window']) {
      // No socket, no version, no CLI, and no pane key either.
      expect(callbackVars(await paneEnv(terminals, key)), key).toEqual({});
    }
    // Nothing is stripped from a pane that already exists: its environment is its own.
    expect(callbackVars(await paneEnv(terminals, 'm1-bound'))).toEqual(bound);

    // A listener that binds again reaches the next pane.
    await sessionManager.open('m1');
    await terminals.newMuxWindow('m1-bound', 'm1-rebound');
    expect((await paneEnv(terminals, 'm1-rebound')).get('COCKPIT_CALLBACK_SOCK')).toBe(
      served('m1'),
    );
  }, 40_000);

  it('keeps two projects on one daemon apart: each pane holds its own project socket', async () => {
    await sessionManager.open('m1');
    await sessionManager.open('m2');
    const one = terminalsOf('m1');
    const two = terminalsOf('m2');
    await one.openTerminal({ cols: 80, rows: 24, key: 'm1-root' });
    await two.openTerminal({ cols: 80, rows: 24, key: 'm2-root' });
    const envOne = await paneEnv(one, 'm1-root');
    const envTwo = await paneEnv(two, 'm2-root');
    expect(envOne.get('COCKPIT_CALLBACK_SOCK')).toBe(served('m1'));
    expect(envTwo.get('COCKPIT_CALLBACK_SOCK')).toBe(served('m2'));
    expect(served('m1')).not.toBe(served('m2'));
    expect(envOne.get('COCKPIT_CALLBACK_MUX_KEY')).toBe('m1-root');
    expect(envTwo.get('COCKPIT_CALLBACK_MUX_KEY')).toBe('m2-root');
  }, 40_000);
});
