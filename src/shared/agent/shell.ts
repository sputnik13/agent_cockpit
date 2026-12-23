/**
 * The shell escape: a `!command` the user typed in the agent pane's message box, run by the session's harness as a
 * shell command of the user's own (Codex `thread/shellCommand`, Pi `bash`), outside any turn of the model and outside
 * the session's sandbox or tool level (docs/design/agent-pane-controls.md "Shell escape").
 *
 * This file is the one definition of what a command may be (checked in the pane, again in main and again by the
 * host's `parseCommand`) and of how its output is made plain text for the transcript (both adapters).
 */
import { AGENT_TEXT_LIMIT, clipAgentText } from './types';

/** Longest command text taken. */
export const SHELL_COMMAND_LIMIT = 4096;

/**
 * How long a command may run before the harness is told to stop it (Codex `timeoutMs`; Pi has no limit of its own, so
 * the adapter sends `abort_bash` then). One hour, Codex's own default.
 */
export const SHELL_TIMEOUT_MS = 60 * 60_000;

/**
 * What a typed `!command` is: `!!command` keeps the output out of the conversation (Pi only, as Pi's own `!!`), a
 * single `!` puts it in (the model reads it with the next message). Null: the text is not a shell escape.
 */
export interface ShellEscape {
  command: string;
  excludeFromContext: boolean;
}

/**
 * Why a command text is refused, or the command (trimmed). One line only (a line break, LF, CR, U+2028/2029 or U+0085,
 * is refused rather than run as a second command), no control character but a tab, no invisible format character
 * (bidi controls, zero-width characters, tags, BOM) or other default-ignorable code point, and no space character
 * but U+0020: what the confirm shows must be exactly what runs.
 */
export function checkShellCommand(text: unknown): { command: string } | { refused: string } {
  if (typeof text !== 'string') return { refused: 'Type a command after !' };
  const command = text.trim();
  if (!command) return { refused: 'Type a command after !' };
  if (command.length > SHELL_COMMAND_LIMIT) return { refused: `A shell command is at most ${SHELL_COMMAND_LIMIT} characters` };
  if (/[\n\r\u0085\u2028\u2029]/.test(command)) return { refused: 'A shell command is one line: join the commands with ; or &&' };
  // eslint-disable-next-line no-control-regex -- the control characters are exactly what is refused
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(command)) return { refused: 'The command holds a control character: retype it' };
  // Format characters, and every default-ignorable code point (variation selectors, Hangul fillers, the soft hyphen).
  if (/[\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(command)) {
    return { refused: 'The command holds an invisible formatting character: retype it' };
  }
  // A space other than U+0020 (no-break, the U+2000 to U+200A widths, U+205F, U+3000): the shell reads it as part
  // of a word, so it looks like a space and is not one.
  if (/(?:(?! )\p{Zs})/u.test(command)) return { refused: 'The command holds a space character other than a plain space: retype it' };
  return { command };
}

/** The shell escape a message-box text stands for, or null when it does not start with `!`. */
export function parseShellEscape(text: string): ({ ok: true } & ShellEscape) | { ok: false; refused: string } | null {
  const t = text.trim();
  if (!t.startsWith('!')) return null;
  const excludeFromContext = t.startsWith('!!');
  const checked = checkShellCommand(t.slice(excludeFromContext ? 2 : 1));
  if ('refused' in checked) return { ok: false, refused: checked.refused };
  return { ok: true, command: checked.command, excludeFromContext };
}

/** An unterminated escape string longer than this, or holding a line break, is marked where it was removed. */
const UNTERMINATED_MARK_FROM = 64;

/**
 * An OSC, DCS, PM, APC or SOS string is removed whole. One that never ends (no BEL or ST) runs to the next ESC or the
 * end, so output a command printed after it would vanish unseen: where that removed more than a short tail (a stream
 * chunk cut inside a title), the row says so.
 */
function unterminated(seq: string): string {
  if (seq.endsWith('\u0007') || seq.endsWith('\u001b\\')) return '';
  return seq.length > UNTERMINATED_MARK_FROM || /[\n\r]/.test(seq) ? `[${seq.length} characters of an unterminated terminal escape removed]` : '';
}

/** How many raw characters are read per character kept: room for the escapes a coloured output carries. */
const OUTPUT_ROOM = 4;

/**
 * A command's output as plain text for the transcript: terminal escapes (CSI, OSC, other ESC sequences, C1 controls)
 * removed, CRLF and a lone CR as a line break, every other control character but a tab and every invisible format
 * character removed, at most {@link AGENT_TEXT_LIMIT} characters (with the note {@link clipAgentText} adds). Only a
 * bounded prefix is cleaned, so a huge output costs no more than a long one. A chunk cut inside an escape leaves at
 * most its printable tail, never an escape.
 */
export function shellOutputText(raw: string): string {
  const room = AGENT_TEXT_LIMIT * OUTPUT_ROOM;
  const cut = raw.length > room;
  const source = cut ? raw.slice(0, room).replace(/[\uD800-\uDBFF]$/, '') : raw;
  /* eslint-disable no-control-regex -- the escapes and control characters are exactly what is removed */
  const text = source
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, unterminated)
    .replace(/\u001b[P^_X][^\u001b]*(?:\u001b\\)?/g, unterminated)
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]?/g, '')
    .replace(/\u009b[0-?]*[ -/]*[@-~]?/g, '')
    .replace(/\u001b[ -/]*[0-~]?/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
    .replace(/\p{Cf}/gu, '');
  /* eslint-enable no-control-regex */
  if (!cut) return clipAgentText(text);
  return clipAgentText(text.length > AGENT_TEXT_LIMIT ? text : `${text}\n… (the rest of the output is not shown)`);
}

/** The transcript row's title for a shell command the user ran: the command as typed, after its `!` or `!!`. */
export const shellItemTitle = (command: string, excludeFromContext = false): string =>
  `${excludeFromContext ? '!!' : '!'} ${command}`.slice(0, 200);

/** What the row's input says besides the command: where it ran, and whether the model reads the output. */
export function shellItemInput(command: string, cwd: string, inContext: boolean): string {
  return clipAgentText(
    `${command}\n(in ${cwd}; your own command, run without a sandbox; ${inContext ? 'the model reads the output with your next message' : 'the output is kept out of the conversation'})`,
  );
}
