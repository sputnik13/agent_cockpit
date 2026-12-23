import { useCallback } from 'react';
import DOMPurify from 'dompurify';
import { DEFAULT_SCHEME_ID, SCHEMES, schemeRecord } from '@shared/schemes';
import { useSchemeId, useSchemeKey } from '../settings/useSchemeId';
import { DiagramFrame } from './DiagramFrame';
import { mermaidThemeVariables } from './diagramTheme';

interface MermaidFrameProps {
  source: string;
}

// Lazy-load the bundled mermaid (a large dep) only when a diagram is shown.
// Loading from a CDN is impossible under the app CSP (script-src 'self'); the
// bundled copy is same-origin and works offline.
let mermaidPromise: Promise<typeof import('mermaid').default> | null = null;
function loadMermaid(): Promise<typeof import('mermaid').default> {
  if (!mermaidPromise)
    mermaidPromise = import('mermaid').then(async (m) => {
      const mermaid = m.default;
      // Register the ELK layout engine and use it by default: it produces
      // markedly cleaner routing with fewer edge crossings than the built-in
      // dagre layout for flowcharts and state diagrams (the diagram types where
      // layout matters). Dynamically imported alongside mermaid, so it adds no
      // eager bundle cost. Non-graph diagram types (sequence/gantt/pie) ignore
      // the layout setting; a diagram can override per-file via frontmatter
      // (`config: { layout: dagre }`).
      const elk = (await import('@mermaid-js/layout-elk')).default;
      mermaid.registerLayoutLoaders(elk);
      return mermaid;
    });
  return mermaidPromise;
}

let idSeq = 0;

/**
 * Renders a mermaid diagram from untrusted Markdown. mermaid runs with
 * securityLevel 'strict' and SVG-only labels; its SVG output is sanitized with
 * DOMPurify before insertion. The zoom/pan/Source chrome lives in
 * {@link DiagramFrame}, shared with the graphviz renderer. Its colours come from
 * the scheme in force ({@link mermaidThemeVariables}); a scheme change renders it
 * again.
 */
export function MermaidFrame({ source }: MermaidFrameProps): JSX.Element {
  const schemeId = useSchemeId();
  // Changes when a user scheme's file is read again with other colours (its id stays); the record is then new too.
  const schemeKey = useSchemeKey();
  const scheme = schemeRecord(schemeId) ?? SCHEMES[DEFAULT_SCHEME_ID];
  const render = useCallback(async (): Promise<string> => {
    const mermaid = await loadMermaid();
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      layout: 'elk',
      theme: 'base',
      themeVariables: mermaidThemeVariables(scheme),
      // Native SVG <text> labels (not HTML <foreignObject>), which the
      // DOMPurify SVG profile preserves — otherwise shapes have no text.
      htmlLabels: false,
      flowchart: { htmlLabels: false },
    });
    const renderId = `mmd-${++idSeq}`;
    try {
      const { svg } = await mermaid.render(renderId, source);
      return DOMPurify.sanitize(svg, {
        USE_PROFILES: { svg: true, svgFilters: true },
        ADD_TAGS: ['style'],
      });
    } finally {
      // mermaid appends a temporary measuring element (`#d<id>`) to
      // document.body to render into; on a PARSE error it injects its
      // "Syntax error in text" diagram there and throws BEFORE removing it,
      // leaking an orphan below the app root that makes the whole frame
      // scrollable. Always remove it (success or failure).
      document.getElementById(`d${renderId}`)?.remove();
      document.getElementById(renderId)?.remove();
    }
  }, [source, scheme]);

  return (
    <DiagramFrame label="Mermaid" source={source} render={render} renderKey={`${source}\n${schemeKey}`} />
  );
}
