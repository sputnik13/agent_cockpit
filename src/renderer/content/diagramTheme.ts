import type { SchemeRecord } from '@shared/schemes';

/**
 * Mermaid's theme for a scheme (docs/design/ui-ux-revamp.md, "Colour schemes"): its `base` theme with variables
 * from the record. Mermaid derives further shades from these values itself, so they must be colour values, not CSS
 * variables; a scheme change therefore renders the diagram again. Nodes are drawn on the raised surface with the
 * primary text and the control border, lines in the secondary text colour, notes and clusters on the panel
 * surfaces, so each pair is one the contrast check already measures.
 */
export function mermaidThemeVariables(scheme: SchemeRecord): Record<string, string | boolean> {
  const { ui } = scheme;
  return {
    darkMode: scheme.kind === 'dark',
    background: ui.panel,
    primaryColor: ui.elev,
    primaryTextColor: ui.fg,
    primaryBorderColor: ui.controlEdge,
    secondaryColor: ui.panel2,
    secondaryTextColor: ui.fg,
    secondaryBorderColor: ui.edgeStrong,
    tertiaryColor: ui.panel,
    tertiaryTextColor: ui.fg,
    tertiaryBorderColor: ui.edgeStrong,
    mainBkg: ui.elev,
    nodeBorder: ui.controlEdge,
    nodeTextColor: ui.fg,
    textColor: ui.fg,
    titleColor: ui.fgStrong,
    lineColor: ui.dim,
    clusterBkg: ui.panel2,
    clusterBorder: ui.edgeStrong,
    edgeLabelBackground: ui.panel,
    noteBkgColor: ui.panel2,
    noteTextColor: ui.fg,
    noteBorderColor: ui.edgeStrong,
    actorBkg: ui.elev,
    actorBorder: ui.controlEdge,
    actorTextColor: ui.fg,
    actorLineColor: ui.dim,
    signalColor: ui.fg,
    signalTextColor: ui.fg,
    labelBoxBkgColor: ui.elev,
    labelBoxBorderColor: ui.controlEdge,
    labelTextColor: ui.fg,
    loopTextColor: ui.fg,
    errorBkgColor: ui.panel2,
    errorTextColor: ui.removed,
  };
}
