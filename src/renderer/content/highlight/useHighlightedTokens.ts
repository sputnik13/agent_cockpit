import { useEffect, useState } from 'react';
import { tokenizeLines, type TokenLine } from './highlighter';
import type { LangId } from './languages';

/**
 * Progressive-enhancement hook: returns `plain` synchronously so first paint is
 * the readable plain text, then resolves Shiki tokens asynchronously and flips
 * to `ready`. Re-runs when content or language changes (token colours are the
 * scheme's CSS variables, so a scheme change needs no new run). Any tokenize
 * failure stays `plain` (the caller renders unhighlighted text).
 */
export type HighlightState =
  | { state: 'plain' }
  | { state: 'ready'; lines: TokenLine[]; fg: string; bg: string };

export function useHighlightedTokens(
  content: string,
  lang: LangId | null,
): HighlightState {
  const [result, setResult] = useState<HighlightState>({ state: 'plain' });

  useEffect(() => {
    if (lang === null) {
      setResult({ state: 'plain' });
      return;
    }
    let active = true;
    setResult({ state: 'plain' });
    void tokenizeLines(content, lang)
      .then((r) => {
        if (active) setResult({ state: 'ready', lines: r.lines, fg: r.fg, bg: r.bg });
      })
      .catch(() => {
        if (active) setResult({ state: 'plain' });
      });
    return () => {
      active = false;
    };
  }, [content, lang]);

  return result;
}
