/**
 * MCP elicitations, the same for every harness (docs/design/agent-pane-controls.md "MCP sign-in and input"):
 *
 *  - a FORM becomes a question card: each field of the server's flat schema is one question, and the answers are
 *    checked against the schema here before anything goes back (a refused answer leaves the request waiting);
 *  - a URL request becomes an approval card whose checked address (`link`: the full address, its host, a punycode
 *    flag) the card draws apart from, and above, the server's own text; "Open in browser" opens that address in the
 *    system browser (never in the app) and only then answers `accept`;
 *  - everything the server says is untrusted text: hidden and control characters are removed and it is bounded.
 *
 * Where the full address is: the adapter's pending request, the approval event's `link` (main's in-memory event log
 * and the renderer's view, for the card), and the harness's own output, which on a broker is also in the helper's
 * in-memory frame ring for reattaching views. The cockpit never writes it to a log line, a notice, an error, a file or
 * a stored record; a notice or error shows an origin at most.
 */
import type { AgentPageLink, AgentQuestion } from '@shared/agent/types';

/** Bounds of what a server's form may show. */
export const ELICIT_MESSAGE_LIMIT = 2000;
export const ELICIT_LABEL_LIMIT = 120;
export const ELICIT_DESCRIPTION_LIMIT = 500;
export const ELICIT_FIELDS_LIMIT = 20;
export const ELICIT_OPTIONS_LIMIT = 50;
/** Longest text answer sent back. */
export const ELICIT_ANSWER_LIMIT = 4000;
/** Longest address a URL request may give. */
export const ELICIT_URL_LIMIT = 8192;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
/**
 * Every Unicode format character (bidi controls, zero-width characters, word joiners, tags, BOM, soft hyphen), a lone
 * surrogate, and the letters that draw as nothing (Hangul fillers, the braille blank, the Mongolian vowel separator).
 */
const FORMAT = /[\p{Cf}\p{Cs}\u115f\u1160\u180e\u2800\u3164\uffa0]/gu;

/** `s` cut to at most `limit` UTF-16 units with an ellipsis, never between the two halves of a character. */
export function clipText(s: string, limit: number): string {
  if (s.length <= limit) return s;
  let cut = Math.max(0, limit - 1);
  const last = s.charCodeAt(cut - 1);
  if (cut > 0 && last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return `${s.slice(0, cut)}…`;
}

/**
 * A server's text as plain text: control and format characters removed (a tab becomes a space; a line break is kept
 * only when `lines`), runs of spaces collapsed, trimmed and clipped to `limit` characters with an ellipsis.
 */
export function cleanServerText(v: unknown, limit: number, lines = false): string {
  if (typeof v !== 'string') return '';
  let s = v.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(CONTROL, '').replace(FORMAT, '');
  s = lines ? s.replace(/[ ]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n') : s.replace(/\s+/g, ' ');
  return clipText(s.trim(), limit);
}

interface FieldBase {
  key: string;
  label: string;
  description: string;
  required: boolean;
  hint: string;
}
export type FormField = FieldBase &
  (
    | { kind: 'string'; minLength?: number; maxLength?: number; format?: 'email' | 'uri' | 'date' | 'date-time' }
    | { kind: 'number' | 'integer'; minimum?: number; maximum?: number }
    | { kind: 'boolean' }
    | { kind: 'choice'; values: { value: string; label: string }[] }
    | { kind: 'multi'; values: { value: string; label: string }[]; minItems?: number; maxItems?: number }
  );

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const count = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : typeof v === 'bigint' && v >= 0n ? Number(v) : undefined;
const finite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const FORMATS = new Set(['email', 'uri', 'date', 'date-time']);
const FORMAT_HINT: Record<string, string> = {
  email: 'an e-mail address',
  uri: 'a web address',
  date: 'a date, YYYY-MM-DD',
  'date-time': 'a date and time, ISO 8601',
};
const YES = 'Yes';
const NO = 'No';

/** The choices of an enum: plain values (labelled by `enumNames` when given), or `const`/`title` pairs. Null: not one. */
function choicesOf(p: Obj): { value: string; label: string }[] | null {
  let raw: { value: unknown; label: unknown }[] | null = null;
  if (Array.isArray(p['enum'])) {
    const names = Array.isArray(p['enumNames']) ? p['enumNames'] : [];
    raw = p['enum'].map((value, i) => ({ value, label: names[i] ?? value }));
  } else if (Array.isArray(p['oneOf']) || Array.isArray(p['anyOf'])) {
    raw = ((p['oneOf'] ?? p['anyOf']) as unknown[]).map((o) => (isObj(o) ? { value: o['const'], label: o['title'] ?? o['const'] } : { value: null, label: null }));
  }
  if (!raw || raw.length === 0 || raw.length > ELICIT_OPTIONS_LIMIT) return null;
  const out: { value: string; label: string }[] = [];
  const labels = new Set<string>();
  const values = new Set<string>();
  for (const r of raw) {
    if (typeof r.value !== 'string' || values.has(r.value)) return null;
    values.add(r.value);
    let label = cleanServerText(r.label, ELICIT_LABEL_LIMIT) || cleanServerText(r.value, ELICIT_LABEL_LIMIT);
    // Two choices that read the same are told apart by their value; two that still read the same cannot be offered.
    if (labels.has(label)) label = cleanServerText(`${label} (${r.value})`, ELICIT_LABEL_LIMIT);
    if (!label || labels.has(label)) return null;
    labels.add(label);
    out.push({ value: r.value, label });
  }
  return out;
}

/**
 * The fields of a server's form schema (MCP `requestedSchema`: an object of flat string, number, integer, boolean,
 * enum and multi-select properties). Null when the schema is anything else, or larger than the card shows: such a
 * request is offered for Decline only.
 */
export function parseElicitationForm(schema: unknown): FormField[] | null {
  if (!isObj(schema) || (schema['type'] !== undefined && schema['type'] !== 'object') || !isObj(schema['properties'])) return null;
  const entries = Object.entries(schema['properties']);
  if (entries.length === 0 || entries.length > ELICIT_FIELDS_LIMIT) return null;
  const required = new Set(Array.isArray(schema['required']) ? schema['required'].filter((k): k is string => typeof k === 'string') : []);
  const fields: FormField[] = [];
  for (const [key, p] of entries) {
    // `__proto__` would not survive as a key of the answer (an assignment sets the prototype instead): refused.
    if (!isObj(p) || key.length === 0 || key.length > 200 || key === '__proto__') return null;
    const label = cleanServerText(p['title'], ELICIT_LABEL_LIMIT) || cleanServerText(key, ELICIT_LABEL_LIMIT);
    if (!label) return null;
    const base = { key, label, description: cleanServerText(p['description'], ELICIT_DESCRIPTION_LIMIT, true), required: required.has(key) };
    const dflt = p['default'];
    const defaultHint = (shown: unknown): string => {
      const text = Array.isArray(shown) ? shown.filter((x) => typeof x === 'string').join(', ') : typeof shown === 'boolean' ? (shown ? YES : NO) : shown;
      const clean = cleanServerText(typeof text === 'number' ? String(text) : text, ELICIT_LABEL_LIMIT);
      return clean ? `default ${clean}` : '';
    };
    const type = p['type'];
    if (type === 'string') {
      const values = p['enum'] !== undefined || p['oneOf'] !== undefined || p['anyOf'] !== undefined ? choicesOf(p) : undefined;
      if (values === null) return null;
      if (values) {
        const shown = values.find((v) => v.value === dflt)?.label;
        fields.push({ ...base, kind: 'choice', values, hint: shown ? defaultHint(shown) : '' });
        continue;
      }
      const format = typeof p['format'] === 'string' && FORMATS.has(p['format']) ? (p['format'] as 'email' | 'uri' | 'date' | 'date-time') : undefined;
      const minLength = count(p['minLength']);
      const maxLength = count(p['maxLength']);
      const hints = [format ? FORMAT_HINT[format] : '', minLength ? `at least ${minLength} characters` : '', maxLength !== undefined ? `at most ${maxLength} characters` : '', defaultHint(dflt)];
      fields.push({
        ...base,
        kind: 'string',
        ...(minLength !== undefined ? { minLength } : {}),
        ...(maxLength !== undefined ? { maxLength } : {}),
        ...(format ? { format } : {}),
        hint: hints.filter(Boolean).join('; '),
      });
    } else if (type === 'number' || type === 'integer') {
      const minimum = finite(p['minimum']);
      const maximum = finite(p['maximum']);
      const range =
        minimum !== undefined && maximum !== undefined
          ? `from ${minimum} to ${maximum}`
          : minimum !== undefined
            ? `at least ${minimum}`
            : maximum !== undefined
              ? `at most ${maximum}`
              : '';
      const hints = [type === 'integer' ? `a whole number${range ? ` ${range}` : ''}` : `a number${range ? ` ${range}` : ''}`, defaultHint(dflt)];
      fields.push({
        ...base,
        kind: type,
        ...(minimum !== undefined ? { minimum } : {}),
        ...(maximum !== undefined ? { maximum } : {}),
        hint: hints.filter(Boolean).join('; '),
      });
    } else if (type === 'boolean') {
      fields.push({ ...base, kind: 'boolean', hint: defaultHint(dflt) });
    } else if (type === 'array' && isObj(p['items'])) {
      const values = choicesOf(p['items']);
      if (!values) return null;
      const minItems = count(p['minItems']);
      const maxItems = count(p['maxItems']);
      const labels = Array.isArray(dflt) ? values.filter((v) => dflt.includes(v.value)).map((v) => v.label) : [];
      const hints = [minItems ? `choose at least ${minItems}` : '', maxItems !== undefined ? `choose at most ${maxItems}` : '', labels.length ? defaultHint(labels) : ''];
      fields.push({
        ...base,
        kind: 'multi',
        values,
        ...(minItems !== undefined ? { minItems } : {}),
        ...(maxItems !== undefined ? { maxItems } : {}),
        hint: hints.filter(Boolean).join('; '),
      });
    } else {
      return null;
    }
  }
  return fields;
}

/** The question card's questions for a form: one per field, nothing pre-selected, optional fields may stay empty. */
export function formQuestions(fields: readonly FormField[]): AgentQuestion[] {
  return fields.map((f, i) => {
    const text = [f.description || (f.hint ? '' : f.label), f.hint ? `(${f.hint})` : ''].filter(Boolean).join(' ');
    const q: AgentQuestion = {
      id: `f${i}`,
      header: f.label,
      text: text || f.label,
      multiSelect: f.kind === 'multi',
      isOther: f.kind === 'string' || f.kind === 'number' || f.kind === 'integer',
      isSecret: false,
      ...(f.required ? {} : { optional: true }),
    };
    if (f.kind === 'boolean') q.options = [{ label: YES, description: '' }, { label: NO, description: '' }];
    else if (f.kind === 'choice' || f.kind === 'multi') q.options = f.values.map((v) => ({ label: v.label, description: '' }));
    return q;
  });
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function validDate(s: string): boolean {
  const [y, m, d] = s.slice(0, 10).split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

function checkFormat(format: string, v: string): boolean {
  switch (format) {
    case 'email':
      return EMAIL.test(v);
    case 'uri':
      try {
        return /^[a-z][a-z0-9+.-]*:$/i.test(new URL(v).protocol);
      } catch {
        return false;
      }
    case 'date':
      return DATE.test(v) && validDate(v);
    case 'date-time':
      return DATE_TIME.test(v) && validDate(v) && !Number.isNaN(Date.parse(v));
    default:
      return true;
  }
}

/**
 * The form's content from the card's answers (by question id), checked against the schema. Throws with a sentence
 * naming the field when an answer does not fit; the request then stays waiting. An optional field left empty is left
 * out, so the server applies its own default.
 */
export function formContent(fields: readonly FormField[], answers: Record<string, string[]>): Record<string, string | number | boolean | string[]> {
  const content: Record<string, string | number | boolean | string[]> = {};
  fields.forEach((f, i) => {
    const given = (answers[`f${i}`] ?? []).map((a) => (typeof a === 'string' ? a.trim() : '')).filter(Boolean);
    const named = `"${f.label}"`;
    if (given.length === 0) {
      if (f.required) throw new Error(`${named} needs an answer`);
      return;
    }
    if (f.kind !== 'multi' && given.length > 1) throw new Error(`${named} takes one answer`);
    const v = given[0]!;
    switch (f.kind) {
      case 'string':
        if (v.length > ELICIT_ANSWER_LIMIT) throw new Error(`${named} is too long`);
        if (f.minLength !== undefined && v.length < f.minLength) throw new Error(`${named} needs at least ${f.minLength} characters`);
        if (f.maxLength !== undefined && v.length > f.maxLength) throw new Error(`${named} takes at most ${f.maxLength} characters`);
        if (f.format && !checkFormat(f.format, v)) throw new Error(`${named} must be ${FORMAT_HINT[f.format]}`);
        content[f.key] = v;
        return;
      case 'number':
      case 'integer': {
        const n = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(v) ? Number(v) : Number.NaN;
        if (!Number.isFinite(n)) throw new Error(`${named} must be a number`);
        if (f.kind === 'integer' && !Number.isInteger(n)) throw new Error(`${named} must be a whole number`);
        if (f.minimum !== undefined && n < f.minimum) throw new Error(`${named} must be at least ${f.minimum}`);
        if (f.maximum !== undefined && n > f.maximum) throw new Error(`${named} must be at most ${f.maximum}`);
        content[f.key] = n;
        return;
      }
      case 'boolean':
        if (v !== YES && v !== NO) throw new Error(`${named} is Yes or No`);
        content[f.key] = v === YES;
        return;
      case 'choice': {
        const hit = f.values.find((c) => c.label === v);
        if (!hit) throw new Error(`${named}: not one of the choices`);
        content[f.key] = hit.value;
        return;
      }
      case 'multi': {
        const picked: string[] = [];
        for (const label of given) {
          const hit = f.values.find((c) => c.label === label);
          if (!hit) throw new Error(`${named}: not one of the choices`);
          if (!picked.includes(hit.value)) picked.push(hit.value);
        }
        if (f.minItems !== undefined && picked.length < f.minItems) throw new Error(`${named}: choose at least ${f.minItems}`);
        if (f.maxItems !== undefined && picked.length > f.maxItems) throw new Error(`${named}: choose at most ${f.maxItems}`);
        content[f.key] = picked;
        return;
      }
    }
  });
  return content;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * An address a server asks to have opened: `https:`, or `http:` to a loopback host only when `loopback` (a session on
 * this computer, where a local sign-in listens: a remote session's loopback is not this computer's); no user name or
 * password in it; bounded. The parsed form is all printable ASCII (a non-ASCII host is in its punycode form, flagged).
 */
export function checkExternalUrl(raw: unknown, opts: { loopback: boolean }): AgentPageLink | { error: string } {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > ELICIT_URL_LIMIT) return { error: 'the server gave no usable address' };
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { error: 'the server gave no usable address' };
  }
  if (!(u.protocol === 'https:' || (opts.loopback && u.protocol === 'http:' && LOOPBACK.has(u.hostname)))) {
    return { error: 'only an https address is opened' };
  }
  if (u.username || u.password) return { error: 'an address with a user name or password in it is not opened' };
  if (u.href.length > ELICIT_URL_LIMIT || !/^[\x21-\x7e]+$/.test(u.href)) return { error: 'the server gave no usable address' };
  const punycode = u.hostname.split('.').some((label) => label.startsWith('xn--'));
  return { url: u.href, origin: u.origin, host: u.hostname, punycode };
}

/** A text that may hold addresses (a server's error), each cut to its origin so no path, query or token is shown. */
export function withoutUrlDetails(text: string): string {
  return text.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (m) => {
    try {
      return new URL(m).origin;
    } catch {
      return '[address]';
    }
  });
}

/** Opens an address in the system browser. Injected into the adapters so a test opens nothing. */
export type OpenUrl = (url: string) => Promise<void>;

/** Main's opener: Electron's `shell.openExternal`, which hands the address to the system and never loads it in the app. */
export const openUrlExternally: OpenUrl = async (url) => {
  const { shell } = await import('electron');
  await shell.openExternal(url);
};

/**
 * The approval card for a URL request: the title names the server, `detail` is only the server's own (cleaned) text,
 * and `link` is the checked address, which the card draws apart from and above that text, so nothing the server
 * writes can stand in for it or push it out of view.
 */
export function urlRequestCard(server: string, message: unknown, link: AgentPageLink): { title: string; detail: string; link: AgentPageLink } {
  const name = cleanServerText(server, ELICIT_LABEL_LIMIT) || 'an MCP server';
  return {
    title: `MCP server "${name}" asks you to open a page in your browser`,
    detail: cleanServerText(message, ELICIT_MESSAGE_LIMIT, true),
    link,
  };
}

/** The question card's heading and text for a form request. */
export function formRequestCard(server: string, message: unknown): { title: string; detail: string } {
  const name = cleanServerText(server, ELICIT_LABEL_LIMIT) || 'an MCP server';
  return { title: `MCP server "${name}" asks`, detail: cleanServerText(message, ELICIT_MESSAGE_LIMIT, true) };
}

/** The choices of a URL request's card. */
export const URL_CHOICES = [
  { id: 'open', label: 'Open in browser', scope: 'once' as const },
  { id: 'decline', label: 'Decline', scope: 'deny' as const },
];
