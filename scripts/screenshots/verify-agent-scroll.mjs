// End-to-end check that a native agent transcript stays at its end across a project switch, a tab switch, Ctrl+`
// (focus the Terminal panel) and its Dockview tab being shown again, in the REAL built app (isolated profile, tmux socket and mux home; local projects only). No harness runs: main's
// agent IPC handlers are replaced with fakes that list a Claude and a Codex session per project and answer a long
// transcript (Markdown, code, tables, Mermaid) that keeps growing for a while after the rows mount, as a real one does
// after a project switch remounts them. jsdom has no layout or scroll anchoring, so this is the only check of it.
//
// Run (build first, with native modules built for Electron):
//   npm run build && node scripts/screenshots/verify-agent-scroll.mjs
import { _electron as electron } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MAIN = join(ROOT, 'out', 'main', 'index.js');
mkdirSync(join(ROOT, 'tmp'), { recursive: true });
const RUN = mkdtempSync(join(ROOT, 'tmp', 'verify-agent-scroll-'));
const SOCKET = `agent-cockpit-verify-agent-scroll-${process.pid}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Within this many pixels of the end counts as at the end (AgentPane uses the same). */
const NEAR = 24;

function repo(name) {
  const dir = join(RUN, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'README.md'), `# ${name}\n`);
  const git = (...args) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: dir });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'init');
  return dir;
}

// The test app must load the built bundle and touch nothing owned by another instance.
function isolatedEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(ELECTRON_|AC_|COCKPIT_|NODE_ENV_ELECTRON_VITE$|TMUX$|TMUX_PANE$)/.test(key)) delete env[key];
  }
  env.COCKPIT_MUX_HOME = join(RUN, 'mux');
  return env;
}

/** Runs in main: replace the agent IPC with fakes (two sessions per project, long transcripts). */
function fakeAgents({ ipcMain }) {
  const md = (i) =>
    [
      `## Step ${i}`,
      '',
      `Paragraph ${i} explains the change in enough detail to wrap over several lines in a normal width pane. `.repeat(3),
      '',
      '- one item',
      '- two item with `inline code`',
      '',
      '```ts',
      ...Array.from({ length: 8 }, (_, k) => `export function f${i}_${k}(x: number): number { return x * ${k} + ${i}; }`),
      '```',
      '',
      '| a | b |',
      '|---|---|',
      `| ${i} | ${i * 2} |`,
      '',
      '```mermaid',
      'graph TD; A-->B; B-->C; C-->D;',
      '```',
    ].join('\n');
  const entries = (agentId) =>
    Array.from({ length: 30 }, (_, i) => [
      { key: `u${i}`, type: 'user', text: `Please do step ${i} for ${agentId}` },
      { key: `c${i}`, type: 'item', item: { id: `c${i}`, kind: 'command', title: `npm test ${i}`, status: 'completed', input: `npm test ${i}`, output: 'ok\n'.repeat(5) } },
      { key: `m${i}`, type: 'item', item: { id: `m${i}`, kind: 'message', title: '', status: 'completed', output: md(i) } },
    ]).flat();
  const host = (projectId, harness) => ({
    agentId: `${projectId.slice(0, 8)}-${harness}`,
    harness,
    root: '/',
    title: `${harness} fake`,
    startedAt: harness === 'claude' ? 1 : 2,
    sessionId: `s-${projectId}-${harness}`,
  });
  const snapshot = (agentId) => {
    const e = entries(agentId);
    return {
      epoch: 'e1', seq: e.length, state: 'idle', detail: null, session: null, entries: e, omitted: 0, size: 1000,
      pending: [], plans: {}, usage: null, limits: null, commands: [], models: [], currentModel: null, settings: [],
      queue: [], agentId, cwd: '/', harness: agentId.endsWith('codex') ? 'codex' : 'claude', link: 'attached', linkDetail: null,
    };
  };
  const replace = (channel, fn) => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (_e, req) => fn(req));
  };
  replace('agent:list', (req) => ({ hosts: [host(req.projectId, 'claude'), host(req.projectId, 'codex')] }));
  replace('agent:attach', () => ({ ok: true }));
  replace('agent:snapshot', (req) => ({ snapshot: snapshot(req.agentId) }));
  replace('agent:status-watch', () => ({ statuses: [] }));
  replace('agent:panes-reconcile', (req) => ({ projectId: req.projectId, supported: false, canCreate: false, panes: [], created: [] }));
}

async function main() {
  const roots = { a: repo('proj-a'), b: repo('proj-b') };
  const app = await electron.launch({
    args: [MAIN, '--headless', `--user-data-dir=${join(RUN, 'profile')}`, `--tmux-socket=${SOCKET}`],
    env: isolatedEnv(),
  });
  const results = [];
  const record = (name, pass, detail = '') => {
    results.push({ name, pass });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  };
  try {
    const win = await app.firstWindow();
    win.setDefaultTimeout(15000);
    await win.waitForLoadState('domcontentloaded');
    await app.evaluate(fakeAgents);
    await win.evaluate(async (r) => {
      const a = await window.api.projects.add({ label: 'ProjA', connection: { kind: 'local', rootPath: r.a } });
      await window.api.projects.add({ label: 'ProjB', connection: { kind: 'local', rootPath: r.b } });
      await window.api.projects.activate(a.id);
    }, roots);
    await win.reload();
    await win.waitForLoadState('domcontentloaded');
    await sleep(5000);

    const project = (label) => win.getByText(label, { exact: true }).first();
    const tab = (harness) => win.locator('[role="tab"]', { hasText: `${harness} fake` }).first();
    /** The shown transcript: how far from its end it is, and whether the jump-to-latest control is offered. */
    const shown = () =>
      win.evaluate(() => {
        const body = [...document.querySelectorAll('[data-agent-body]')].find((b) => !b.classList.contains('hidden'));
        const el = body?.querySelector('[aria-label="Conversation"]');
        if (!el) return null;
        return {
          top: Math.round(el.scrollTop),
          gap: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
          latest: !!body.querySelector('[data-agent-jump]'),
        };
      });
    /** Sample right after a switch and while late content renders: the reader must never be left behind. */
    const samples = async () => {
      const out = [];
      for (const d of [0, 16, 100, 500, 1500, 2500]) {
        if (d) await sleep(d);
        out.push({ d, ...(await shown()) });
      }
      return out;
    };
    const atEndThroughout = (name, s) =>
      record(
        name,
        s.every((x) => !x.latest) && s[s.length - 1].gap < NEAR,
        s.map((x) => `+${x.d}ms gap=${x.gap}${x.latest ? ' (Latest shown)' : ''}`).join(', '),
      );

    for (const harness of ['claude', 'codex']) {
      await tab(harness).click();
      await sleep(2500);
      for (let round = 0; round < 2; round++) {
        await project('ProjB').click();
        atEndThroughout(`${harness}: B's transcript is at its end after switching to B (round ${round})`, await samples());
        await tab(harness).click();
        await sleep(1500);
        await project('ProjA').click();
        atEndThroughout(`${harness}: A's transcript is at its end after switching back to A (round ${round})`, await samples());
        await tab(harness).click();
        await sleep(1500);
      }
    }
    for (let round = 0; round < 2; round++) {
      await tab('claude').click();
      atEndThroughout(`claude tab shown again inside one project (round ${round})`, await samples());
      await tab('codex').click();
      atEndThroughout(`codex tab shown again inside one project (round ${round})`, await samples());
    }

    // A reader who scrolled up keeps their place across a tab switch.
    await tab('claude').click();
    await sleep(1000);
    await win.evaluate(() => {
      const body = [...document.querySelectorAll('[data-agent-body]')].find((b) => !b.classList.contains('hidden'));
      const el = body.querySelector('[aria-label="Conversation"]');
      el.scrollTop = Math.round(el.scrollHeight / 3);
    });
    await sleep(500);
    const before = await shown();
    await tab('codex').click();
    await sleep(800);
    await tab('claude').click();
    const after = await samples();
    record(
      'a reader who scrolled up keeps their place across a tab switch',
      after.every((x) => Math.abs(x.top - before.top) < 2 && x.latest),
      `before top=${before.top}; after ${after.map((x) => x.top).join(',')}`,
    );

    // Ctrl+` from another panel: showing the Terminal panel again must not re-render it (Dockview took its element out
    // of the page, which reset the transcript to its first row with no scroll event: local_repo_explorer-tqme.54).
    const dvTab = (title) => win.locator('.dv-tab', { hasText: new RegExp(`^${title}`) }).first();
    const shownEl = () =>
      win.evaluate(() => {
        const body = [...document.querySelectorAll('[data-agent-body]')].find((b) => !b.classList.contains('hidden'));
        return body?.querySelector('[aria-label="Conversation"]') ? true : null;
      });
    await win.evaluate(() => {
      const body = [...document.querySelectorAll('[data-agent-body]')].find((b) => !b.classList.contains('hidden'));
      body.querySelector('[data-agent-jump]')?.click();
    });
    await sleep(800);
    for (let round = 0; round < 2; round++) {
      await dvTab('Changes').click();
      await sleep(800);
      await win.keyboard.press('Control+Backquote');
      const s = await samples();
      const focused = await win.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName);
      record(
        `Ctrl+\` from another panel leaves a following transcript at its end (round ${round})`,
        (await shownEl()) && s.every((x) => !x.latest && x.gap < NEAR) && /^Message to/.test(focused ?? ''),
        `${s.map((x) => `+${x.d}ms gap=${x.gap}`).join(', ')}; focus=${focused}`,
      );
    }
    await win.evaluate(() => {
      const body = [...document.querySelectorAll('[data-agent-body]')].find((b) => !b.classList.contains('hidden'));
      const el = body.querySelector('[aria-label="Conversation"]');
      el.scrollTop = Math.round(el.scrollHeight / 3);
    });
    await sleep(500);
    const upBefore = await shown();
    await dvTab('Changes').click();
    await sleep(800);
    await win.keyboard.press('Control+Backquote');
    const upAfter = await samples();
    record(
      'a reader who scrolled up keeps their place across Ctrl+`',
      upAfter.every((x) => Math.abs(x.top - upBefore.top) < 2 && x.latest),
      `before top=${upBefore.top}; after ${upAfter.map((x) => x.top).join(',')}`,
    );

    // The Terminal panel as a hidden Dockview tab (dragged into the Changes group): Dockview detaches a hidden tab's
    // element and appends it again when shown; the transcript's own size observer re-pins a following one.
    await win.evaluate(() => {
      const body = [...document.querySelectorAll('[data-agent-body]')].find((b) => !b.classList.contains('hidden'));
      body.querySelector('[data-agent-jump]')?.click();
    });
    await sleep(800);
    await dvTab('Terminal').dragTo(dvTab('Explorer'));
    await sleep(1500);
    const tabbed = await win.evaluate(() =>
      [...document.querySelectorAll('.dv-groupview')].some((g) => {
        const titles = [...g.querySelectorAll('.dv-tab')].map((t) => t.textContent);
        return titles.some((t) => t.startsWith('Terminal')) && titles.some((t) => t.startsWith('Changes'));
      }),
    );
    for (const [how, show] of [
      ['its Dockview tab is clicked', () => dvTab('Terminal').click()],
      ['Ctrl+` shows it', () => win.keyboard.press('Control+Backquote')],
    ]) {
      await dvTab('Changes').click();
      await sleep(1200);
      await show();
      const s = await samples();
      record(
        `a following transcript in a hidden Terminal tab is at its end once ${how}`,
        tabbed && (await shownEl()) && s[s.length - 1].gap < NEAR && !s[s.length - 1].latest,
        tabbed ? s.map((x) => `+${x.d}ms gap=${x.gap}${x.latest ? ' (Latest shown)' : ''}`).join(', ') : 'the drag did not tab Terminal into the Changes group',
      );
    }
  } finally {
    await Promise.race([app.close().catch(() => {}), sleep(5000)]);
    try {
      execFileSync('tmux', ['-L', SOCKET, 'kill-server'], { stdio: 'ignore' });
    } catch {
      /* no server */
    }
    rmSync(RUN, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
