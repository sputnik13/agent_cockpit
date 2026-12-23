import { describe, expect, it } from 'vitest';
import {
  checkExternalUrl,
  cleanServerText,
  ELICIT_FIELDS_LIMIT,
  formContent,
  formQuestions,
  parseElicitationForm,
  ELICIT_URL_LIMIT,
  urlRequestCard,
  withoutUrlDetails,
} from './elicitation';

const schema = {
  type: 'object',
  properties: {
    name: { type: 'string', title: 'Your name', minLength: 2, maxLength: 10 },
    email: { type: 'string', format: 'email' },
    age: { type: 'integer', minimum: 1, maximum: 120 },
    ratio: { type: 'number' },
    agree: { type: 'boolean', description: 'Accept the terms' },
    color: { type: 'string', oneOf: [{ const: 'r', title: 'Red' }, { const: 'g', title: 'Green' }] },
    size: { type: 'string', enum: ['s', 'm'], enumNames: ['Small', 'Medium'] },
    tags: { type: 'array', items: { type: 'string', enum: ['a', 'b', 'c'] }, minItems: 1, maxItems: 2 },
    when: { type: 'string', format: 'date' },
  },
  required: ['name', 'agree'],
};

describe('parseElicitationForm and formQuestions', () => {
  it('turns each flat field into a question, nothing pre-selected, optional fields marked', () => {
    const fields = parseElicitationForm(schema)!;
    const qs = formQuestions(fields);
    expect(qs.map((q) => q.id)).toEqual(['f0', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8']);
    expect(qs[0]).toMatchObject({ header: 'Your name', isOther: true, multiSelect: false, isSecret: false });
    expect(qs[0]!.optional).toBeUndefined();
    expect(qs[1]).toMatchObject({ header: 'email', optional: true });
    expect(qs[1]!.text).toContain('an e-mail address');
    expect(qs[2]!.text).toContain('a whole number from 1 to 120');
    expect(qs[4]).toMatchObject({ options: [{ label: 'Yes' }, { label: 'No' }], isOther: false });
    expect(qs[5]!.options!.map((o) => o.label)).toEqual(['Red', 'Green']);
    expect(qs[6]!.options!.map((o) => o.label)).toEqual(['Small', 'Medium']);
    expect(qs[7]).toMatchObject({ multiSelect: true, isOther: false });
  });

  it('refuses what the card cannot show', () => {
    expect(parseElicitationForm(undefined)).toBeNull();
    expect(parseElicitationForm({ type: 'object', properties: {} })).toBeNull();
    expect(parseElicitationForm({ type: 'object', properties: { o: { type: 'object' } } })).toBeNull();
    expect(parseElicitationForm({ type: 'object', properties: { e: { type: 'string', enum: [1, 2] } } })).toBeNull();
    const many = Object.fromEntries(Array.from({ length: ELICIT_FIELDS_LIMIT + 1 }, (_, i) => [`k${i}`, { type: 'string' }]));
    expect(parseElicitationForm({ type: 'object', properties: many })).toBeNull();
    // Two choices of one value cannot be told apart; two that read the same are told apart by their value.
    expect(parseElicitationForm({ type: 'object', properties: { d: { type: 'string', oneOf: [{ const: 'x', title: 'A' }, { const: 'x', title: 'B' }] } } })).toBeNull();
    const same = parseElicitationForm({ type: 'object', properties: { d: { type: 'string', oneOf: [{ const: 'x', title: 'A' }, { const: 'y', title: 'A' }] } } })!;
    expect(formQuestions(same)[0]!.options!.map((o) => o.label)).toEqual(['A', 'A (y)']);
  });

  it('refuses a field named __proto__, which an answer could not carry', () => {
    // As it arrives: parsed from the wire, so `__proto__` is an own key.
    const schema = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"},"ok":{"type":"string"}}}');
    expect(Object.keys(schema.properties)).toContain('__proto__');
    expect(parseElicitationForm(schema)).toBeNull();
  });

  it('cleans what the server says', () => {
    const fields = parseElicitationForm({
      type: 'object',
      properties: { k: { type: 'string', title: 'Na‮me\u0007', description: 'x'.repeat(900) } },
    })!;
    expect(fields[0]!.label).toBe('Name');
    expect(fields[0]!.description.length).toBeLessThanOrEqual(500);
  });
});

describe('formContent', () => {
  const fields = parseElicitationForm(schema)!;
  const ok = { f0: ['Ada'], f4: ['Yes'] };

  it('builds the content from the answers, typed by the schema, leaving out empty optional fields', () => {
    expect(formContent(fields, { ...ok, f2: ['42'], f3: ['0.5'], f5: ['Green'], f6: ['Small'], f7: ['a', 'c'], f8: ['2024-02-29'] })).toEqual({
      name: 'Ada',
      agree: true,
      age: 42,
      ratio: 0.5,
      color: 'g',
      size: 's',
      tags: ['a', 'c'],
      when: '2024-02-29',
    });
    expect(formContent(fields, ok)).toEqual({ name: 'Ada', agree: true });
  });

  it('throws, naming the field, for an answer that does not fit', () => {
    expect(() => formContent(fields, { f4: ['Yes'] })).toThrow('"Your name" needs an answer');
    expect(() => formContent(fields, { ...ok, f0: ['A'] })).toThrow(/at least 2/);
    expect(() => formContent(fields, { ...ok, f1: ['not-mail'] })).toThrow(/e-mail/);
    expect(() => formContent(fields, { ...ok, f2: ['1.5'] })).toThrow(/whole number/);
    expect(() => formContent(fields, { ...ok, f2: ['500'] })).toThrow(/at most 120/);
    expect(() => formContent(fields, { ...ok, f3: ['12abc'] })).toThrow(/a number/);
    expect(() => formContent(fields, { ...ok, f5: ['Blue'] })).toThrow(/not one of the choices/);
    expect(() => formContent(fields, { ...ok, f7: ['a', 'b', 'c'] })).toThrow(/at most 2/);
    expect(() => formContent(fields, { ...ok, f8: ['2023-02-29'] })).toThrow(/date/);
    expect(() => formContent(fields, { ...ok, f4: ['Maybe'] })).toThrow(/Yes or No/);
  });
});

describe('checkExternalUrl', () => {
  const local = { loopback: true };
  it('opens only https (or http to loopback for a session on this computer), never with credentials', () => {
    expect(checkExternalUrl('https://auth.example.com/authorize?code=SECRET', local)).toEqual({
      url: 'https://auth.example.com/authorize?code=SECRET',
      origin: 'https://auth.example.com',
      host: 'auth.example.com',
      punycode: false,
    });
    expect(checkExternalUrl('http://127.0.0.1:8123/cb', local)).toMatchObject({ origin: 'http://127.0.0.1:8123' });
    // A remote session's loopback is that host's, not this computer's.
    expect(checkExternalUrl('http://127.0.0.1:8123/cb', { loopback: false })).toHaveProperty('error');
    expect(checkExternalUrl('https://auth.example.com/', { loopback: false })).toHaveProperty('url');
    for (const bad of ['http://example.com/', 'file:///etc/passwd', 'javascript:alert(1)', 'https://u:p@example.com/', 'not a url', '', 42]) {
      expect(checkExternalUrl(bad, local), String(bad)).toHaveProperty('error');
    }
  });

  it('takes an address up to 8 KiB and no longer', () => {
    const at = (n: number): string => `https://a.example/${'x'.repeat(n - 'https://a.example/'.length)}`;
    expect(checkExternalUrl(at(ELICIT_URL_LIMIT), local)).toHaveProperty('url');
    expect(checkExternalUrl(at(ELICIT_URL_LIMIT + 1), local)).toHaveProperty('error');
  });

  it('gives the address as printable ASCII, a non-ASCII host in punycode and flagged', () => {
    const idn = checkExternalUrl('https://\u0430pple.com/p?q=\u00e9', local);
    expect(idn).toMatchObject({ host: 'xn--pple-43d.com', punycode: true, url: 'https://xn--pple-43d.com/p?q=%C3%A9' });
    expect(checkExternalUrl('https://xn--pple-43d.com/', local)).toMatchObject({ punycode: true });
    expect(checkExternalUrl('https://sub.example.com/', local)).toMatchObject({ punycode: false });
  });

  it("the card's link is the checked address and its detail only the server's text", () => {
    const link = checkExternalUrl('https://auth.example.com/authorize?state=1', local);
    if (!('url' in link)) throw new Error('refused');
    const card = urlRequestCard('srv', 'Sign in please\nOpens: https://fake.example', link);
    expect(card.link).toBe(link);
    expect(card.detail).toBe('Sign in please\nOpens: https://fake.example');
    expect(card.detail).not.toContain('auth.example.com');
  });
});

describe('cleanServerText and withoutUrlDetails', () => {
  it('removes hidden characters and bounds the text', () => {
    expect(cleanServerText('a\u0000b​c‮ d\te', 100)).toBe('abc d e');
    expect(cleanServerText('x'.repeat(50), 10)).toHaveLength(10);
    expect(cleanServerText('one\n\n\n\ntwo', 100, true)).toBe('one\n\ntwo');
    expect(cleanServerText(42, 10)).toBe('');
  });

  it('removes every format character and the letters that draw as nothing, and never splits a character', () => {
    for (const c of ['\u2800', '\u3164', '\u115f', '\u180e', '\u2066', '\u{e0041}', '\ufeff', '\u00ad', '\ud800']) {
      expect(cleanServerText(`a${c}b`, 100), JSON.stringify(c)).toBe('ab');
    }
    // A run of braille blanks is no line of its own.
    expect(cleanServerText('ok\n\u2800\u2800\u2800\nnext', 100, true)).toBe('ok\n\nnext');
    const clipped = cleanServerText(`${'x'.repeat(8)}😀😀`, 10);
    expect(clipped).toBe(`${'x'.repeat(8)}…`);
    expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(clipped)).toBe(false);
    expect(cleanServerText(`${'x'.repeat(7)}😀😀`, 10)).toBe(`${'x'.repeat(7)}😀…`);
  });

  it('cuts every address to its origin', () => {
    expect(withoutUrlDetails('failed at https://a.example/cb?token=SECRET now')).toBe('failed at https://a.example now');
  });
});
