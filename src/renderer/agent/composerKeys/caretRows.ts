/**
 * Whether the caret is on the first or last VISUAL row of the message box (a long line wraps): Up recalls an earlier
 * message only from the top row, so Up inside a wrapped draft still moves up a row. Measured with a hidden mirror of
 * the box (same width, font and wrapping): the top of a marker at the caret against one at the start or the end.
 *
 * Without layout (jsdom) every top is 0, so the caret always counts as on both rows; the logical-line rule
 * (`onFirstLine`, `onLastLine`) still applies before this is asked.
 */

const COPIED = [
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'fontVariant',
  'letterSpacing',
  'wordSpacing',
  'lineHeight',
  'textTransform',
  'textIndent',
  'tabSize',
  'whiteSpace',
  'wordBreak',
  'overflowWrap',
] as const;

function markerTop(el: HTMLTextAreaElement, offset: number): number {
  const style = window.getComputedStyle(el);
  const mirror = document.createElement('div');
  for (const prop of COPIED)
    (mirror.style as unknown as Record<string, string>)[prop] = style[prop];
  mirror.style.position = 'absolute';
  mirror.style.visibility = 'hidden';
  mirror.style.top = '0';
  mirror.style.left = '-99999px';
  mirror.style.whiteSpace = 'pre-wrap';
  mirror.style.overflowWrap = style.overflowWrap || 'break-word';
  mirror.style.height = 'auto';
  mirror.style.overflow = 'hidden';
  // The text wraps in the box's client width: at its height cap the box shows a vertical scrollbar (it takes width
  // outside macOS), which the computed width includes and a mirror without one would not. So the mirror is as wide as
  // the box's client area plus its borders, in border-box sizing.
  const border = (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.borderRightWidth) || 0);
  mirror.style.boxSizing = 'border-box';
  mirror.style.width = `${el.clientWidth + border}px`;
  mirror.textContent = el.value.slice(0, offset);
  const marker = document.createElement('span');
  // A zero-width space keeps an empty line's marker on its own row.
  marker.textContent = el.value.slice(offset) || '\u200b';
  mirror.appendChild(marker);
  document.body.appendChild(mirror);
  try {
    return marker.offsetTop;
  } finally {
    mirror.remove();
  }
}

/** The caret (the start of the selection) is on the box's first visual row. */
export function caretOnTopRow(el: HTMLTextAreaElement): boolean {
  return markerTop(el, el.selectionStart) <= markerTop(el, 0);
}

/** The caret (the end of the selection) is on the box's last visual row. */
export function caretOnBottomRow(el: HTMLTextAreaElement): boolean {
  return markerTop(el, el.selectionEnd) >= markerTop(el, el.value.length);
}
