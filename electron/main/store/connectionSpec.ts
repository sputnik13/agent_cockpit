/**
 * Two connection specs name the same connection when their stored forms (JSON, so an absent and an undefined field
 * are one, and an absent spec reads as null) have the same fields and values, in any key order. The one comparison
 * behind a project edit ("did the connection change?") and a host address edit ("is the stored spec still the one the
 * user saw?").
 */
export function sameConnectionSpec(a: unknown, b: unknown): boolean {
  const canonical = (v: unknown): string =>
    JSON.stringify(v ?? null, (_k, val: unknown) =>
      val && typeof val === 'object' && !Array.isArray(val)
        ? Object.fromEntries(Object.entries(val as Record<string, unknown>).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)))
        : val,
    );
  return canonical(a) === canonical(b);
}
