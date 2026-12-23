/**
 * Washes (a selected row, a badge fill, a diff line) are mixed from a role colour
 * token rather than written as fixed translucent values, so they follow the theme
 * (docs/design/ui-ux-revamp.md, Foundations). For inline styles; class names use
 * Tailwind's `bg-<role>/<percent>` form, which compiles to the same mix.
 */
export type WashRole = 'accent' | 'added' | 'removed' | 'warn';

export function roleWash(role: WashRole, percent: number): string {
  return `color-mix(in srgb, var(--color-${role}) ${percent}%, transparent)`;
}

/**
 * The added/removed line wash in the diff view; styles.contrast.test.ts checks text and code colours on it. 12%
 * (was 15%) so every scheme's code colours reach 4.5:1 on a changed line, as the scheme records are measured.
 */
export const DIFF_LINE_WASH_PERCENT = 12;
