// @vitest-environment jsdom
/**
 * The conflict matrix (docs/design/ui-pane-keybindings.md "Conflict matrix"), as tests over the one binding table:
 * per platform and place no chord is bound twice; the keys left alone stay alone (plain characters, every app chord
 * but the two documented ones off macOS, Option+letter on macOS, composition, AltGr, Control with Alt); the System key
 * set claims nothing; only a message box or its search field can claim (never a terminal pane); and the line editor
 * has no import path to the terminal or multiplexer modules.
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { useComposerKeySetStore } from './keySetStore';
import { isTerminalKeyboardTarget } from '../../terminal/keyboardScope';
import { BINDINGS, chordLabel, resolveKey, type Chord, type ComposerDomain, type KeyLike } from './bindings';
import { composerClaims } from './composerClaims';

const key = (k: string, mods: Partial<Omit<KeyLike, 'key'>> = {}): KeyLike => ({
  key: k,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...mods,
});

const PLATFORMS = [
  { name: 'macOS', mac: true },
  { name: 'Linux and Windows', mac: false },
] as const;
const DOMAINS: ComposerDomain[] = ['box', 'search'];

const chordKey = (c: Chord): string => `${c.ctrl ? 'C-' : ''}${c.alt ? 'M-' : ''}${c.meta ? 'Cmd-' : ''}${c.shift ? 'S-' : ''}${c.key.toLowerCase()}`;

describe('the binding table', () => {
  for (const { name, mac } of PLATFORMS) {
    for (const domain of DOMAINS) {
      it(`binds no chord twice (${name}, ${domain})`, () => {
        const seen = new Map<string, string>();
        for (const b of BINDINGS.filter((x) => x.domain === domain && (mac ? x.on.mac : x.on.other))) {
          for (const c of mac ? b.chords.mac : b.chords.other) {
            const k = chordKey(c);
            expect(seen.get(k), `${k} is ${seen.get(k)} and ${b.command}`).toBeUndefined();
            seen.set(k, b.command);
          }
        }
      });

      it(`every bound chord resolves to its own command (${name}, ${domain})`, () => {
        for (const b of BINDINGS.filter((x) => x.domain === domain && (mac ? x.on.mac : x.on.other))) {
          for (const c of mac ? b.chords.mac : b.chords.other) {
            const e = key(c.key, { ctrlKey: !!c.ctrl, altKey: !!c.alt, shiftKey: !!c.shift, metaKey: !!c.meta });
            expect(resolveKey(e, { mac, keySet: 'readline', domain }), chordLabel(c, mac)).toBe(b.command);
          }
        }
      });
    }

    it(`never claims a plain or shifted character (${name})`, () => {
      for (let code = 32; code < 127; code += 1) {
        const ch = String.fromCharCode(code);
        for (const domain of DOMAINS) {
          expect(resolveKey(key(ch), { mac, keySet: 'readline', domain }), ch).toBeNull();
          expect(resolveKey(key(ch, { shiftKey: true }), { mac, keySet: 'readline', domain }), `Shift+${ch}`).toBeNull();
        }
      }
    });

    it(`never claims during composition, with AltGr, or with Control and Alt together (${name})`, () => {
      const ctx = { mac, keySet: 'readline' as const, domain: 'box' as const };
      expect(resolveKey(key('k', { ctrlKey: true, isComposing: true }), ctx)).toBeNull();
      expect(resolveKey(key('Process', { ctrlKey: true }), ctx)).toBeNull();
      expect(resolveKey(key('k', { ctrlKey: true, getModifierState: (m) => m === 'AltGraph' }), ctx)).toBeNull();
      expect(resolveKey(key('k', { ctrlKey: true, altKey: true }), ctx)).toBeNull();
    });

    it(`the System key set claims nothing (${name})`, () => {
      for (const b of BINDINGS) {
        for (const c of mac ? b.chords.mac : b.chords.other) {
          const e = key(c.key, { ctrlKey: !!c.ctrl, altKey: !!c.alt, shiftKey: !!c.shift, metaKey: !!c.meta });
          expect(resolveKey(e, { mac, keySet: 'system', domain: b.domain })).toBeNull();
        }
      }
    });
  }

  it('never claims a Control+Shift chord, Control+digit, Control+comma or Control+backquote', () => {
    for (const { mac } of PLATFORMS) {
      for (const domain of DOMAINS) {
        const ctx = { mac, keySet: 'readline' as const, domain };
        for (const ch of 'abcdefghijklmnopqrstuvwxyz') expect(resolveKey(key(ch.toUpperCase(), { ctrlKey: true, shiftKey: true }), ctx)).toBeNull();
        for (const ch of '0123456789,`') expect(resolveKey(key(ch, { ctrlKey: true }), ctx), `Ctrl+${ch}`).toBeNull();
      }
    }
  });

  it('macOS: no Command chord but the cheat sheet’s Command+/ and the search’s Command+Enter', () => {
    for (const domain of DOMAINS) {
      for (const ch of 'abcdefghijklmnopqrstuvwxyz0123456789,[]') {
        const ctx = { mac: true, keySet: 'readline' as const, domain };
        expect(resolveKey(key(ch, { metaKey: true }), ctx), `Cmd+${ch}`).toBeNull();
        expect(resolveKey(key(ch.toUpperCase(), { metaKey: true, shiftKey: true }), ctx)).toBeNull();
      }
    }
    expect(resolveKey(key('/', { metaKey: true }), { mac: true, keySet: 'readline', domain: 'box' })).toBe('cheat-sheet');
    expect(resolveKey(key('Enter', { metaKey: true }), { mac: true, keySet: 'readline', domain: 'search' })).toBe('search-accept-send');
  });

  it('macOS: Option+letter types its character (Option as Meta is not offered)', () => {
    for (const ch of 'abcdefghijklmnopqrstuvwxyz') {
      expect(resolveKey(key(ch, { altKey: true }), { mac: true, keySet: 'readline', domain: 'box' }), `Option+${ch}`).toBeNull();
    }
    // The word keys that type nothing are claimed.
    expect(resolveKey(key('Backspace', { altKey: true }), { mac: true, keySet: 'readline', domain: 'box' })).toBe('kill-word-back');
    expect(resolveKey(key('Delete', { altKey: true }), { mac: true, keySet: 'readline', domain: 'box' })).toBe('kill-word-forward');
  });

  it('off macOS: Control+A stays Select All, Control+T a new terminal tab, Control+W closes the agent tab', () => {
    const ctx = { mac: false, keySet: 'readline' as const, domain: 'box' as const };
    expect(resolveKey(key('a', { ctrlKey: true }), ctx)).toBeNull();
    expect(resolveKey(key('t', { ctrlKey: true }), ctx)).toBeNull();
    expect(resolveKey(key('w', { ctrlKey: true }), ctx)).toBeNull();
    // ... and the platform's own keys stay: Ctrl+C, Ctrl+V, Ctrl+X, Ctrl+Z.
    for (const ch of 'cvxz') expect(resolveKey(key(ch, { ctrlKey: true }), ctx), `Ctrl+${ch}`).toBeNull();
    // The two app chords the composer takes from a message box: end of line and search.
    expect(resolveKey(key('e', { ctrlKey: true }), ctx)).toBe('line-end');
    expect(resolveKey(key('r', { ctrlKey: true }), ctx)).toBe('search');
  });

  it('macOS: Control+A, Control+T and Control+W are the line editor’s', () => {
    const ctx = { mac: true, keySet: 'readline' as const, domain: 'box' as const };
    expect(resolveKey(key('a', { ctrlKey: true }), ctx)).toBe('line-start');
    expect(resolveKey(key('t', { ctrlKey: true }), ctx)).toBe('transpose');
    expect(resolveKey(key('w', { ctrlKey: true }), ctx)).toBe('kill-word-back-ws');
  });

  it('Control+S is claimed only in the search, and the search takes Enter but the box does not', () => {
    expect(resolveKey(key('s', { ctrlKey: true }), { mac: false, keySet: 'readline', domain: 'box' })).toBeNull();
    expect(resolveKey(key('s', { ctrlKey: true }), { mac: false, keySet: 'readline', domain: 'search' })).toBe('search-newer');
    expect(resolveKey(key('Enter'), { mac: false, keySet: 'readline', domain: 'box' })).toBeNull();
    expect(resolveKey(key('Enter'), { mac: false, keySet: 'readline', domain: 'search' })).toBe('search-accept');
  });
});

describe('composerClaims: only a message box or its search field', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    useComposerKeySetStore.setState({ keySet: 'readline', loaded: true });
  });

  const event = (target: Element, k: KeyLike): KeyLike & { target: EventTarget } => ({ ...k, target });

  it('claims a bound key typed in a message box, and nothing elsewhere', () => {
    document.body.innerHTML = `
      <div data-agent-body="a1"><textarea data-composer-input></textarea><input data-composer-search /></div>
      <textarea id="other"></textarea>
      <div class="ac-term"><textarea id="xterm"></textarea></div>
      <div data-terminal-shortcut-scope><div id="term" tabindex="0"></div></div>`;
    const box = document.querySelector('[data-composer-input]')!;
    const search = document.querySelector('[data-composer-search]')!;
    expect(composerClaims(event(box, key('e', { ctrlKey: true })))).toBe(true);
    expect(composerClaims(event(box, key('k', { ctrlKey: true })))).toBe(true);
    expect(composerClaims(event(search, key('s', { ctrlKey: true })))).toBe(true);
    for (const id of ['other', 'xterm', 'term']) {
      const el = document.getElementById(id)!;
      expect(composerClaims(event(el, key('e', { ctrlKey: true }))), id).toBe(false);
      expect(composerClaims(event(el, key('k', { ctrlKey: true }))), id).toBe(false);
    }
  });

  it('a message box is never a terminal keyboard target, and a terminal never a message box', () => {
    document.body.innerHTML = `
      <div data-terminal-shortcut-scope><div data-agent-body="a1"><textarea data-composer-input></textarea></div></div>
      <div class="ac-term"><textarea id="xterm"></textarea></div>`;
    const box = document.querySelector('[data-composer-input]')!;
    const xterm = document.getElementById('xterm')!;
    expect(isTerminalKeyboardTarget(box)).toBe(false);
    expect(isTerminalKeyboardTarget(xterm)).toBe(true);
    for (const b of BINDINGS) {
      for (const c of [...b.chords.mac, ...b.chords.other]) {
        const k = key(c.key, { ctrlKey: !!c.ctrl, altKey: !!c.alt, shiftKey: !!c.shift, metaKey: !!c.meta });
        expect(composerClaims(event(xterm, k))).toBe(false);
      }
    }
  });

  it('the System key set claims nothing', () => {
    document.body.innerHTML = '<textarea data-composer-input></textarea>';
    useComposerKeySetStore.setState({ keySet: 'system', loaded: true });
    expect(composerClaims(event(document.querySelector('textarea')!, key('e', { ctrlKey: true })))).toBe(false);
  });
});

describe('isolation from the terminal', () => {
  const HERE = dirname(fileURLToPath(import.meta.url));
  const RENDERER = resolve(HERE, '../..');
  const SHARED = resolve(HERE, '../../../shared');

  /** Relative and `@shared/` imports of a file that bring code (not `import type`), resolved to files. */
  function importsOf(file: string): string[] {
    const src = readFileSync(file, 'utf8');
    const out: string[] = [];
    for (const m of src.matchAll(/^\s*(?:import|export)(?!\s+type\s)[^'"]*?from\s+['"]([^'"]+)['"]/gm)) {
      const spec = m[1]!;
      let base: string | null = null;
      if (spec.startsWith('.')) base = resolve(dirname(file), spec);
      else if (spec.startsWith('@shared/')) base = join(SHARED, spec.slice('@shared/'.length));
      if (!base) continue;
      const hit = [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')].find((p) => existsSync(p) && !p.endsWith('/'));
      if (hit && /\.tsx?$/.test(hit)) out.push(hit);
    }
    return out;
  }

  it('the line editor reaches no terminal or multiplexer module through its imports', () => {
    const roots = ['bindings.ts', 'commands.ts', 'killRing.ts', 'history.ts', 'editSeam.ts', 'caretRows.ts', 'composerClaims.ts', 'useComposerKeys.ts'].map((f) => join(HERE, f));
    const seen = new Set<string>();
    const stack = [...roots];
    while (stack.length > 0) {
      const f = stack.pop()!;
      if (seen.has(f)) continue;
      seen.add(f);
      stack.push(...importsOf(f));
    }
    const reached = [...seen].map((f) => (f.startsWith(RENDERER) ? `renderer/${f.slice(RENDERER.length + 1)}` : `shared/${f.slice(SHARED.length + 1)}`));
    // The terminal panel's modules, and anything of the multiplexer or the Byobu prefix, wherever it lives.
    const terminal = reached.filter((f) => f.startsWith('renderer/terminal/') || /mux|byobu/i.test(f));
    expect(terminal).toEqual([]);
    // The walk did follow the imports (it reached the draft store and the key set's store).
    expect(reached.some((f) => f.includes('agent/draftStore'))).toBe(true);
    expect(reached.some((f) => f.includes('composerKeys/keySetStore'))).toBe(true);
  });
});
