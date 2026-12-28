import { describe, expect, it } from 'vitest';
import type { LogEntry } from '@shared/logs';
import {
  createRateLimiter,
  createRendererLogIntake,
  MAX_FIELDS,
  MAX_MESSAGE_CHARS,
  redactSecrets,
  rendererEntry,
} from './rendererLog';

const NOW = new Date('2026-12-19T10:00:00.000Z');

describe('rendererEntry', () => {
  it('stamps the time and the renderer source itself', () => {
    const e = rendererEntry(
      { level: 'error', message: 'Could not read changes', context: 'changes', source: 'connection', ts: 'old', event: 'changes.read.failed', scope: { project: 'p1', projectName: 'api' } },
      NOW,
    );
    expect(e).toEqual({
      ts: NOW.toISOString(),
      level: 'error',
      message: 'Could not read changes',
      source: 'renderer',
      context: 'changes',
      event: 'changes.read.failed',
      scope: { project: 'p1', projectName: 'api' },
    });
  });

  it('refuses what is not an entry', () => {
    expect(rendererEntry(null, NOW)).toBeNull();
    expect(rendererEntry({ level: 'loud', message: 'x' }, NOW)).toBeNull();
    expect(rendererEntry({ level: 'info' }, NOW)).toBeNull();
    expect(rendererEntry({ level: 'info', message: '   ' }, NOW)).toBeNull();
  });

  it('bounds the message, the fields and their values', () => {
    const fields: Record<string, unknown> = {};
    for (let i = 0; i < MAX_FIELDS + 5; i++) fields[`f${i}`] = 'v'.repeat(1000);
    fields['nested'] = { a: 1 };
    fields['bad key!'] = 1;
    const e = rendererEntry({ level: 'info', message: 'm'.repeat(10_000), fields, event: 'not an event' }, NOW)!;
    expect(e.message.length).toBe(MAX_MESSAGE_CHARS);
    expect(Object.keys(e.fields!)).toHaveLength(MAX_FIELDS);
    expect(e.fields!['f0']).toHaveLength(500);
    expect(e.fields!['nested']).toBeUndefined();
    expect(e.event).toBeUndefined();
  });

  it('never keeps what looks like a secret', () => {
    const e = rendererEntry(
      {
        level: 'warn',
        message: 'retry with password=hunter2 and Authorization: Bearer abc.def via https://dev:pw@host/x',
        fields: { token: 'abc', apiKey: 'k', path: '/home/u/.ssh/config', count: 3, author: 'ana', bypass: 'on' },
      },
      NOW,
    )!;
    expect(e.message).not.toMatch(/hunter2|abc\.def|dev:pw/);
    expect(e.message).toContain('password=[redacted]');
    expect(e.fields).toEqual({
      token: '[redacted]',
      apiKey: '[redacted]',
      path: '/home/u/.ssh/config',
      count: 3,
      author: 'ana',
      bypass: 'on',
    });
  });

  it('redacts a field named pass or auth as the last word, not a word that only contains it', () => {
    const fields = {
      pass: 'a',
      dbPass: 'b',
      db_pass: 'c',
      SMTP_PASS: 'd',
      basicAuth: 'e',
      proxy_auth: 'f',
      authCode: 'g',
      Authorization: 'Basic dXNlcjpwdw==',
      proxyAuthorization: 'h',
      'x-authorization': 'i',
      author: 'ana',
      authority: 'host-b',
      bypass: 'on',
      compass: 'north',
      passes: 3,
    };
    const e = rendererEntry({ level: 'info', message: 'm', fields }, NOW)!;
    expect(e.fields).toEqual({
      pass: '[redacted]',
      dbPass: '[redacted]',
      db_pass: '[redacted]',
      SMTP_PASS: '[redacted]',
      basicAuth: '[redacted]',
      proxy_auth: '[redacted]',
      authCode: '[redacted]',
      Authorization: '[redacted]',
      proxyAuthorization: '[redacted]',
      'x-authorization': '[redacted]',
      author: 'ana',
      authority: 'host-b',
      bypass: 'on',
      compass: 'north',
      passes: 3,
    });
  });

  it('redacts the scope and the context too', () => {
    const e = rendererEntry(
      { level: 'info', message: 'm', context: 'token=abc', scope: { host: 'https://ana:pw@host-b', session: 'cookie: sid=1' } },
      NOW,
    )!;
    expect(e.context).toBe('token=[redacted]');
    expect(e.scope).toEqual({ host: 'https://[redacted]@host-b', session: 'cookie: [redacted]' });
  });

  it('keeps the host and window keys (package 15), bounded, and drops a window kind it does not know', () => {
    const e = rendererEntry(
      {
        level: 'error',
        message: 'm',
        scope: { hostId: 'h1', hostName: 'x'.repeat(10_000), window: 'w', windowKind: 'terminal', windowName: 'build' },
      },
      NOW,
    )!;
    expect(e.scope?.hostId).toBe('h1');
    expect(e.scope?.windowKind).toBe('terminal');
    expect(e.scope?.windowName).toBe('build');
    expect((e.scope?.hostName ?? '').length).toBeLessThan(10_000);
    const odd = rendererEntry({ level: 'info', message: 'm', scope: { window: 'w', windowKind: 'shell', hostId: 7 } as never }, NOW)!;
    expect(odd.scope).toEqual({ window: 'w' });
    const proto = rendererEntry({ level: 'info', message: 'm', scope: JSON.parse('{"__proto__":{"hostId":"x"}}') }, NOW)!;
    expect(proto.scope?.hostId).toBeUndefined();
  });

  it('a huge adversarial payload is cut before it is redacted', () => {
    const started = performance.now();
    const e = rendererEntry(
      {
        level: 'error',
        message: 'a.'.repeat(5_000_000),
        context: 'a://'.repeat(1_000_000),
        scope: { host: 'a.'.repeat(1_000_000) },
        fields: { f: 'a.'.repeat(1_000_000) },
      },
      NOW,
    )!;
    expect(performance.now() - started).toBeLessThan(1000);
    expect(e.message.length).toBe(MAX_MESSAGE_CHARS);
  });
});

describe('redactSecrets gaps', () => {
  it('redacts the all-capitals service pass names', () => {
    expect(redactSecrets('DBPASS=abc PGPASS: def')).toBe('DBPASS=[redacted] PGPASS: [redacted]');
  });
  it('keeps redacting the token after a scheme word when the closing quote follows the separator', () => {
    // A pattern for this shape once treated the scheme word as the credential and let the token through.
    expect(redactSecrets('"Authorization: "Bearer abc123opaque')).toBe('"Authorization: "Bearer [redacted]');
  });
  it('still redacts a header value that merely starts with the word header', () => {
    expect(redactSecrets('Authorization: headerSECRET')).toBe('Authorization: [redacted]');
  });
  it('redacts the all-capitals pass fields and keeps bypass', () => {
    const e = rendererEntry({ level: 'info', message: 'm', fields: { DBPASS: 'x', bypass: 'on' } }, NOW)!;
    expect(e.fields).toEqual({ DBPASS: '[redacted]', bypass: 'on' });
  });
});

describe('redactSecrets', () => {
  it('leaves ordinary text alone', () => {
    for (const text of [
      'Download failed for src/token.ts: ENOENT',
      'password reset failed for ana',
      'basic auth refused by host-b',
      'connect https://host-b:22/path ok',
      'mux session=$3 windows=4',
      'pass: 12 fail: 0',
      'bypass=1 compass=north',
      'Bearer of bad news',
      'Bearer abcdefghijkl',
      'tokens: 3 used',
      'passes=3 compass: north',
      'ran tool --bypass cache --compass north',
      'Authorization header missing',
      'see -----BEGIN CERTIFICATE----- in the bundle',
      'sent -H "Authorization: " with no value, then retried',
      'Authorization:   ',
      'BYPASS=1 COMPASS=north',
    ]) {
      expect(redactSecrets(text)).toBe(text);
    }
  });

  it.each([
    ['access_token=abc123', 'access_token=[redacted]'],
    ['GITHUB_TOKEN=ghp_abc123', 'GITHUB_TOKEN=[redacted]'],
    ['client_secret=s3cr3t', 'client_secret=[redacted]'],
    ['db_password=hunter2', 'db_password=[redacted]'],
    ['AWS_SECRET_ACCESS_KEY=wJalrXUt', 'AWS_SECRET_ACCESS_KEY=[redacted]'],
    ['{"password":"hunter2","user":"ana"}', '{"password":"[redacted]","user":"ana"}'],
    ["{'api_key': 'k-123'}", "{'api_key': '[redacted]'}"],
    ['Authorization: Basic YW5hOmh1bnRlcjI=', 'Authorization: Basic [redacted]'],
    ['authorization=Bearer abc.def', 'authorization=Bearer [redacted]'],
    ['Bearer abc.def.ghi', 'Bearer [redacted]'],
    ['Cookie: _ga=1; sessionid=SECRET; theme=dark', 'Cookie: [redacted]'],
    ['set-cookie: sid=xyz; Path=/', 'set-cookie: [redacted]'],
    ['{"Cookie": "a=1; b=2", "n": 1}', '{"Cookie": "[redacted]", "n": 1}'],
    ['Authorization: ApiKey abc123secret', 'Authorization: ApiKey [redacted]'],
    ['Authorization: abc123secret', 'Authorization: [redacted]'],
    ['{"Authorization":"Bearer abc"}', '{"Authorization":"[redacted]"}'],
    ['SECRET_KEY=abc', 'SECRET_KEY=[redacted]'],
    ['DJANGO_SECRET_KEY=abc', 'DJANGO_SECRET_KEY=[redacted]'],
    ['secret_key_base: abc', 'secret_key_base: [redacted]'],
    ['password_hash=$2b$10$abc', 'password_hash=[redacted]'],
    ['pwd=hunter2', 'pwd=[redacted]'],
    ['sessionid=abc123', 'sessionid=[redacted]'],
    ['password=[abc] next', 'password=[redacted] next'],
    ['password=a[b tail', 'password=[redacted] tail'],
    ['{"password":"a\\"b","user":"ana"}', '{"password":"[redacted]","user":"ana"}'],
    ['password="abc def', 'password="[redacted]'],
    ['{"private_key":"-----BEGIN KEY-----\\nMIIE', '{"private_key":"[redacted]'],
    ['key ghp_' + 'a'.repeat(36) + ' used', 'key [redacted] used'],
    ['key sk-ant-api03-' + 'b'.repeat(40) + ' used', 'key [redacted] used'],
    ['key AKIAIOSFODNN7EXAMPLE used', 'key [redacted] used'],
    ['clone https://x-access-token:ghs_abc@github.com/o/r', 'clone https://[redacted]@github.com/o/r'],
    ['ran tool --password hunter2 now', 'ran tool --password [redacted] now'],
    ['ran tool --api-key=k-123 now', 'ran tool --api-key=[redacted] now'],
    ['fetch https://dev:pw@host/x', 'fetch https://[redacted]@host/x'],
    ['fetch https://ghp_abc123@github.com/o/r', 'fetch https://[redacted]@github.com/o/r'],
    ['token: abc', 'token: [redacted]'],
    // `pass` as the last word of a name, or a bare `pass=`
    ['DB_PASS=hunter2', 'DB_PASS=[redacted]'],
    ['SMTP_PASS: hunter2', 'SMTP_PASS: [redacted]'],
    ['MYSQL_PASS="hunter2"', 'MYSQL_PASS="[redacted]"'],
    ['dbPass: hunter2', 'dbPass: [redacted]'],
    ['pass=hunter2', 'pass=[redacted]'],
    ['{"pass": "hunter2"}', '{"pass": "[redacted]"}'],
    ['ran tool --pass hunter2 now', 'ran tool --pass [redacted] now'],
    ['ran tool --db-pass=hunter2 now', 'ran tool --db-pass=[redacted] now'],
    // a known scheme word before a value is kept, the credential after it redacted
    ['token=Bearer abc.def', 'token=Bearer [redacted]'],
    ['access_token: Bearer eyJhbGciOi.eyJzdWIiOi.sig', 'access_token: Bearer [redacted]'],
    ['credentials: Basic YW5hOmh1bnRlcjI=', 'credentials: Basic [redacted]'],
    ['ran tool --token Bearer abc.def now', 'ran tool --token Bearer [redacted] now'],
    ['api_key: Token abc123', 'api_key: Token [redacted]'],
    // Authorization keeps only a known scheme
    ['Authorization: rawkey123 trailing text', 'Authorization: [redacted]'],
    ['Authorization: Digest username="ana", response="abc"', 'Authorization: Digest [redacted]'],
    [
      'curl -H "Authorization: Bearer abc" -H "Proxy-Authorization: Basic YW5h" https://host-b',
      'curl -H "Authorization: Bearer [redacted]" -H "Proxy-Authorization: Basic [redacted]" https://host-b',
    ],
    [
      'curl -H "Authorization: Digest username=\\"ana\\", response=\\"abc\\"" https://host-b',
      'curl -H "Authorization: Digest [redacted]" https://host-b',
    ],
    ['Cookie: a="x"; sid=secret', 'Cookie: [redacted]'],
    ["{'Authorization': 'Bearer abc', 'n': 1}", "{'Authorization': '[redacted]', 'n': 1}"],
    ["h = 'Authorization: \"Bearer abc\"' tail", "h = 'Authorization: \"[redacted]\"' tail"],
    [
      'Authorization: AWS4-HMAC-SHA256 Credential=AKIA/x, Signature=abc',
      'Authorization: AWS4-HMAC-SHA256 [redacted]',
    ],
    // a letters-only Bearer token long enough not to be prose
    ['Bearer abcdefghijklmnopqrst', 'Bearer [redacted]'],
    // JWT, GitLab and PEM private-key shapes
    [
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U end',
      'jwt [redacted] end',
    ],
    ['key glpat-' + 'c'.repeat(20) + ' used', 'key [redacted] used'],
    [
      'key -----BEGIN RSA PRIVATE KEY-----\nMIIEabc\ndef==\n-----END RSA PRIVATE KEY----- after',
      'key -----BEGIN RSA PRIVATE KEY-----[redacted]-----END RSA PRIVATE KEY----- after',
    ],
    ['k -----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\nAAAA', 'k -----BEGIN OPENSSH PRIVATE KEY-----[redacted]'],
    [
      '-----BEGIN RSA PRIVATE KEY-----\na\n-----BEGIN RSA PRIVATE KEY-----\nb\n-----END RSA PRIVATE KEY----- tail',
      '-----BEGIN RSA PRIVATE KEY-----[redacted]-----END RSA PRIVATE KEY----- tail',
    ],
    ['-----BEGIN PRIVATE KEY-----\na\n-----BEGIN PRIVATE KEY-----\nb', '-----BEGIN PRIVATE KEY-----[redacted]'],
    [
      'a -----BEGIN EC PRIVATE KEY-----\nx\n-----END EC PRIVATE KEY----- b -----BEGIN PRIVATE KEY-----\ny\n-----END PRIVATE KEY-----',
      'a -----BEGIN EC PRIVATE KEY-----[redacted]-----END EC PRIVATE KEY----- b -----BEGIN PRIVATE KEY-----[redacted]-----END PRIVATE KEY-----',
    ],
  ])('redacts %s', (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
  });

  it('redacts a long quoted value whole, and an unterminated one to the end of the line', () => {
    const long = 'x'.repeat(1000);
    expect(redactSecrets(`{"access_token":"${long}","n":1}`)).toBe('{"access_token":"[redacted]","n":1}');
    expect(redactSecrets(`password="${long}\nnext line`)).toBe('password="[redacted]\nnext line');
  });

  it('stays linear on adversarial input', () => {
    const inputs = [
      'a.'.repeat(80_000),
      'a://'.repeat(40_000),
      'password'.repeat(20_000),
      '_password'.repeat(20_000),
      ' password:'.repeat(16_000) + '"',
      'a'.repeat(160_000) + '://',
      'https://' + 'a'.repeat(160_000),
      '--token '.repeat(20_000),
      'x'.repeat(160_000) + 'token=',
      ('password' + ' '.repeat(50)).repeat(3000),
      'password="' + 'a\\'.repeat(80_000),
      ('token="' + 'x'.repeat(100)).repeat(1500),
      'cookie: ' + 'a=1; '.repeat(30_000),
      'Authorization: ' + 'a '.repeat(80_000),
      ('Bearer ' + 'a'.repeat(30)).repeat(5000),
      'ghp_'.repeat(40_000),
      ('-' + 'x'.repeat(39) + 'password').repeat(3000),
      'pass'.repeat(40_000),
      ('_' + 'x'.repeat(39) + 'pass').repeat(3000),
      ('a' + 'Pass'.repeat(10)).repeat(4000),
      '--pass '.repeat(20_000),
      'token=Bearer '.repeat(12_000),
      'token= basic '.repeat(12_000),
      '--token Bearer '.repeat(10_000),
      'Authorization: ' + 'AWS4-HMAC-SHA256 '.repeat(9000),
      'Authorization: scram-sha-1 '.repeat(6000),
      'eyJ'.repeat(50_000),
      ('eyJ' + 'a'.repeat(5000) + '.').repeat(30),
      'eyJaaaaa.eyJaaaaa.'.repeat(8000),
      '-----BEGIN PRIVATE KEY-----'.repeat(6000),
      '-----BEGIN PRIVATE KEY-----' + '-----END x'.repeat(15_000),
      ('-----BEGIN RSA PRIVATE KEY-----a-----END RSA PRIVATE KEY-----').repeat(2500),
      '-----BEGIN ' + 'PRIVATE '.repeat(20_000),
      '-'.repeat(160_000),
      'Bearer ' + 'a'.repeat(160_000),
      '"Authorization: '.repeat(10_000),
      '-H "Authorization: Digest ' + 'a\\'.repeat(80_000),
      ("'cookie: " + 'a'.repeat(30)).repeat(4000),
      'Authorization: x"'.repeat(10_000),
    ];
    // A quadratic pattern takes tens of seconds on these; linear ones take milliseconds.
    for (const input of inputs) {
      const started = performance.now();
      redactSecrets(input);
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });
});

describe('createRateLimiter', () => {
  it('allows a burst, then the steady rate', () => {
    const allow = createRateLimiter(3, 2);
    expect([allow(0), allow(0), allow(0), allow(0)]).toEqual([true, true, true, false]);
    expect(allow(400)).toBe(false); // 0.8 of a token
    expect(allow(500)).toBe(true); // 1 token after 0.5s at 2/s
  });

  it('a clock that steps back refills nothing', () => {
    const allow = createRateLimiter(1, 1);
    expect(allow(10_000)).toBe(true);
    expect(allow(0)).toBe(false); // stepped back 10s: no refill, no negative debt
    expect(allow(1000)).toBe(true); // one second later than the step: one token
  });
});

describe('createRendererLogIntake', () => {
  function setup() {
    let t = 0;
    const out: LogEntry[] = [];
    const intake = createRendererLogIntake((e) => out.push(e), { burst: 5, perSecond: 1, now: () => t });
    return { out, intake, advance: (ms: number) => (t += ms) };
  }

  it('a render loop cannot flood the log: over the limit is dropped and counted once', () => {
    const { out, intake, advance } = setup();
    for (let i = 0; i < 1000; i++) intake.accept(1, { level: 'error', message: `loop ${i}` });
    expect(out.map((e) => e.message)).toEqual(['loop 0', 'loop 1', 'loop 2', 'loop 3', 'loop 4']);
    advance(1000);
    intake.accept(1, { level: 'info', message: 'later' });
    expect(out.slice(5).map((e) => [e.level, e.event, e.message])).toEqual([
      ['warn', 'renderer.log.dropped', 'Dropped 995 renderer entries: more than 1 a second'],
      ['info', undefined, 'later'],
    ]);
  });

  it('limits each window on its own', () => {
    const { out, intake } = setup();
    for (let i = 0; i < 10; i++) intake.accept(1, { level: 'info', message: `a${i}` });
    intake.accept(2, { level: 'info', message: 'b0' });
    expect(out.filter((e) => e.message.startsWith('a'))).toHaveLength(5);
    expect(out.some((e) => e.message === 'b0')).toBe(true);
  });

  it('consults the limiter before building an entry: over the limit, nothing past the shape is read', () => {
    const { out, intake } = setup();
    for (let i = 0; i < 5; i++) intake.accept(1, { level: 'info', message: `ok ${i}` });
    let reads = 0;
    const counting = {
      level: 'info',
      message: 'm',
      get context() {
        reads++;
        return 'c';
      },
      get fields() {
        reads++;
        return { a: 1 };
      },
    };
    for (let i = 0; i < 200; i++) intake.accept(1, counting);
    expect(reads).toBe(0);
    expect(out).toHaveLength(5);
  });

  it('looks only at the part of a message that would be kept, and at a bounded number of field keys', () => {
    expect(rendererEntry({ level: 'info', message: ' '.repeat(MAX_MESSAGE_CHARS * 2) + 'x' }, NOW)).toBeNull();
    const fields: Record<string, unknown> = {};
    for (let i = 0; i < 100_000; i++) fields[`bad key ${i}`] = i;
    fields['good'] = 1;
    const started = performance.now();
    const e = rendererEntry({ level: 'info', message: 'm', fields }, NOW)!;
    expect(performance.now() - started).toBeLessThan(1000);
    expect(e.fields).toBeUndefined();
  });

  it('forgets a closed window, so a new one with its id starts with a full budget', () => {
    const { out, intake } = setup();
    for (let i = 0; i < 10; i++) intake.accept(1, { level: 'info', message: `a${i}` });
    intake.forget(1);
    intake.accept(1, { level: 'info', message: 'after' });
    expect(out.at(-1)!.message).toBe('after');
  });

  it('ignores a malformed payload without spending the budget', () => {
    const { out, intake } = setup();
    for (let i = 0; i < 20; i++) intake.accept(1, { nope: true });
    intake.accept(1, { level: 'info', message: 'ok' });
    expect(out.map((e) => e.message)).toEqual(['ok']);
  });
});
