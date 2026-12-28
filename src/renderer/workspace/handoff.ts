/**
 * Hand-offs between the two kinds of tab (docs/design/unified-tabs.md "Hand-offs"):
 * an agent's command typed into a terminal tab, and a terminal selection attached to an agent
 * tab's composer.
 *
 * This module is the seam. The agent view (an approval card) and the terminal views (a context menu,
 * a chord) never touch each other's internals: the mounted unified workspace registers a
 * {@link HandoffHost} for its project (the same shape as `unifiedTabNav`) and both sides talk to it.
 * With no host (the workspace is not mounted) the callers report "unavailable" and change nothing.
 *
 * The text rules live here so the UI pre-check and the host's send-time re-check cannot disagree:
 * a command is typed only when it is ONE line of printable text (an earlier line of a multi-line
 * command would be executed by the shell), and an attached selection is size-capped with a visible note.
 */
import { create } from 'zustand';
import type { HarnessId } from '@shared/agent/types';

/** A live terminal tab as the choosers list it. */
export interface HandoffTerminalTab {
  /** The unified strip's tab id. */
  id: string;
  label: string;
  active: boolean;
}

/** An agent tab that can take a draft (a session that has started; a pending tab has no composer yet). */
export interface HandoffAgentTab {
  agentId: string;
  label: string;
  harness: HarnessId | null;
}

export type HandoffFailure = 'tab-gone' | 'unavailable' | 'refused' | 'failed';
export type HandoffResult = { ok: true } | { ok: false; reason: HandoffFailure; message: string };

/** Where a hand-off comes from: the agent whose command it is. */
export interface HandoffSource {
  agentId: string;
}

export interface HandoffHost {
  /**
   * The live terminal tabs a command of `source` may be typed into, in strip order: the terminal tabs on the SAME
   * HOST as that agent (a path in its command means nothing on any other host). With no source, the tabs on the
   * project folder's host. A rule about hosts: which host the project folder is on never decides. A tab whose host
   * is not connected and loaded is not listed, and a source that nothing places on a host (its tab and its record
   * are gone) lists nothing: never the project folder's host in its place.
   */
  terminalTabs(source?: HandoffSource): HandoffTerminalTab[];
  /**
   * Said in the chooser when the project has terminal tabs that are not listed because they run on a host other
   * than the source's: names the host the listed tabs are on. Null when every terminal tab is on that host.
   */
  terminalHostNote(source?: HandoffSource): string | null;
  /** Agent tabs that can take a draft, in strip order. */
  agentTabs(): HandoffAgentTab[];
  /** The terminal tab a selection is being taken from (the active one), for the quote's header. */
  activeTerminalLabel(): string | null;
  /**
   * The working directory of an agent tab's session (a live session's, else the one its tab was opened
   * with); null when unknown.
   */
  agentDirectory(agentId: string): string | null;
  /** New agent sessions can be started (a local project with a directory). */
  canStartAgent(): boolean;
  /**
   * Type `text` (already checked by {@link checkCommandForTyping}) at the prompt of a terminal tab's active
   * pane, then select and focus that tab. A tab on a host other than `source`'s is refused, whatever the chooser
   * listed. `'new'` opens a terminal first, on `source`'s host and in its working directory when that is known
   * (on the project folder's host: else the launching tab's). Never sends a newline.
   */
  typeInTerminal(
    target: { tabId: string } | 'new',
    text: string,
    source?: HandoffSource,
  ): Promise<HandoffResult>;
  /**
   * Append `block` to an agent tab's composer draft (never sends it), then activate the tab and focus its
   * composer. `{ newHarness }` opens a new session through the pending/consent flow and attaches to it.
   */
  attachToAgent(target: { agentId: string } | { newHarness: HarnessId }, block: string): Promise<HandoffResult>;
  /** Called whenever the lists above may have changed. Returns an unsubscribe. */
  subscribe(listener: () => void): () => void;
}

const hosts = new Map<string, HandoffHost>();

export function registerHandoffHost(projectId: string, host: HandoffHost): () => void {
  hosts.set(projectId, host);
  return () => {
    if (hosts.get(projectId) === host) hosts.delete(projectId);
  };
}

export const handoffHost = (projectId: string | null | undefined): HandoffHost | null =>
  (projectId ? hosts.get(projectId) : undefined) ?? null;

export const NO_HOST_MESSAGE = 'The terminal and agent tabs are not available right now.';

// --- Command into a terminal ---------------------------------------------------------------------

/** A command longer than this is not typed (a tty line, and a shell's line editor, are not made for it). */
export const MAX_TYPED_COMMAND_CHARS = 4096;

export const MULTILINE_MESSAGE =
  'This command has more than one line. Typing it would run every line but the last as soon as it arrives, so it is not typed. Approve it in the agent, or copy it and paste it yourself.';

export type CommandCheck = { ok: true; text: string } | { ok: false; message: string };

// C0 controls (including ESC, which could end a bracketed paste early, and tab, which a shell completes),
// DEL, and the C1 controls.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const LINE_BREAK = /[\n\r\u2028\u2029\u0085]/;
// Unicode format characters (bidi overrides and isolates, zero-width characters, tag characters, the BOM):
// invisible, so what is shown for approval need not be what is typed. Also every default-ignorable code point
// (variation selectors, Hangul fillers, the soft hyphen, ...), which a terminal draws as nothing either.
const FORMAT_CHAR = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const FORMAT_CHARS = /\p{Cf}/gu;
// A space character other than the plain space (no-break, the U+2000 to U+200A widths, the ideographic space):
// a shell reads it as part of a word, so what looks like two arguments is one.
const ODD_SPACE = /(?:(?! )\p{Zs})/u;

/** What may be typed at a prompt: one line of printable text, with no newline of any kind. */
export function checkCommandForTyping(raw: string | undefined | null): CommandCheck {
  // One trailing line break is the command's own terminator, not a second line.
  const text = (raw ?? '').replace(/(\r\n|\n|\r)$/, '');
  if (text.trim() === '') return { ok: false, message: 'This approval has no command text to type.' };
  if (LINE_BREAK.test(text)) return { ok: false, message: MULTILINE_MESSAGE };
  if (CONTROL.test(text)) {
    return { ok: false, message: 'This command contains control characters, so it is not typed into a terminal.' };
  }
  if (FORMAT_CHAR.test(text)) {
    return {
      ok: false,
      message:
        'This command contains invisible formatting characters (such as zero-width or text-direction marks), so it is not typed into a terminal.',
    };
  }
  if (ODD_SPACE.test(text)) {
    return { ok: false, message: 'This command contains a space character other than a plain space, so it is not typed into a terminal.' };
  }
  if (text.length > MAX_TYPED_COMMAND_CHARS) {
    return { ok: false, message: `This command is longer than ${MAX_TYPED_COMMAND_CHARS} characters, so it is not typed.` };
  }
  return { ok: true, text };
}

// --- Terminal selection into a composer ----------------------------------------------------------

/** The most characters of one selection attached to a draft; the rest is cut with a visible note. */
export const MAX_ATTACHED_SELECTION_CHARS = 16_000;

export const EMPTY_SELECTION_MESSAGE = 'Select some terminal text first; nothing is selected.';

export type QuoteResult =
  | { ok: true; block: string; truncated: boolean; total: number; kept: number }
  | { ok: false; message: string };

/** The terminal tab's name as it appears in the quote's header: one short line, no quote marks. */
function headerLabel(label: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = label.replace(FORMAT_CHARS, '').replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').replace(/"/g, "'").trim();
  return flat.length > 60 ? `${flat.slice(0, 59)}…` : flat || 'terminal';
}

/**
 * Terminal text made safe to quote: LF line breaks, no control characters but tab, no invisible format
 * characters (a bidi override could make the quote read differently from what the agent receives), no
 * trailing padding.
 */
function cleanSelection(raw: string): string {
  return (
    raw
      .replace(/\r\n?/g, '\n')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
      .replace(FORMAT_CHARS, '')
      .split('\n')
      .map((line) => line.replace(/[ \t]+$/, ''))
      .join('\n')
      .replace(/^\n+/, '')
      .replace(/\n+$/, '')
  );
}

/**
 * The selected terminal text as a fenced quote under a header that names its source tab. A selection of
 * only whitespace is refused. Past {@link MAX_ATTACHED_SELECTION_CHARS} the START is kept and the header
 * says how much was cut. The fence is longer than any backtick run inside, so the text cannot close it.
 */
export function formatQuotedSelection(raw: string, sourceLabel: string): QuoteResult {
  const clean = cleanSelection(raw);
  if (clean.trim() === '') return { ok: false, message: EMPTY_SELECTION_MESSAGE };
  const total = clean.length;
  let kept = clean;
  let truncated = false;
  if (total > MAX_ATTACHED_SELECTION_CHARS) {
    let end = MAX_ATTACHED_SELECTION_CHARS;
    // Never split a surrogate pair.
    const last = clean.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    kept = clean.slice(0, end);
    truncated = true;
  }
  const longestTicks = Math.max(0, ...(kept.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longestTicks + 1));
  const note = truncated
    ? ` (cut: the first ${kept.length.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} characters)`
    : '';
  return {
    ok: true,
    block: `Terminal output from "${headerLabel(sourceLabel)}"${note}:\n${fence}\n${kept}\n${fence}\n\n`,
    truncated,
    total,
    kept: kept.length,
  };
}

// --- "Ask an agent": the open chooser's request --------------------------------------------------

export interface AskAgentRequest {
  /** Bumps on every request so a repeated identical request still remounts the chooser. */
  seq: number;
  projectId: string;
  /** The selection as it was when requested (the dialog takes focus, which can drop the selection). */
  text: string;
  sourceLabel: string;
}

interface AskAgentState {
  request: AskAgentRequest | null;
  open: (projectId: string, text: string, sourceLabel: string) => void;
  close: () => void;
}

let askSeq = 0;
export const useAskAgentStore = create<AskAgentState>((set) => ({
  request: null,
  open: (projectId, text, sourceLabel) => set({ request: { seq: ++askSeq, projectId, text, sourceLabel } }),
  close: () => set({ request: null }),
}));

/**
 * A terminal asks to hand its selection to an agent (context menu or chord). Returns false, opening
 * nothing, when the selection is blank or the project's workspace is not mounted.
 */
export function requestAskAgent(projectId: string, selection: string): boolean {
  const host = handoffHost(projectId);
  if (!host || selection.trim() === '') return false;
  useAskAgentStore.getState().open(projectId, selection, host.activeTerminalLabel() ?? 'terminal');
  return true;
}
