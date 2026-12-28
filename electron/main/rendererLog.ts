/**
 * Renderer entries joining the main log (docs/design/ui-ux-revamp.md, "Logs
 * redesign": "Entries from the main window are sent to the main process and join
 * the same stream").
 *
 * A renderer is not trusted with the log: main stamps the time and the
 * `renderer` source, bounds every part, keeps only primitive named fields,
 * redacts what looks like a secret, and rate-limits each sending window so a
 * render loop cannot flood the buffer or the file. Entries over the limit are
 * dropped and counted; the next accepted entry is preceded by one warning that
 * says how many were dropped.
 */
import { isLogLevel, readLogScope, type LogEntry, type LogFields, type LogScope } from '@shared/logs';

export const MAX_MESSAGE_CHARS = 2000;
export const MAX_CONTEXT_CHARS = 64;
export const MAX_SCOPE_CHARS = 200;
export const MAX_FIELDS = 20;
export const MAX_FIELD_CHARS = 500;
/** Burst a sender may log at once, and the steady rate after it. */
export const RENDERER_LOG_BURST = 50;
export const RENDERER_LOG_PER_SECOND = 10;

const EVENT_RE = /^[a-z][a-z0-9._-]{0,79}$/i;
const FIELD_KEY_RE = /^[A-Za-z][\w.-]{0,39}$/;
/**
 * Well-known all-capitals names that run `pass` into a service word (`DBPASS`, `PGPASS`): a list, not a pattern, so
 * `BYPASS` and `COMPASS` stay words.
 */
const RUN_TOGETHER_PASS = '(?:DB|PG|MYSQL|REDIS|SMTP|LDAP|FTP|SSH|MONGO)PASS';
/**
 * A field whose name says it holds a credential keeps its name, never its value
 * (`author`, `authority`, `passes`, `bypass` or `compass` are not credentials).
 */
const SECRET_KEY_RE =
  /pass(?:word|phrase|wd)|pwd|secret|token|api[-_]?key|auth(?!or(?!i[sz]ation))|cookie|credential|private[-_]?key|session[-_]?id/i;
/** `pass` as the whole name or its last word: `pass`, `db_pass`, `DB-PASS`, `dbPass` (case matters for the camel boundary). */
const PASS_KEY_RE = new RegExp(`(?:^|[_.-])[Pp][Aa][Ss][Ss]$|[a-z0-9]P(?:ass|ASS)$|${RUN_TOGETHER_PASS}$`);
const isSecretKey = (k: string): boolean => SECRET_KEY_RE.test(k) || PASS_KEY_RE.test(k);
const REDACTED = '[redacted]';
/**
 * Text is cut to this multiple of its cap before it is redacted, so redaction
 * never runs over an unbounded string; the final cut to the cap comes after.
 */
const PRE_CLIP_FACTOR = 2;
/** At most this many keys of a payload's `fields` are looked at (valid or not). */
const MAX_FIELD_KEYS_EXAMINED = MAX_FIELDS * 4;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Redact `text` after cutting it near `max`, then cut it to `max`. */
function clean(text: string, max: number): string {
  return clip(redactSecrets(text.slice(0, max * PRE_CLIP_FACTOR)), max);
}

/*
 * The patterns below stay linear in the input: a match may only start where a
 * lookbehind says a word, a flag or a URL scheme starts (so no match restarts
 * inside a run of the same characters), the repetitions a match can backtrack
 * into are bounded ({0,40}, {1,8}, {0,31}), and a quoted value is one pass to its
 * closing quote or the end of the line (its alternatives start with different
 * characters, so it never backtracks).
 */
/** Where a name may start: not inside a word, a flag or a dotted name. */
const NAME_START = String.raw`(?<![A-Za-z0-9_.-])`;
/** A prefix before a secret word (`GITHUB_`, `client_`, `DJANGO_`, `x-`). */
const PREFIX = String.raw`[A-Za-z0-9_.-]{0,40}?`;
/** Names whose value is a credential, as the last word of the name. */
const SECRET_WORD = String.raw`(?:pass(?:word|phrase|wd)(?:[-_]?hash)?|pwd|secret(?:[-_]?key(?:[-_]?base)?)?|token|api[-_]?key|access[-_]?key|private[-_]?key|credentials?|session[-_]?id)`;
/**
 * `pass` as the last word of a name: after a separator (`DB_PASS`, `smtp-pass`),
 * after a camel boundary (`dbPass`), or alone (`pass`). Matched case-sensitively,
 * so `bypass` and `compass` are words, not names ending in `pass`.
 */
const PASS_NAME = String.raw`(?:${RUN_TOGETHER_PASS}|[A-Za-z0-9_.-]{0,40}?[_.-][Pp][Aa][Ss][Ss]|[A-Za-z0-9_.-]{0,40}?[a-z0-9]P(?:ass|ASS)|[Pp][Aa][Ss][Ss])`;
/** `=` or `:`, with a little space either side. */
const SEP = String.raw`(\s{0,8}[=:]\s{0,8})`;
/**
 * A known auth scheme word before a credential (`token=Bearer abc`): the word is
 * kept and the credential after it redacted.
 */
const SCHEME = String.raw`((?:basic|bearer|token|digest|negotiate|ntlm|api-?key)\s{1,8})?`;
/**
 * The schemes an Authorization header may start with. Only these are kept; any
 * other first word is taken as the start of the credential.
 */
const AUTH_SCHEME = String.raw`((?:basic|bearer|digest|negotiate|ntlm|token|api-?key|aws4-hmac-sha256|hoba|mutual|scram-sha-1|scram-sha-256|vapid|dpop|gnap|privatetoken)\s{1,8})?`;
/** A quoted value to its closing quote (escapes kept inside), or to the end of the line when it has none. */
const QUOTED = String.raw`"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?`;
/** An unquoted value: a run up to a space or separator (brackets included, so `[abc]` and `a[b` go whole). */
const BARE = String.raw`[^\s,;&"'}]+`;
/** `name=value`, `name: value`, `"name":"value"` (the name optionally quoted). */
const KEY_VALUE_RE = new RegExp(
  String.raw`${NAME_START}(["']?)(${PREFIX}${SECRET_WORD})(["']?)${SEP}${SCHEME}(${QUOTED}|${BARE})`,
  'gi',
);
/** `DB_PASS=…`, `dbPass: …`, `pass=…` (a bare `pass` only with `=` or a quoted name, so `pass: 12 fail: 0` stays). */
const PASS_VALUE_RE = new RegExp(String.raw`${NAME_START}(["']?)(${PASS_NAME})(["']?)${SEP}(${QUOTED}|${BARE})`, 'g');
/** A command-line flag: `--password hunter2`, `--api-key=x`, `-token x`, `--token Bearer x`. */
const FLAG_RE = new RegExp(
  String.raw`${NAME_START}(--?${PREFIX}${SECRET_WORD})(\s{1,8}|=)${SCHEME}(${QUOTED}|${BARE})`,
  'gi',
);
/** `--pass hunter2`, `--db-pass=x` (not `--bypass` or `--compass`). */
const PASS_FLAG_RE = new RegExp(
  String.raw`${NAME_START}(--?(?:[A-Za-z0-9_.-]{0,40}?[_.-])?[Pp][Aa][Ss][Ss])(\s{1,8}|=)(${QUOTED}|${BARE})`,
  'g',
);
/**
 * A header in a log line, in its three forms, each redacted to its own end:
 * a quoted value (`{"Authorization":"Bearer abc"}`, `Cookie: 'a=1'`); header text
 * inside quotes (`-H "Authorization: Bearer abc"`), to the closing quote (escapes
 * kept inside); a bare header (`Authorization: Digest username="ana", …`), to the
 * end of the line, quotes included. A header with nothing after it is left alone.
 * `scheme` is a capture group of the scheme words kept before the credential (`()`
 * for none). All three share the groups (quote, name, quote, separator, scheme,
 * value).
 */
function headerPatterns(name: string, scheme: string): RegExp[] {
  const n = String.raw`(${PREFIX}${name})`;
  return [
    // The name quoted on both sides or neither, so `"Authorization: " tail` is not a quoted value.
    new RegExp(String.raw`${NAME_START}(?:(["'])|(?<!["']))${n}(\1)${SEP}()(${QUOTED})`, 'gi'),
    new RegExp(String.raw`${NAME_START}(["'])${n}()${SEP}${scheme}(?!\s)((?:(?!\1)[^\n\\]|\\.)+)`, 'gi'),
    new RegExp(String.raw`(?<![A-Za-z0-9_.\-"'])()${n}()${SEP}${scheme}(?!\s)([^\n]+)`, 'gi'),
  ];
}
/**
 * An Authorization header: the credential is everything after it (see
 * headerPatterns). A leading known scheme (`Basic`, `Bearer`, `AWS4-HMAC-SHA256`,
 * ...) is kept; any other first word is redacted with the rest.
 */
const AUTH_PATTERNS = headerPatterns('authori[sz]ation', AUTH_SCHEME);
/** A Cookie or Set-Cookie header: every pair after it (see headerPatterns). */
const COOKIE_PATTERNS = headerPatterns('cookie', '()');
/** A Bearer value; kept only when it reads as prose (letters only and shorter than BEARER_MIN_LETTERS). */
const BEARER_RE = /(?<![A-Za-z0-9])(bearer)(\s{1,8})([A-Za-z0-9._~+/=-]+)/gi;
const BEARER_MIN_LETTERS = 16;
/**
 * Well-known token shapes on their own: GitHub, GitLab, Anthropic and OpenAI
 * keys, AWS access key ids, Slack tokens, and JWTs (`eyJ….eyJ….sig`).
 */
const BARE_TOKEN_RE =
  /(?<![A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9]{20,1024}|github_pat_[A-Za-z0-9_]{20,1024}|glpat-[A-Za-z0-9_-]{20,1024}|sk-ant-[A-Za-z0-9_-]{20,1024}|sk-[A-Za-z0-9_-]{20,1024}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,1024}|eyJ[A-Za-z0-9_-]{5,4096}\.eyJ[A-Za-z0-9_-]{5,4096}\.[A-Za-z0-9_-]{0,4096})/g;
/** The userinfo of a URL (`user:pw@`, or a token alone `ghp_x@`); the scheme starts only at a word start. */
const URL_USERINFO_RE = /(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/)[^\s/@]{1,512}@/g;
/** The armor lines of a PEM private key (`RSA`, `EC`, `OPENSSH`, `ENCRYPTED`, PGP `… BLOCK`). */
const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END_RE = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/y;

/**
 * Replace the body of every PEM private key with REDACTED, keeping its armor
 * lines; a key with no END line (cut, or pasted partly) is redacted to the end of
 * the text. One forward scan: each END candidate is looked at once.
 */
function redactPrivateKeys(text: string): string {
  if (!text.includes('-----BEGIN ')) return text;
  let out = '';
  let last = 0;
  PEM_BEGIN_RE.lastIndex = 0;
  for (let begin = PEM_BEGIN_RE.exec(text); begin; begin = PEM_BEGIN_RE.exec(text)) {
    const bodyStart = begin.index + begin[0].length;
    let end = text.length;
    let endLine = '';
    for (let i = text.indexOf('-----END ', bodyStart); i !== -1; i = text.indexOf('-----END ', i + 1)) {
      PEM_END_RE.lastIndex = i;
      const m = PEM_END_RE.exec(text);
      if (m) {
        end = i + m[0].length;
        endLine = m[0];
        break;
      }
    }
    out += `${text.slice(last, bodyStart)}${REDACTED}${endLine}`;
    last = end;
    PEM_BEGIN_RE.lastIndex = end;
  }
  return out + text.slice(last);
}

const redactValue = (value: string): string => {
  const q = value[0];
  return q === '"' || q === "'" ? `${q}${REDACTED}${value.length > 1 && value.endsWith(q) ? q : ''}` : REDACTED;
};
const alreadyRedacted = (value: string): boolean => value.startsWith(REDACTED);

/**
 * Replace values that look like credentials in free text: PEM private keys,
 * `password=…`, `GITHUB_TOKEN=…`, `DB_PASS=…`, `"client_secret":"…"`, an
 * Authorization header (a known scheme word kept), a Cookie header,
 * `--password …`, a Bearer token, well-known token shapes, and the userinfo of a
 * URL. A known scheme word before a value (`token=Bearer abc`) is kept and the
 * credential after it redacted. URL userinfo goes before the names, so a URL whose
 * user is a token name (`https://x-access-token:…@host/path`) keeps its host and
 * path. Linear in the length of `text` (see the patterns above).
 */
export function redactSecrets(text: string): string {
  const keyValue = (m: string, q1: string | undefined, name: string, q2: string, sep: string, scheme: string | undefined, value: string) =>
    alreadyRedacted(value) ? m : `${q1 ?? ''}${name}${q2}${sep}${scheme ?? ''}${redactValue(value)}`;
  let out = redactPrivateKeys(text).replace(URL_USERINFO_RE, `$1${REDACTED}@`);
  for (const re of [...AUTH_PATTERNS, ...COOKIE_PATTERNS]) out = out.replace(re, keyValue);
  return out
    .replace(KEY_VALUE_RE, keyValue)
    .replace(PASS_VALUE_RE, (m, q1: string, name: string, q2: string, sep: string, value: string) =>
      // A bare `pass:` is a test count (`pass: 12 fail: 0`); `pass=` or `"pass":` is a name.
      name.length === 4 && !q1 && !sep.includes('=') ? m : keyValue(m, q1, name, q2, sep, undefined, value),
    )
    .replace(FLAG_RE, (m, flag: string, sep: string, scheme: string | undefined, value: string) =>
      alreadyRedacted(value) ? m : `${flag}${sep}${scheme ?? ''}${redactValue(value)}`,
    )
    .replace(PASS_FLAG_RE, (m, flag: string, sep: string, value: string) =>
      alreadyRedacted(value) ? m : `${flag}${sep}${redactValue(value)}`,
    )
    .replace(BEARER_RE, (m, word: string, space: string, token: string) =>
      /[0-9._~+/=-]/.test(token) || token.length >= BEARER_MIN_LETTERS ? `${word}${space}${REDACTED}` : m,
    )
    .replace(BARE_TOKEN_RE, REDACTED);
}

/** The scope's known parts only (the shared reader), each text part cleaned and cut like the rest of the entry. */
function readScope(v: unknown): LogScope | undefined {
  return readLogScope(v, (value) => clean(value, MAX_SCOPE_CHARS));
}

function readFields(v: unknown): LogFields | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: LogFields = {};
  const obj = v as Record<string, unknown>;
  let n = 0;
  let examined = 0;
  // A bounded walk: a payload with a huge `fields` object costs at most MAX_FIELD_KEYS_EXAMINED keys.
  for (const k in obj) {
    if (n >= MAX_FIELDS || examined >= MAX_FIELD_KEYS_EXAMINED) break;
    if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
    examined++;
    const value = obj[k];
    if (!FIELD_KEY_RE.test(k)) continue;
    let kept: LogFields[string] | undefined;
    if (value === null || typeof value === 'boolean') kept = value;
    else if (typeof value === 'number' && Number.isFinite(value)) kept = value;
    else if (typeof value === 'string') kept = clean(value, MAX_FIELD_CHARS);
    if (kept === undefined) continue;
    out[k] = isSecretKey(k) && kept !== null ? REDACTED : kept;
    n++;
  }
  return n > 0 ? out : undefined;
}

/** Cheap check that a payload can be an entry (a level and a message with text), before any work on it. */
function looksLikeEntry(raw: unknown): raw is Record<string, unknown> & { message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (!isLogLevel(r['level'])) return false;
  const message = r['message'];
  // Only the part that would be kept is looked at.
  return typeof message === 'string' && /\S/.test(message.slice(0, MAX_MESSAGE_CHARS * PRE_CLIP_FACTOR));
}

/** The entry a renderer's payload describes, or null when it is not one. */
export function rendererEntry(raw: unknown, now: Date = new Date()): LogEntry | null {
  if (!looksLikeEntry(raw)) return null;
  const r = raw;
  const entry: LogEntry = {
    ts: now.toISOString(),
    level: r['level'] as LogEntry['level'],
    message: clean(r.message, MAX_MESSAGE_CHARS),
    source: 'renderer',
  };
  if (typeof r['context'] === 'string' && r['context']) entry.context = clean(r['context'], MAX_CONTEXT_CHARS);
  if (typeof r['event'] === 'string' && EVENT_RE.test(r['event'])) entry.event = r['event'];
  const scope = readScope(r['scope']);
  if (scope) entry.scope = scope;
  const fields = readFields(r['fields']);
  if (fields) entry.fields = fields;
  return entry;
}

/** A token bucket: `burst` at once, refilled at `perSecond`. */
export function createRateLimiter(burst: number, perSecond: number): (nowMs: number) => boolean {
  let tokens = burst;
  let last: number | null = null;
  return (nowMs) => {
    // A clock that steps back refills nothing (and never drains the bucket).
    if (last !== null) tokens = Math.min(burst, tokens + (Math.max(0, nowMs - last) / 1000) * perSecond);
    last = nowMs;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}

/**
 * Accepts renderer entries into `record`, one limiter per sender. Returns the
 * function the IPC handler calls with the sender id and the raw payload.
 */
export function createRendererLogIntake(
  record: (entry: LogEntry) => void,
  opts: { burst?: number; perSecond?: number; now?: () => number } = {},
): { accept: (senderId: number, raw: unknown) => void; forget: (senderId: number) => void } {
  const burst = opts.burst ?? RENDERER_LOG_BURST;
  const perSecond = opts.perSecond ?? RENDERER_LOG_PER_SECOND;
  const now = opts.now ?? (() => Date.now());
  const senders = new Map<number, { allow: (nowMs: number) => boolean; dropped: number }>();
  return {
    accept: (senderId, raw) => {
      // The limiter is consulted before any work on the payload (a malformed one spends nothing).
      if (!looksLikeEntry(raw)) return;
      let s = senders.get(senderId);
      if (!s) {
        s = { allow: createRateLimiter(burst, perSecond), dropped: 0 };
        senders.set(senderId, s);
      }
      const t = now();
      if (!s.allow(t)) {
        s.dropped++;
        return;
      }
      const entry = rendererEntry(raw, new Date(t));
      if (!entry) return;
      if (s.dropped > 0) {
        record({
          ts: entry.ts,
          level: 'warn',
          source: 'renderer',
          event: 'renderer.log.dropped',
          message: `Dropped ${s.dropped} renderer ${s.dropped === 1 ? 'entry' : 'entries'}: more than ${perSecond} a second`,
          fields: { dropped: s.dropped },
        });
        s.dropped = 0;
      }
      record(entry);
    },
    forget: (senderId) => {
      senders.delete(senderId);
    },
  };
}
