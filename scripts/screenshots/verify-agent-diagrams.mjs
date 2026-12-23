// End-to-end check that Mermaid and Graphviz diagrams in an agent's message render in place in the native agent
// transcript, in the REAL built app (isolated profile, tmux socket and mux home; local projects only). No harness runs:
// main's agent IPC handlers are replaced with fakes that list one Claude session per project and answer a transcript
// with diagrams (history), then push a message that streams a diagram fence a few characters at a time, as a real
// harness does. jsdom has no layout, SVG measuring or scroll, so this is the only check of what the reader sees.
//
// Run (build first, with native modules built for Electron):
//   npm run build && node scripts/screenshots/verify-agent-diagrams.mjs
// Screenshots go to tmp/verify-agent-diagrams-shots/ (kept; the run's profile and repositories are deleted).
import { _electron as electron } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MAIN = join(ROOT, 'out', 'main', 'index.js');
mkdirSync(join(ROOT, 'tmp'), { recursive: true });
const RUN = mkdtempSync(join(ROOT, 'tmp', 'verify-agent-diagrams-'));
const SHOTS = join(ROOT, 'tmp', 'verify-agent-diagrams-shots');
mkdirSync(SHOTS, { recursive: true });
const SOCKET = `agent-cockpit-verify-agent-diagrams-${process.pid}`;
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

/** The streamed message, a few characters per delta. */
const STREAMED = [
  'Streaming a diagram now.',
  '',
  '```mermaid',
  'flowchart TD',
  '  S1[StreamOne] --> S2[StreamTwo]',
  '  S2 --> S3[StreamThree]',
  '```',
  '',
  'Stream done.',
].join('\n');

/** Runs in main: replace the agent IPC with fakes (one session per project, a transcript with diagrams). */
function fakeAgents({ ipcMain }) {
  const fence = (lang, ...lines) => ['```' + lang, ...lines, '```'].join('\n');
  const filler = (i) =>
    [`## Step ${i}`, '', `Paragraph ${i} explains the change in enough detail to wrap over several lines in a normal width pane. `.repeat(3)].join('\n');
  const wide = Array.from({ length: 28 }, (_, k) => `W${k}[Wide${k}]`).join(' --> ');
  const messages = {
    complete: ['Here is the flow:', '', fence('mermaid', 'flowchart TD', '  A[CompleteStart] --> B[CompleteMid]', '  B --> C[CompleteEnd]'), '', 'After the diagram.'].join('\n'),
    multi: [
      'Two Mermaid diagrams and a Graphviz one in one message.',
      '',
      fence('mermaid', 'flowchart LR', '  A1[MultiAOne] --> A2[MultiATwo]'),
      '',
      'Between them.',
      '',
      fence('mermaid', 'sequenceDiagram', '  MultiBAlice->>MultiBBob: hello'),
      '',
      fence('dot', 'digraph { MultiDotX -> MultiDotY }'),
    ].join('\n'),
    multi2: ['Another message, another diagram.', '', fence('mermaid', 'flowchart TD', '  C1[MultiCOne] --> C2[MultiCTwo]')].join('\n'),
    invalid: ['A broken diagram:', '', fence('mermaid', 'flowchart TD', '  A[InvalidA] -->', '  ??? (( not mermaid')].join('\n'),
    invalidDot: ['A broken Graphviz diagram:', '', fence('graphviz', 'digraph { InvalidDot -> ')].join('\n'),
    wide: ['A wide diagram:', '', fence('mermaid', 'flowchart LR', `  ${wide}`)].join('\n'),
    dot: ['A Graphviz diagram:', '', fence('graphviz', 'digraph G { rankdir=LR; DotOne -> DotTwo -> DotThree }')].join('\n'),
  };
  const state = (globalThis.__diagramFake = globalThis.__diagramFake ?? { extra: {}, seq: {} });
  const base = (agentId) => {
    const rows = [];
    for (let i = 0; i < 6; i++) {
      rows.push({ key: `u${i}`, type: 'user', text: `Please do step ${i}` });
      rows.push({ key: `f${i}`, type: 'item', item: { id: `f${i}`, kind: 'message', title: '', status: 'completed', output: filler(i) } });
    }
    for (const [id, output] of Object.entries(messages)) {
      rows.push({ key: `u-${id}`, type: 'user', text: `Show ${id}` });
      rows.push({ key: `i:${id}`, type: 'item', item: { id, kind: 'message', title: '', status: 'completed', output } });
    }
    for (let i = 6; i < 9; i++) {
      rows.push({ key: `f${i}`, type: 'item', item: { id: `f${i}`, kind: 'message', title: '', status: 'completed', output: filler(i) } });
    }
    return rows.concat(state.extra[agentId] ?? []);
  };
  const host = (projectId) => ({
    agentId: `${projectId.slice(0, 8)}-claude`,
    harness: 'claude',
    root: '/',
    title: 'claude fake',
    startedAt: 1,
    sessionId: `s-${projectId}-claude`,
  });
  const snapshot = (agentId) => {
    const e = base(agentId);
    state.seq[agentId] = Math.max(state.seq[agentId] ?? 0, e.length);
    return {
      epoch: 'e1', seq: state.seq[agentId], state: 'idle', detail: null, session: null, entries: e, omitted: 0, size: 1000,
      pending: [], plans: {}, usage: null, limits: null, commands: [], models: [], currentModel: null, settings: [],
      queue: [], agentId, cwd: '/', harness: 'claude', link: 'attached', linkDetail: null,
    };
  };
  const replace = (channel, fn) => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (_e, req) => fn(req));
  };
  replace('agent:list', (req) => ({ hosts: [host(req.projectId)] }));
  replace('agent:attach', () => ({ ok: true }));
  replace('agent:snapshot', (req) => ({ snapshot: snapshot(req.agentId) }));
  replace('agent:status-watch', () => ({ statuses: [] }));
  replace('agent:panes-reconcile', (req) => ({ projectId: req.projectId, supported: false, canCreate: false, panes: [], created: [] }));
}

/** Runs in main: push events for one session, as the host does (sequence numbers after the snapshot's). */
function pushEvents({ BrowserWindow }, { projectId, agentId, events, keep }) {
  const state = globalThis.__diagramFake;
  const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.webContents.getURL().includes('index.html'));
  for (const event of events) {
    state.seq[agentId] = (state.seq[agentId] ?? 0) + 1;
    win.webContents.send('evt:agent', { projectId, agentId, epoch: 'e1', seq: state.seq[agentId], event });
  }
  if (keep) (state.extra[agentId] = state.extra[agentId] ?? []).push(keep);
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
  const pageErrors = [];
  try {
    const win = await app.firstWindow();
    win.setDefaultTimeout(15000);
    win.on('pageerror', (e) => pageErrors.push(String(e)));
    win.on('console', (m) => {
      // The isolated profile's terminal panel races its own backend at startup (a control-mode open refused under
      // Cockpit mux); that has nothing to do with the transcript.
      if (m.type() === 'error' && !m.text().startsWith('[control-session]')) pageErrors.push(m.text());
    });
    await win.waitForLoadState('domcontentloaded');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1400, 1000));
    await app.evaluate(fakeAgents);
    const ids = await win.evaluate(async (r) => {
      const a = await window.api.projects.add({ label: 'ProjA', connection: { kind: 'local', rootPath: r.a } });
      const b = await window.api.projects.add({ label: 'ProjB', connection: { kind: 'local', rootPath: r.b } });
      await window.api.settings.set({ colorScheme: 'solarized-dark', matchSystemScheme: false });
      await window.api.projects.activate(a.id);
      return { a: a.id, b: b.id };
    }, roots);
    const agentA = `${ids.a.slice(0, 8)}-claude`;
    await win.reload();
    await win.waitForLoadState('domcontentloaded');
    await sleep(5000);

    const project = (label) => win.getByText(label, { exact: true }).first();
    const tab = () => win.locator('[role="tab"]', { hasText: 'claude fake' }).first();
    await tab().click();
    await sleep(3000);

    /** Where the shown transcript is scrolled. */
    const shown = () =>
      win.evaluate(() => {
        const body = [...document.querySelectorAll('[data-agent-body]')].find((b) => !b.classList.contains('hidden'));
        const el = body?.querySelector('[aria-label="Conversation"]');
        if (!el) return null;
        return {
          top: Math.round(el.scrollTop),
          gap: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
          latest: !!body.querySelector('[data-agent-jump]'),
          sw: el.scrollWidth,
          cw: el.clientWidth,
        };
      });
    /**
     * How far from its end the shown transcript is as painted. A read between a change and the next frame sees the
     * new height before the pane's size observer (which runs before that frame paints) follows it, so a gap is read
     * again two frames later: only a gap still there was on screen.
     */
    const paintedGap = () =>
      win.evaluate(async () => {
        const el = [...document.querySelectorAll('[data-agent-body]')]
          .find((b) => !b.classList.contains('hidden'))
          .querySelector('[aria-label="Conversation"]');
        const gap = () => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight);
        if (gap() < 24) return gap();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return gap();
      });
    /** One message's diagrams: kind, state, the SVG's ids and labels, its frame's box against the reading width. */
    const frames = (itemId) =>
      win.evaluate((id) => {
        const item = document.querySelector(`[data-agent-item="${id}"]`);
        if (!item) return null;
        const reading = item.closest('[data-agent-reading]');
        const rb = reading.getBoundingClientRect();
        const heads = [...item.querySelectorAll('span')].filter((s) => s.textContent === 'Mermaid' || s.textContent === 'Graphviz');
        return {
          codeBlocks: item.querySelectorAll('pre > code').length,
          frames: heads.map((h) => {
            const frame = h.parentElement.parentElement;
            const svg = frame.querySelector('.cursor-grab svg');
            const fb = frame.getBoundingClientRect();
            return {
              label: h.textContent,
              svg: !!svg,
              svgId: svg?.id ?? null,
              text: svg ? [...svg.querySelectorAll('text, tspan')].map((t) => t.textContent).join(' ') : '',
              error: frame.textContent.includes('render failed'),
              rendering: frame.textContent.includes('Rendering…'),
              frameText: frame.textContent,
              left: Math.round(fb.left - rb.left),
              right: Math.round(rb.right - fb.right),
              width: Math.round(fb.width),
            };
          }),
        };
      }, itemId);
    const scrollToItem = (id, offset = 0) =>
      win.evaluate(
        ([itemId, off]) => {
          const item = document.querySelector(`[data-agent-item="${itemId}"]`);
          const el = item.closest('[aria-label="Conversation"]');
          el.scrollTop += item.getBoundingClientRect().top - el.getBoundingClientRect().top - off;
        },
        [id, offset],
      );
    const shot = async (id, name) => {
      await win.locator(`[data-agent-item="${id}"]`).first().screenshot({ path: join(SHOTS, `${name}.png`) });
    };
    const waitRendered = async (id, n, ms = 10000) => {
      const end = Date.now() + ms;
      for (;;) {
        const f = await frames(id);
        if (f && f.frames.length >= n && f.frames.every((x) => x.svg || x.error)) return f;
        if (Date.now() > end) return f;
        await sleep(200);
      }
    };
    const orphanCount = () => win.evaluate(() => document.querySelectorAll('body > [id^="dmmd-"], body > [id^="mmd-"]').length);

    // (1) A complete fence renders an SVG in place of the code block.
    await scrollToItem('complete', 40);
    let f = await waitRendered('complete', 1);
    record(
      '(1) a complete mermaid fence renders an SVG in place, not a code block',
      f.codeBlocks === 0 && f.frames.length === 1 && f.frames[0].svg && /CompleteStart/.test(f.frames[0].text) && /CompleteEnd/.test(f.frames[0].text),
      JSON.stringify({ code: f.codeBlocks, frames: f.frames.map((x) => ({ svg: x.svg, text: x.text.slice(0, 60) })) }),
    );
    await shot('complete', '01-complete-dark');

    // (7) Several diagrams in one message and across messages: each its own SVG id and its own labels.
    await scrollToItem('multi', 40);
    const multi = await waitRendered('multi', 3);
    await scrollToItem('multi2', 40);
    const multi2 = await waitRendered('multi2', 1);
    const all = [...multi.frames, ...multi2.frames];
    const svgIds = all.map((x) => x.svgId);
    const own = [/MultiAOne/, /MultiBAlice/, /MultiDotX/, /MultiCOne/];
    const foreign = [/MultiB|MultiDot|MultiC/, /MultiA|MultiDot|MultiC/, /MultiA|MultiB|MultiC/, /MultiA|MultiB|MultiDot/];
    record(
      '(7) several diagrams in one message and across messages render each its own diagram (unique ids, no cross-talk)',
      all.length === 4 &&
        all.every((x, i) => x.svg && own[i].test(x.text) && !foreign[i].test(x.text)) &&
        all[2].label === 'Graphviz' &&
        new Set(svgIds.filter((x, i) => all[i].label === 'Mermaid')).size === 3,
      JSON.stringify(all.map((x) => ({ l: x.label, id: x.svgId, t: x.text.slice(0, 40) }))),
    );
    await shot('multi', '07-multi');
    record('(7) mermaid leaves no measuring element behind in the page', (await orphanCount()) === 0, `orphans=${await orphanCount()}`);

    // (3) An invalid diagram: a readable fallback naming the error, with the source on screen.
    await scrollToItem('invalid', 40);
    const inv = await waitRendered('invalid', 1);
    const invText = inv.frames[0]?.frameText ?? '';
    record(
      '(3) an invalid mermaid diagram shows the error and its source',
      inv.frames.length === 1 && inv.frames[0].error && /InvalidA/.test(invText) && /not mermaid/.test(invText) && !inv.frames[0].svg,
      invText.slice(0, 200).replace(/\n/g, ' | '),
    );
    await shot('invalid', '03-invalid-mermaid');
    record('(3) the failed render leaves no error diagram behind in the page', (await orphanCount()) === 0, `orphans=${await orphanCount()}`);

    // (9) Graphviz: renders, and an invalid one falls back the same way.
    await scrollToItem('dot', 40);
    const dot = await waitRendered('dot', 1);
    record(
      '(9) a graphviz fence renders an SVG in place',
      dot.codeBlocks === 0 && dot.frames.length === 1 && dot.frames[0].svg && /DotOne/.test(dot.frames[0].text),
      JSON.stringify(dot.frames.map((x) => ({ svg: x.svg, t: x.text.slice(0, 40) }))),
    );
    await shot('dot', '09-graphviz');
    await scrollToItem('invalidDot', 40);
    const invDot = await waitRendered('invalidDot', 1);
    const invDotText = invDot.frames[0]?.frameText ?? '';
    record(
      '(9) an invalid graphviz diagram shows the error and its source',
      invDot.frames.length === 1 && invDot.frames[0].error && /InvalidDot/.test(invDotText),
      invDotText.slice(0, 200).replace(/\n/g, ' | '),
    );
    await shot('invalidDot', '09-invalid-graphviz');

    // (6) A wide diagram fits the reading width (or scrolls inside its frame); the pane never widens.
    await scrollToItem('wide', 40);
    const wideF = await waitRendered('wide', 1);
    let s = await shown();
    const wideOk = (w, sc) => w.frames[0].svg && w.frames[0].left >= -1 && w.frames[0].right >= -1 && sc.sw <= sc.cw;
    record(
      '(6) a wide diagram stays inside the reading width (centered)',
      wideOk(wideF, s),
      `frame left=${wideF.frames[0].left} right=${wideF.frames[0].right} width=${wideF.frames[0].width}; transcript scrollWidth=${s.sw} clientWidth=${s.cw}`,
    );
    await shot('wide', '06-wide-centered');
    for (const mode of ['Natural size', 'Fit width']) {
      await win.locator('[data-agent-item="wide"] button', { hasText: mode }).first().click();
      await sleep(400);
      const w = await frames('wide');
      s = await shown();
      record(
        `(6) a wide diagram stays inside the reading width (${mode})`,
        wideOk(w, s),
        `frame left=${w.frames[0].left} right=${w.frames[0].right} width=${w.frames[0].width}; transcript scrollWidth=${s.sw} clientWidth=${s.cw}`,
      );
      await shot('wide', `06-wide-${mode.replace(/\s+/g, '-').toLowerCase()}`);
    }

    // (8) Controls in the transcript: Source toggles the source, zoom changes the zoom, a drag pans without selecting
    // the message's text, and the message's text can still be selected.
    await scrollToItem('complete', 40);
    const frameOf = (id) => win.locator(`[data-agent-item="${id}"] .overflow-hidden.rounded`).first();
    const src = frameOf('complete').getByRole('button', { name: 'Source' });
    await src.click();
    await sleep(200);
    const srcShown = await win.evaluate(() =>
      [...document.querySelectorAll('[data-agent-item="complete"] pre')].some((p) => p.textContent.includes('A[CompleteStart] --> B[CompleteMid]')),
    );
    const expanded = await frameOf('complete').getByRole('button', { name: 'Hide source' }).getAttribute('aria-expanded');
    await frameOf('complete').getByRole('button', { name: 'Hide source' }).click();
    await sleep(200);
    const srcHidden = await win.evaluate(
      () => ![...document.querySelectorAll('[data-agent-item="complete"] pre')].some((p) => p.textContent.includes('CompleteStart')),
    );
    const zoomLabel = () => frameOf('complete').locator('span.tabular-nums').textContent();
    const z0 = await zoomLabel();
    await frameOf('complete').getByRole('button', { name: /^Zoom in/ }).click();
    const z1 = await zoomLabel();
    await frameOf('complete').getByRole('button', { name: 'Reset zoom' }).click();
    const z2 = await zoomLabel();
    record(
      '(8) Source shows and hides the diagram source (a disclosure: aria-expanded), zoom and reset work',
      srcShown && srcHidden && expanded === 'true' && z1 !== z0 && z2 === z0,
      `source shown=${srcShown} hidden after=${srcHidden} aria-expanded=${expanded}; zoom ${z0} -> ${z1} -> ${z2}`,
    );
    const vp = await win.locator('[data-agent-item="complete"] .cursor-grab').first().boundingBox();
    await win.evaluate(() => window.getSelection()?.removeAllRanges());
    await win.mouse.move(vp.x + vp.width / 2, vp.y + vp.height / 2);
    await win.mouse.down();
    await win.mouse.move(vp.x + vp.width / 2 + 60, vp.y + vp.height / 2 + 20, { steps: 6 });
    await win.mouse.up();
    const panSel = await win.evaluate(() => window.getSelection()?.toString() ?? '');
    const transform = await win.locator('[data-agent-item="complete"] .cursor-grab > div').first().evaluate((d) => d.style.transform);
    const para = win.locator('[data-agent-item="complete"] p', { hasText: 'After the diagram.' }).first();
    await para.click({ clickCount: 3 });
    const paraSel = await win.evaluate(() => window.getSelection()?.toString() ?? '');
    await win.locator('[data-agent-item="complete"] .cursor-grab').first().screenshot({ path: join(SHOTS, '08-panned.png') });
    await frameOf('complete').getByRole('button', { name: 'Reset zoom' }).click();
    record(
      '(8) a drag pans the diagram without selecting text, and the message text is still selectable',
      /translate\(60px, 20px\)/.test(transform) && panSel === '' && /After the diagram\./.test(paraSel),
      `transform=${transform}; selection after pan=${JSON.stringify(panSel)}; after triple-click=${JSON.stringify(paraSel.trim())}`,
    );

    // (2) + (4) A message that streams a diagram fence: no error or flash while the fence is open, rendered once it
    // closes, and a following transcript stays at its end through the late render.
    await win.evaluate(() => {
      const body = [...document.querySelectorAll('[data-agent-body]')].find((b) => !b.classList.contains('hidden'));
      body.querySelector('[data-agent-jump]')?.click();
    });
    await sleep(600);
    await win.evaluate(() => {
      const seen = (window.__streamSeen = { errors: 0, rendering: 0, frames: 0, codeWhileOpen: 0 });
      const conv = [...document.querySelectorAll('[data-agent-body]')]
        .find((b) => !b.classList.contains('hidden'))
        .querySelector('[aria-label="Conversation"]');
      const check = () => {
        const item = document.querySelector('[data-agent-item="s1"]');
        if (!item) return;
        if (item.textContent.includes('render failed')) seen.errors++;
        if (item.textContent.includes('Rendering…')) seen.rendering++;
        const heads = [...item.querySelectorAll('span')].filter((x) => x.textContent === 'Mermaid').length;
        seen.frames = Math.max(seen.frames, heads);
        if (item.querySelector('pre > code')) seen.codeWhileOpen++;
      };
      window.__streamObserver = new MutationObserver(check);
      window.__streamObserver.observe(conv, { subtree: true, childList: true, characterData: true });
    });
    await app.evaluate(pushEvents, {
      projectId: ids.a,
      agentId: agentA,
      events: [
        { type: 'user', text: 'Stream me a diagram' },
        { type: 'status', state: 'running' },
        { type: 'item', item: { id: 's1', kind: 'message', title: '', status: 'running', output: '' } },
      ],
    });
    const closeAt = STREAMED.indexOf('```\n\nStream') + 3;
    let openFenceErrors = 0;
    const streamGaps = [];
    for (let at = 0; at < STREAMED.length; at += 4) {
      await app.evaluate(pushEvents, {
        projectId: ids.a,
        agentId: agentA,
        events: [{ type: 'delta', itemId: 's1', channel: 'text', text: STREAMED.slice(at, at + 4) }],
      });
      await sleep(40);
      streamGaps.push(await paintedGap());
      if (at + 4 < closeAt) {
        const e = await win.evaluate(() => window.__streamSeen.errors + window.__streamSeen.rendering);
        openFenceErrors = Math.max(openFenceErrors, e);
      }
    }
    const openPhase = await win.evaluate(() => ({ ...window.__streamSeen }));
    await app.evaluate(pushEvents, {
      projectId: ids.a,
      agentId: agentA,
      events: [
        { type: 'item', item: { id: 's1', kind: 'message', title: '', status: 'completed', output: STREAMED } },
        { type: 'status', state: 'idle' },
      ],
      keep: { key: 'i:s1', type: 'item', item: { id: 's1', kind: 'message', title: '', status: 'completed', output: STREAMED } },
    });
    const gapsAfter = [];
    for (const d of [0, 100, 500, 1500, 2500]) {
      if (d) await sleep(d);
      gapsAfter.push(await shown());
    }
    const streamed = await waitRendered('s1', 1);
    const seen = await win.evaluate(() => {
      window.__streamObserver.disconnect();
      return window.__streamSeen;
    });
    record(
      '(2) a diagram fence still streaming shows no error and no render flash, and is drawn as code until it closes',
      openFenceErrors === 0 && openPhase.codeWhileOpen > 0,
      `errors/flashes while the fence was open=${openFenceErrors}; code-block states while open=${openPhase.codeWhileOpen}`,
    );
    record(
      '(2) once the fence closes the streamed diagram renders in place, and nothing threw',
      streamed.frames.length === 1 && streamed.frames[0].svg && /StreamThree/.test(streamed.frames[0].text) && streamed.codeBlocks === 0 && seen.errors === 0 && pageErrors.length === 0,
      `frames=${streamed.frames.length} svg=${streamed.frames[0]?.svg} errors seen=${seen.errors}; page errors=${pageErrors.length}`,
    );
    await shot('s1', '02-streamed');
    record(
      '(4) a following transcript stays at its end through the streamed diagram\'s late render',
      gapsAfter.every((x) => !x.latest && x.gap < NEAR) && streamGaps.every((g) => g < NEAR),
      `40 ms after each delta: max gap=${Math.max(...streamGaps)}; after complete: ${gapsAfter.map((x) => `gap=${x.gap}${x.latest ? '(Latest)' : ''}`).join(', ')}`,
    );

    // (4) A reader who scrolled up is not moved when the diagrams above them render again (a scheme change redraws
    // every Mermaid diagram), nor when a new message with a diagram arrives below.
    await scrollToItem('f6', 80);
    await sleep(500);
    const anchor = () =>
      win.evaluate(() => {
        const item = document.querySelector('[data-agent-item="f6"]');
        const el = item.closest('[aria-label="Conversation"]');
        return Math.round(item.getBoundingClientRect().top - el.getBoundingClientRect().top);
      });
    const a0 = await anchor();
    const fillOf = (id) =>
      win.evaluate((itemId) => {
        const svg = document.querySelector(`[data-agent-item="${itemId}"] .cursor-grab svg`);
        const shape = svg?.querySelector('.node rect, .node polygon, .node path');
        const text = svg?.querySelector('.node text, .nodeLabel, text');
        return { fill: shape ? getComputedStyle(shape).fill : null, text: text ? getComputedStyle(text).fill : null };
      }, id);
    const dotFill = () =>
      win.evaluate(() => {
        const t = document.querySelector('[data-agent-item="dot"] .cursor-grab svg text');
        return t ? getComputedStyle(t).fill : null;
      });
    const darkFill = await fillOf('complete');
    const darkDot = await dotFill();
    await win.evaluate(() => window.api.settings.set({ colorScheme: 'github-light', matchSystemScheme: false }));
    const anchors = [];
    for (const d of [0, 50, 200, 600, 1500, 2500]) {
      if (d) await sleep(d);
      anchors.push(await anchor());
    }
    s = await shown();
    record(
      '(4) a reader who scrolled up keeps their place while the diagrams above them render again',
      anchors.every((x) => Math.abs(x - a0) < 2) && s.latest,
      `anchor before=${a0}; after ${anchors.join(',')}; Latest offered=${s.latest}`,
    );
    const topBefore = (await shown()).top;
    await app.evaluate(pushEvents, {
      projectId: ids.a,
      agentId: agentA,
      events: [{ type: 'item', item: { id: 's2', kind: 'message', title: '', status: 'completed', output: '```mermaid\nflowchart TD\n  N1[NewOne] --> N2[NewTwo]\n```' } }],
      keep: { key: 'i:s2', type: 'item', item: { id: 's2', kind: 'message', title: '', status: 'completed', output: '```mermaid\nflowchart TD\n  N1[NewOne] --> N2[NewTwo]\n```' } },
    });
    const tops = [];
    for (const d of [0, 200, 1000, 2000]) {
      if (d) await sleep(d);
      tops.push((await shown()).top);
    }
    record(
      '(4) a new message with a diagram below does not move a reader who scrolled up',
      tops.every((x) => Math.abs(x - topBefore) < 2),
      `top before=${topBefore}; after ${tops.join(',')}`,
    );

    // (5) Theme: the diagram's colours follow the app's scheme (dark, then light).
    const lum = (c) => {
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(c ?? '');
      return m ? (0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3]) / 255 : NaN;
    };
    await scrollToItem('complete', 40);
    await waitRendered('complete', 1);
    await sleep(500);
    const lightFill = await fillOf('complete');
    const lightDot = await dotFill();
    await shot('complete', '05-complete-light');
    await scrollToItem('dot', 40);
    await shot('dot', '05-graphviz-light');
    record(
      '(5) mermaid nodes and text follow the scheme: dark nodes with light text in dark, light nodes with dark text in light',
      lum(darkFill.fill) < 0.4 && lum(darkFill.text) > 0.5 && lum(lightFill.fill) > 0.6 && lum(lightFill.text) < 0.4,
      `dark node=${darkFill.fill} text=${darkFill.text}; light node=${lightFill.fill} text=${lightFill.text}`,
    );
    record(
      '(5) graphviz text follows the scheme',
      lum(darkDot) > 0.5 && lum(lightDot) < 0.4,
      `dark text=${darkDot}; light text=${lightDot}`,
    );
    await win.evaluate(() => window.api.settings.set({ colorScheme: 'solarized-dark', matchSystemScheme: false }));
    await sleep(1500);

    // (10) The history replay after a reattach (main reads the snapshot again) keeps every diagram drawn, and a
    // project switch remount draws them again, with a following transcript at its end.
    await win.evaluate(() => {
      const body = [...document.querySelectorAll('[data-agent-body]')].find((b) => !b.classList.contains('hidden'));
      body.querySelector('[data-agent-jump]')?.click();
    });
    await sleep(600);
    await win.evaluate(() => {
      window.__reattachSeen = { flashes: 0 };
      const conv = [...document.querySelectorAll('[data-agent-body]')]
        .find((b) => !b.classList.contains('hidden'))
        .querySelector('[aria-label="Conversation"]');
      window.__reattachObserver = new MutationObserver(() => {
        if (conv.textContent.includes('Rendering…')) window.__reattachSeen.flashes++;
      });
      window.__reattachObserver.observe(conv, { subtree: true, childList: true, characterData: true });
    });
    await app.evaluate(({ BrowserWindow }, p) => {
      const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes('index.html'));
      w.webContents.send('evt:agent', { projectId: p.projectId, agentId: p.agentId, reload: true });
    }, { projectId: ids.a, agentId: agentA });
    await sleep(2000);
    const reattach = await win.evaluate(() => {
      window.__reattachObserver.disconnect();
      return window.__reattachSeen;
    });
    const afterReload = await Promise.all(['complete', 'multi', 's1', 's2'].map((id) => frames(id)));
    record(
      '(10) a reattach (snapshot read again) keeps every diagram drawn, with no re-render flash',
      reattach.flashes === 0 && afterReload.every((x) => x && x.frames.every((y) => y.svg)),
      `flashes=${reattach.flashes}; frames=${afterReload.map((x) => x?.frames.map((y) => y.svg).join('/')).join(' ')}`,
    );
    await project('ProjB').click();
    await sleep(2500);
    await project('ProjA').click();
    await tab().click();
    const remount = [];
    for (const d of [0, 100, 500, 1500, 3000]) {
      if (d) await sleep(d);
      remount.push(await shown());
    }
    const afterSwitch = await Promise.all(['complete', 'multi', 'multi2', 'wide', 'dot', 's1', 's2'].map((id) => waitRendered(id, 1)));
    record(
      '(10) after a project switch remount every history diagram is drawn again and the transcript is at its end',
      afterSwitch.every((x) => x && x.frames.length > 0 && x.frames.every((y) => y.svg)) && remount.every((x) => !x.latest) && remount.at(-1).gap < NEAR,
      `${remount.map((x) => `gap=${x.gap}${x.latest ? '(Latest)' : ''}`).join(', ')}; drawn=${afterSwitch.map((x) => x?.frames.map((y) => (y.svg ? 'svg' : y.error ? 'err' : 'none')).join('/')).join(' ')}`,
    );
    await shot('s2', '10-after-switch');
    record('no page error or console error during the run', pageErrors.length === 0, pageErrors.slice(0, 3).join(' || '));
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
  console.log(`\n${results.length - failed}/${results.length} passed (screenshots: ${SHOTS})`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
