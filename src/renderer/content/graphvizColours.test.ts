// @vitest-environment jsdom
/**
 * The `.ac-graphviz` rules in styles.css against real Graphviz output: which text keeps Graphviz's black (the text of
 * a node or cluster the source filled) and which takes the scheme's primary text colour (the graph title, edge
 * labels, cluster labels and unfilled nodes). jsdom does not cascade stylesheets, so the test matches each rule's
 * selector against every text element and checks the dark rule comes later and is at least as specific, which is
 * what makes it win where it matches.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Graphviz } from '@hpcc-js/wasm-graphviz';

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../styles.css'), 'utf8');

/** The `.ac-graphviz` rules in source order: selector and the fill it sets. */
const rules = [...css.matchAll(/(\.ac-graphviz[^{]*)\{([^}]*)\}/g)].map((m) => ({
  selector: m[1]!.trim(),
  fill: /(?:^|;)\s*fill:\s*([^;]+);/.exec(m[2]!)?.[1]?.trim(),
}));
const textRules = rules.filter((r) => r.fill !== undefined && /\btext\b[^,]*$/.test(r.selector));
const fgRule = textRules.find((r) => r.fill === 'var(--color-fg)')!;
const darkRule = textRules.find((r) => r.fill === 'black')!;

const SOURCE = `digraph {
  label="Title";
  subgraph cluster_plain { label="Plain cluster"; a }
  subgraph cluster_filled { label="Filled cluster"; style=filled; fillcolor=lightgrey; d }
  a -> b [label="edge label"];
  c [label="filled node", style=filled];
  e [label="filled box", shape=box, style=filled, fillcolor=yellow];
}`;

let host: HTMLElement;
const textOf = (label: string): Element => {
  const el = [...host.querySelectorAll('svg text')].find((t) => t.textContent === label);
  if (!el) throw new Error(`no text "${label}" in the Graphviz output`);
  return el;
};

beforeAll(async () => {
  const graphviz = await Graphviz.load();
  host = document.createElement('div');
  host.className = 'ac-graphviz';
  host.innerHTML = graphviz.dot(SOURCE);
  document.body.append(host);
});

describe('Graphviz text colours from the scheme', () => {
  it('has the two text rules, the dark one later and at least as specific', () => {
    expect(fgRule).toBeDefined();
    expect(darkRule).toBeDefined();
    expect(rules.indexOf(darkRule)).toBeGreaterThan(rules.indexOf(fgRule));
    // The dark selector is the primary one with a group condition between its two ends, so its specificity is
    // at least the primary one's; being later, it wins wherever it matches.
    const [head, tail] = fgRule.selector.split(/\s+(?=text)/);
    expect(darkRule.selector.startsWith(head!)).toBe(true);
    expect(darkRule.selector.endsWith(tail!)).toBe(true);
    expect(darkRule.selector.length).toBeGreaterThan(fgRule.selector.length);
  });

  it.each(['Title', 'edge label', 'Plain cluster', 'a', 'b'])(
    '"%s" takes the primary text colour',
    (label) => {
      const el = textOf(label);
      expect(el.matches(fgRule.selector)).toBe(true);
      expect(el.matches(darkRule.selector)).toBe(false);
    },
  );

  it.each(['Filled cluster', 'filled node', 'filled box'])(
    '"%s" keeps Graphviz black on its fill',
    (label) => {
      const el = textOf(label);
      expect(el.matches(darkRule.selector)).toBe(true);
    },
  );
});
