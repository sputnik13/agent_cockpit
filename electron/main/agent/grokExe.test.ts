// @vitest-environment node
/** The grok executable rule (T16) and availability from it (T23), with a stand-in that records every start. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cursorAgentTerminalOnly } from '@shared/agent/grok';
import { LOCAL_HOST_NAME } from '@shared/hosts';
import { classifyAgentReal, findGrokExe, GROK_NOT_FOUND } from './grokExe';
import { probeHarnesses } from './harnessInfo';

let root: string;
let ran: string;

/** A stand-in `grok` (or another name) at `<root>/<dir>/<name>`; running it leaves a mark. */
function standIn(dir: string, mode = 0o755, name = 'grok'): string {
  mkdirSync(join(root, dir), { recursive: true });
  const exe = join(root, dir, name);
  writeFileSync(exe, `#!/bin/sh\necho "$@" >> '${ran}'\n`);
  chmodSync(exe, mode);
  return exe;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ac-grok-exe-'));
  ran = join(root, 'ran');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const env = (...dirs: string[]): NodeJS.ProcessEnv => ({ PATH: dirs.join(':') });

/** A stand-in of the older Cursor agent's install layout under `<root>/<at>`, linked from `<root>/<link>`. */
function legacyAgent(at: string, link: string): string {
  const real = standIn(join(at, 'cursor-agent', 'versions', '2026.12.29-abc1234'), 0o755, 'cursor-agent');
  mkdirSync(dirname(join(root, link)), { recursive: true });
  symlinkSync(real, join(root, link));
  return join(root, link);
}

describe('findGrokExe (T16)', () => {
  it('takes PATH first, then only the two fixed directories, and keeps the path as found', async () => {
    const onPath = standIn('bin');
    const own = standIn('home/.grok/bin');
    const local = standIn('home/.local/bin');
    const home = join(root, 'home');
    expect(await findGrokExe(env(join(root, 'bin')), home)).toEqual({ exe: onPath });
    expect(await findGrokExe(env(), home)).toEqual({ exe: own });
    rmSync(own);
    expect(await findGrokExe(env(), home)).toEqual({ exe: local });
    rmSync(local);
    standIn('home/bin');
    expect(await findGrokExe(env(), home)).toBeNull();
  });

  it('skips a relative PATH entry, a directory named grok and a file that cannot be executed', async () => {
    mkdirSync(join(root, 'dir', 'grok'), { recursive: true });
    standIn('noexec', 0o644);
    // Reachable from the working directory, so only the rule skips it.
    standIn('relative');
    const good = standIn('good');
    expect(await findGrokExe(env(relative(process.cwd(), join(root, 'relative')), join(root, 'dir'), join(root, 'noexec'), join(root, 'good')), join(root, 'none'))).toEqual({ exe: good });
  });

  it('takes an `agent` only when no grok is found, and only by its real path: the unified product, or the older Cursor agent', async () => {
    const home = join(root, 'home');
    mkdirSync(home);
    // A generic `agent` on PATH is ignored, and `cursor-agent` is never looked up.
    standIn('bin', 0o755, 'agent');
    legacyAgent('opt', 'bin/cursor-agent');
    expect(await findGrokExe(env(join(root, 'bin')), home)).toBeNull();
    // The older Cursor agent in ~/.local/bin, behind the generic one: found, and marked.
    const legacy = legacyAgent('share', 'home/.local/bin/agent');
    expect(await findGrokExe(env(join(root, 'bin')), home)).toEqual({ exe: legacy, legacyCursorAgent: true });
    // The unified product's `agent` under ~/.grok is grok, ahead of it in the order searched.
    const unified = standIn('home/.grok/downloads/2.0.31', 0o755, 'agent');
    mkdirSync(join(home, '.grok', 'bin'));
    symlinkSync(unified, join(home, '.grok', 'bin', 'agent'));
    expect(await findGrokExe(env(join(root, 'bin')), home)).toEqual({ exe: join(home, '.grok', 'bin', 'agent') });
    // A `grok` anywhere in the rule wins over every `agent`.
    const grok = standIn('home/.local/bin');
    expect(await findGrokExe(env(join(root, 'bin')), home)).toEqual({ exe: grok });
    expect(existsSync(ran)).toBe(false);
  });

  it('classifies by the real path alone', () => {
    const home = '/h/u';
    expect(classifyAgentReal('/h/u/.grok/downloads/2.0.31/agent', [home])).toBe('grok');
    expect(classifyAgentReal('/real/u/.grok/bin/agent', [home, '/real/u'])).toBe('grok');
    expect(classifyAgentReal('/h/u/.grokker/agent', [home])).toBeNull();
    expect(classifyAgentReal('/opt/cursor-agent/versions/2026.12.29-abc/cursor-agent', [home])).toBe('legacy');
    expect(classifyAgentReal('/opt/cursor-agent/versions/latest/cursor-agent', [home])).toBeNull();
    expect(classifyAgentReal('/opt/cursor-agent/builds/2026.12.29/cursor-agent', [home])).toBeNull();
    expect(classifyAgentReal('/opt/other/versions/2026.12.29/cursor-agent', [home])).toBeNull();
    expect(classifyAgentReal('/opt/cursor-agent/versions/2026.12.29/agent', [home])).toBeNull();
    expect(classifyAgentReal('/usr/local/bin/agent', [home])).toBeNull();
    expect(classifyAgentReal('rel/.grok/bin/agent', ['rel'])).toBeNull();
  });
});

describe('grok availability (T23)', () => {
  it('comes from the executable rule, with nothing run', async () => {
    standIn('bin');
    vi.stubEnv('PATH', join(root, 'bin'));
    vi.stubEnv('HOME', join(root, 'none'));
    expect((await probeHarnesses()).grok).toEqual({ available: true });
    expect(existsSync(ran)).toBe(false);
    vi.stubEnv('PATH', join(root, 'none'));
    const found = await probeHarnesses();
    expect(found.grok).toEqual({ available: false, reason: GROK_NOT_FOUND });
    expect(found.codex).toBeDefined();
  });

  it('is a terminal tab only for the older Cursor agent, with nothing run', async () => {
    const home = realpathSync(root);
    legacyAgent('share', '.local/bin/agent');
    vi.stubEnv('PATH', join(root, 'none'));
    vi.stubEnv('HOME', home);
    expect((await probeHarnesses()).grok).toEqual({ available: true, terminalOnly: cursorAgentTerminalOnly(LOCAL_HOST_NAME) });
    expect(existsSync(ran)).toBe(false);
  });
});
