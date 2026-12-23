// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { emptyAgentView, type AgentSnapshot } from '@shared/agent/fold';
import type { AgentReply, AgentRewindPreview, HarnessCapabilities, HarnessId } from '@shared/agent/types';
import { DIALOG_FILES, outsideRoot, REWIND_UNANSWERED, rewindConfirm, rewindTarget, runRewind, type RewindConfirm, type RewindDeps } from './rewind';

const ref = { projectId: 'p', agentId: 'a' };
const ROOT = '/work/repo';

function snapshot(harness: HarnessId, over: Partial<AgentSnapshot> = {}): AgentSnapshot {
  const rewind = harness === 'claude' ? 'files' : harness === 'codex' ? 'history' : undefined;
  return {
    ...emptyAgentView('e'),
    state: 'idle',
    agentId: 'a',
    cwd: ROOT,
    harness,
    link: 'attached',
    linkDetail: null,
    session: {
      type: 'session',
      sessionId: 'S',
      harness,
      capabilities: { ...(rewind ? { rewind } : {}) } as HarnessCapabilities,
      setup: { permissionMode: 'default', settingSources: [], mcp: [], notLoaded: [], unsupported: [] },
    },
    entries: [
      { key: 'u:1', type: 'user', text: 'first', point: 'P1' },
      { key: 'i:x', type: 'item', item: { id: 'x', kind: 'message', title: '', status: 'completed' } },
      { key: 'u:3', type: 'user', text: 'second', point: 'P2' },
      { key: 'u:4', type: 'user', text: 'steered' },
    ],
    ...over,
  };
}

/** Records every step in order: what main asked, showed and sent. */
function deps(harness: HarnessId, o: { preview?: AgentRewindPreview; confirm?: boolean; snap?: () => AgentSnapshot | null } = {}) {
  const steps: string[] = [];
  const preview: AgentRewindPreview = o.preview ?? (harness === 'claude' ? { kind: 'files', files: [`${ROOT}/a.ts`], insertions: 2, deletions: 1 } : { kind: 'history', turns: 2 });
  const shown: RewindConfirm[] = [];
  const d: RewindDeps = {
    snapshot: () => (o.snap ? o.snap() : snapshot(harness)),
    command: vi.fn(async (_r, point: string, mode: 'preview' | 'apply', expect?: AgentRewindPreview): Promise<AgentReply> => {
      steps.push(`${mode} ${point}${expect ? ` ${JSON.stringify(expect)}` : ''}`);
      return { ok: true, rewind: mode === 'apply' ? { ...preview, ...(preview.kind === 'files' ? { skippedLinks: 0 } : {}) } : preview };
    }),
    authorize: vi.fn(async (_h: HarnessId, root: string) => {
      steps.push('consent');
      return root;
    }),
    otherHolders: vi.fn(async () => {
      steps.push('holders');
      return 0;
    }),
    remembered: () => [{ harness, sessionId: 'S', agentId: 'a' }],
    starting: () => false,
    terminals: vi.fn(async (): Promise<Array<{ harness: string; sessionId: string }>> => []),
    caveats: async () => ['TERMINAL CAVEAT'],
    remote: true,
    confirm: vi.fn(async (text: RewindConfirm) => {
      steps.push('confirm');
      shown.push(text);
      return o.confirm ?? true;
    }),
  };
  return { d, steps, shown, preview };
}

describe('runRewind: dry run first, then main confirms, then the apply', () => {
  for (const harness of ['claude', 'codex'] as const) {
    it(`${harness}: checks, dry-runs, confirms, checks again and applies what the dry run showed`, async () => {
      const { d, steps, preview } = deps(harness);
      const out = await runRewind(ref, 'P2', d);
      expect(steps).toEqual(['consent', 'holders', 'preview P2', 'confirm', 'consent', 'holders', `apply P2 ${JSON.stringify(preview)}`]);
      expect(out.status).toBe('done');
    });

    it(`${harness}: a declined confirm sends no apply`, async () => {
      const { d, steps } = deps(harness, { confirm: false });
      expect(await runRewind(ref, 'P2', d)).toEqual({ status: 'cancelled', note: 'Rewind cancelled' });
      expect(steps.filter((s) => s.startsWith('apply'))).toEqual([]);
      expect(steps.at(-1)).toBe('confirm');
    });
  }

  it('a dry run that finds nothing to change ends there: no dialog, no apply', async () => {
    const { d, steps } = deps('claude', { preview: { kind: 'files', files: [] } });
    expect((await runRewind(ref, 'P1', d)).status).toBe('nothing');
    expect(steps).toEqual(['consent', 'holders', 'preview P1']);
  });

  it('a refused dry run asks nothing and sends nothing more', async () => {
    const { d, steps } = deps('claude');
    d.command = vi.fn(async (_r, point: string, mode: string) => {
      steps.push(`${mode} ${point}`);
      return { ok: false, error: 'No file checkpoint found for this message.' };
    });
    await expect(runRewind(ref, 'P1', d)).rejects.toThrow('No file checkpoint found');
    expect(steps).toEqual(['consent', 'holders', 'preview P1']);
  });

  it('refuses a file outside the consented root before asking', async () => {
    const { d, steps } = deps('claude', { preview: { kind: 'files', files: [`${ROOT}/a.ts`, '/etc/passwd'] } });
    await expect(runRewind(ref, 'P1', d)).rejects.toThrow(/outside the session's directory \(\/etc\/passwd\)/);
    expect(steps).not.toContain('confirm');
  });

  it('refuses a session another tab holds, or when that cannot be told, before the dry run', async () => {
    const held = deps('claude');
    held.d.otherHolders = async () => 1;
    await expect(runRewind(ref, 'P1', held.d)).rejects.toThrow(/Another tab holds this session/);
    // Another tab is another agent id, whatever the count; an entry naming no agent id counts as another.
    const twice = deps('claude');
    twice.d.remembered = () => [
      { harness: 'claude', sessionId: 'S', agentId: 'a' },
      { harness: 'claude', sessionId: 'S', agentId: 'b' },
    ];
    await expect(runRewind(ref, 'P1', twice.d)).rejects.toThrow(/Another tab holds/);
    const nameless = deps('claude');
    nameless.d.remembered = () => [{ harness: 'claude', sessionId: 'S' }];
    await expect(runRewind(ref, 'P1', nameless.d)).rejects.toThrow(/Another tab holds/);
    const starting = deps('claude');
    starting.d.starting = () => true;
    await expect(runRewind(ref, 'P1', starting.d)).rejects.toThrow(/Another tab holds/);
    const unknown = deps('claude');
    unknown.d.remembered = () => {
      throw new Error('tab memory unreadable');
    };
    await expect(runRewind(ref, 'P1', unknown.d)).rejects.toThrow(/Could not check whether another tab holds/);
    for (const t of [held, twice, nameless, starting, unknown]) expect(t.d.command).not.toHaveBeenCalled();
  });

  it('refuses a session a terminal tab runs (any project), or when the terminal tabs cannot be read', async () => {
    for (const harness of ['claude', 'codex'] as const) {
      const terminal = deps(harness);
      terminal.d.terminals = async () => [{ harness, sessionId: 'S' }];
      await expect(runRewind(ref, 'P1', terminal.d)).rejects.toThrow(/A terminal tab runs this session: close it first; nothing was rewound/);
      const unreadable = deps(harness);
      unreadable.d.terminals = async () => {
        throw new Error('the mux daemon timed out');
      };
      await expect(runRewind(ref, 'P1', unreadable.d)).rejects.toThrow(/Could not check whether another tab holds/);
      for (const t of [terminal, unreadable]) expect(t.d.command).not.toHaveBeenCalled();
    }
    // Another harness's session of the same id, or another session, is not this one.
    const unrelated = deps('claude');
    unrelated.d.terminals = async () => [
      { harness: 'codex', sessionId: 'S' },
      { harness: 'claude', sessionId: 'other' },
    ];
    expect((await runRewind(ref, 'P1', unrelated.d)).status).toBe('done');
  });

  it('a terminal tab that opens the session while the dialog is up refuses the apply', async () => {
    const { d, steps } = deps('codex');
    let shown = false;
    d.terminals = async () => (shown ? [{ harness: 'codex', sessionId: 'S' }] : []);
    d.confirm = async () => {
      shown = true;
      return true;
    };
    await expect(runRewind(ref, 'P2', d)).rejects.toThrow(/A terminal tab runs this session/);
    expect(steps.filter((s) => s.startsWith('apply'))).toEqual([]);
  });

  it("the dialog carries the terminal tabs' caveats", async () => {
    for (const harness of ['claude', 'codex'] as const) {
      const { d, shown } = deps(harness);
      await runRewind(ref, 'P2', d);
      expect(shown[0]!.detail).toMatch(/\n\nTERMINAL CAVEAT$/);
    }
  });

  it('refuses a directory that now resolves elsewhere', async () => {
    const { d } = deps('claude');
    d.authorize = async () => '/elsewhere';
    await expect(runRewind(ref, 'P1', d)).rejects.toThrow(/resolves to another path/);
    expect(d.command).not.toHaveBeenCalled();
  });

  it('a turn that starts, or a tab that takes the session, while the dialog is open: no apply', async () => {
    let state: AgentSnapshot['state'] = 'idle';
    const running = deps('codex', { snap: () => snapshot('codex', { state }) });
    running.d.confirm = async () => {
      state = 'running';
      return true;
    };
    await expect(runRewind(ref, 'P2', running.d)).rejects.toThrow(/only while the session is idle/);
    expect(running.d.command).toHaveBeenCalledTimes(1);

    let holders = 0;
    const taken = deps('claude');
    taken.d.otherHolders = async () => holders;
    taken.d.confirm = async () => {
      holders = 1;
      return true;
    };
    await expect(runRewind(ref, 'P2', taken.d)).rejects.toThrow(/Another tab holds/);
    expect(taken.d.command).toHaveBeenCalledTimes(1);
  });

  it('a directory that resolves elsewhere once the dialog closed, or another session in the pane: no apply', async () => {
    let calls = 0;
    const moved = deps('claude');
    moved.d.authorize = async (_h, root) => (++calls > 1 ? '/elsewhere' : root);
    await expect(runRewind(ref, 'P2', moved.d)).rejects.toThrow(/resolves to another path/);
    expect(moved.d.command).toHaveBeenCalledTimes(1);

    for (const change of [{ sessionId: 'T' }, { cwd: '/work/other' }] as const) {
      let confirmed = false;
      const swapped = deps('codex', {
        snap: () => {
          const snap = snapshot('codex', confirmed && 'cwd' in change ? { cwd: change.cwd } : {});
          if (confirmed && 'sessionId' in change) snap.session!.sessionId = change.sessionId;
          return snap;
        },
      });
      swapped.d.confirm = async () => {
        confirmed = true;
        return true;
      };
      await expect(runRewind(ref, 'P2', swapped.d)).rejects.toThrow(/session changed while you confirmed/);
      expect(swapped.d.command).toHaveBeenCalledTimes(1);
    }
  });

  it('one rewind per pane at a time: a second while the dialog is open is refused, and the pane is free after', async () => {
    let release: (v: boolean) => void = () => undefined;
    const first = deps('claude');
    first.d.confirm = () => new Promise<boolean>((r) => (release = r));
    const running = runRewind(ref, 'P2', first.d);
    await vi.waitFor(() => expect(first.d.command).toHaveBeenCalledTimes(1));
    const second = deps('claude');
    await expect(runRewind(ref, 'P2', second.d)).rejects.toThrow(/already open/);
    expect(second.d.command).not.toHaveBeenCalled();
    // Another pane is not held up.
    const other = deps('claude');
    other.d.remembered = () => [{ harness: 'claude', sessionId: 'S', agentId: 'other' }];
    expect((await runRewind({ projectId: 'p', agentId: 'other' }, 'P2', other.d)).status).toBe('done');
    release(true);
    expect((await running).status).toBe('done');
    expect((await runRewind(ref, 'P2', deps('claude').d)).status).toBe('done');
  });

  it('an apply that got no answer reads as an unknown outcome, never as a refusal', async () => {
    for (const harness of ['claude', 'codex'] as const) {
      const { d } = deps(harness);
      d.command = vi.fn(async (_r, _p, mode: 'preview' | 'apply'): Promise<AgentReply> =>
        mode === 'apply' ? { ok: false, error: REWIND_UNANSWERED } : { ok: true, rewind: harness === 'claude' ? { kind: 'files', files: [`${ROOT}/a.ts`] } : { kind: 'history', turns: 1 } },
      );
      await expect(runRewind(ref, 'P2', d)).rejects.toThrow(/did not answer the rewind, which may have run/);
      // Claude: it names the files the dry run listed (the first ones, relative to the directory).
      if (harness === 'claude') await expect(runRewind(ref, 'P2', d)).rejects.toThrow(/check the files it listed: a\.ts$/);
    }
  });

  it("the result says only what Claude reports: no count of restored files when some were left", async () => {
    const { d } = deps('claude');
    d.command = vi.fn(async (_r, _p, mode: 'preview' | 'apply'): Promise<AgentReply> => ({
      ok: true,
      rewind: { kind: 'files', files: [`${ROOT}/a.ts`, `${ROOT}/b.ts`], ...(mode === 'apply' ? { skippedLinks: 1 } : {}) },
    }));
    const out = await runRewind(ref, 'P2', d);
    expect(out.note).toBe('Claude rewound the files but left 1 of the 2 files as they are: check them');
    expect(out.note).not.toMatch(/Restored/);
  });
});

describe('rewindTarget: what main itself sees of the session', () => {
  it('refuses unless attached, idle, with nothing waiting or queued, and the point on a user row', () => {
    expect(() => rewindTarget(null, 'P1')).toThrow(/not found/);
    expect(() => rewindTarget(snapshot('claude', { link: 'connecting' }), 'P1')).toThrow(/not attached/);
    expect(() => rewindTarget(snapshot('claude', { restoring: true }), 'P1')).toThrow(/not attached/);
    expect(() => rewindTarget(snapshot('claude', { state: 'running' }), 'P1')).toThrow(/idle/);
    expect(() => rewindTarget(snapshot('claude', { queue: [{ id: 'q', text: 'x' }] }), 'P1')).toThrow(/queued/);
    expect(() => rewindTarget(snapshot('claude', { pending: [{ type: 'approval' } as never] }), 'P1')).toThrow(/waiting/);
    expect(() => rewindTarget(snapshot('pi'), 'P1')).toThrow(/cannot rewind/);
    expect(() => rewindTarget(snapshot('claude'), 'nope')).toThrow(/not a rewind point/);
    // A harness that reports the other kind is not trusted with it.
    const wrong = snapshot('claude');
    wrong.session!.capabilities.rewind = 'history';
    expect(() => rewindTarget(wrong, 'P1')).toThrow(/cannot rewind/);
    expect(rewindTarget(snapshot('codex'), 'P1')).toMatchObject({ kind: 'history', sessionId: 'S', text: 'first', messages: 3 });
  });
});

describe('rewindConfirm: what the dialog says', () => {
  it('Claude: the files (the first few, then a count), the counts, and what stays', () => {
    const files = Array.from({ length: DIALOG_FILES + 3 }, (_, i) => `${ROOT}/src/f${i}.ts`);
    const text = rewindConfirm(rewindTarget(snapshot('claude'), 'P2'), { kind: 'files', files, insertions: 5, deletions: 2 });
    expect(text.message).toBe(`Rewind ${files.length} files to before "second"?`);
    expect(text.detail).toContain('  src/f0.ts');
    expect(text.detail).not.toContain(`f${DIALOG_FILES}.ts`);
    expect(text.detail).toContain('  and 3 more');
    expect(text.detail).toMatch(/\+5 −2 lines/);
    expect(text.detail).toMatch(/cannot undo it/);
    expect(text.detail).toMatch(/a file those tools created after it is deleted/);
    // Checkpoints cover Claude's own file tools only: a shell command's change is not listed and not restored.
    expect(text.detail).toMatch(/Only files Claude changed with its own file tools \(such as Edit and Write\) are tracked/);
    expect(text.detail).toMatch(/changed only by a shell command \(sed -i, git checkout, rm, a code generator\) is not listed and stays as it is/);
    expect(text.detail).toMatch(/conversation is not rewound/);
    expect(text.button).toBe('Rewind files');
  });

  it('Codex: the turns and messages removed, that no file changes, and that it cannot be undone', () => {
    const text = rewindConfirm(rewindTarget(snapshot('codex'), 'P2'), { kind: 'history', turns: 2 });
    expect(text.message).toBe('Remove "second" and everything after it from Codex\'s history?');
    expect(text.detail).toMatch(/^2 turns of this thread \(2 of your messages shown here\)/);
    expect(text.detail).toMatch(/No file is changed/);
    expect(text.detail).toMatch(/cannot be undone/);
    expect(text.button).toBe('Remove from history');
  });

  it('message text is one plain line', () => {
    const snap = snapshot('codex');
    snap.entries[0] = { key: 'u:1', type: 'user', text: 'a\u202eb\nc\u0007', point: 'P1' };
    expect(rewindConfirm(rewindTarget(snap, 'P1'), { kind: 'history', turns: 1 }).message).toBe('Remove "a b c" and everything after it from Codex\'s history?');
  });
});

describe('outsideRoot', () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'rewind-root-')));
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  it('lexically: a path out of the root, or the root itself, is outside', async () => {
    expect(await outsideRoot(['/r/a', '/r/b/c'], '/r', true)).toBeNull();
    expect(await outsideRoot(['/r/a', '/r/../etc/x'], '/r', true)).toBe('/r/../etc/x');
    expect(await outsideRoot(['/rx/a'], '/r', true)).toBe('/rx/a');
    expect(await outsideRoot(['/r'], '/r', true)).toBe('/r');
  });

  it('on this machine: through a link out of the root is outside; a file that is gone is checked by its folder', async () => {
    const root = join(work, 'root');
    const other = join(work, 'other');
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(other);
    symlinkSync(other, join(root, 'out'));
    expect(await outsideRoot([join(root, 'src', 'gone.ts'), join(root, 'new', 'deep', 'x.ts')], root, false)).toBeNull();
    expect(await outsideRoot([join(root, 'out', 'x.ts')], root, false)).toBe(join(root, 'out', 'x.ts'));
    // Remote: lexical only (this machine has no such files).
    expect(await outsideRoot([join(root, 'out', 'x.ts')], root, true)).toBeNull();
  });

  it('a dangling link at a listed path, or on the way to it, is refused: where a write through it lands is unknown', async () => {
    const root = join(work, 'dangling');
    mkdirSync(root);
    writeFileSync(join(root, 'kept.ts'), '');
    symlinkSync(join(work, 'nowhere', 'x.ts'), join(root, 'link.ts'));
    symlinkSync(join(work, 'nowhere-dir'), join(root, 'linkdir'));
    expect(await outsideRoot([join(root, 'kept.ts')], root, false)).toBeNull();
    expect(await outsideRoot([join(root, 'link.ts')], root, false)).toBe(join(root, 'link.ts'));
    expect(await outsideRoot([join(root, 'linkdir', 'a.ts')], root, false)).toBe(join(root, 'linkdir', 'a.ts'));
  });
});
