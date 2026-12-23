/**
 * Which effort level a session picker shows as in use, and how it is labelled (docs/design/agent-pane-controls.md
 * "Effort in use"). There is no "Default" choice: the picker always names a concrete level.
 *
 * Order of truth: a level chosen in this session; the level the harness's own configuration names (the adapter
 * makes the session run it); what the harness reports it runs; the model's declared default. A level the harness
 * reports applying differently is shown as `<level> (applied: <value>)`; a level it runs that the model does not
 * list is named as it is, with no choice checked. When nothing says, a level is still selected (`medium` when
 * offered, else the middle one) and labelled `(not reported)`, so it never reads as a fact.
 */
export interface LevelShown {
  current: string;
  label: string;
}

export function effortShown(
  levels: readonly string[],
  sources: {
    chosen: string | null;
    configured: string | null;
    /** What the harness reports it runs with, verbatim (may be a level it does not offer, e.g. a capped one). */
    reported: string | null;
    modelDefault?: string | null;
    /**
     * A session that keeps what it runs (a view attached to a session already running, or a resumed Codex thread):
     * what runs wins over the configuration, which is not applied to it.
     */
    reattached?: boolean;
  },
): LevelShown {
  const offered = (v: string | null | undefined): string | null => (v && levels.includes(v) ? v : null);
  const chosen = offered(sources.chosen);
  const configured = offered(sources.configured);
  const reported = offered(sources.reported);
  const applied = sources.reported;
  // A session that keeps what it runs (reattached, or a resumed Codex thread) never runs the configuration over a
  // level it reports, even one the model does not list: that level is named below rather than the configured one.
  const keeps = sources.reattached ? (reported ?? (applied ? null : configured)) : (configured ?? reported);
  const target = chosen ?? keeps ?? (sources.reattached && applied ? null : offered(sources.modelDefault));
  if (target) return { current: target, label: applied && applied !== target ? `${target} (applied: ${applied})` : target };
  // It runs a level the model does not list (a capped or renamed one): name it, with no listed choice checked.
  if (applied) return { current: applied, label: applied };
  const guess = levels.includes('medium') ? 'medium' : levels[Math.floor((levels.length - 1) / 2)]!;
  return { current: guess, label: `${guess} (not reported)` };
}
