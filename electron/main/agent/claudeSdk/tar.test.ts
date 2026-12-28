// @vitest-environment node
/** The npm tarball reader: what it accepts (the forms npm writes) and the archive faults it refuses. */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { packagePath, readPackageTarball, TarRefused, writeEntries } from './tar';
import { paxPath, tarOf, tgzOf } from './testing/fakeRegistry';

describe('packagePath', () => {
  it('keeps a path inside package/ and strips the prefix', () => {
    expect(packagePath('package/sdk.mjs', false)).toBe('sdk.mjs');
    expect(packagePath('package/a/b.js', false)).toBe('a/b.js');
    expect(packagePath('package/', true)).toBe('');
  });
  it.each([
    ['package/../x', 'leaves'],
    ['package/a/../../x', 'leaves'],
    ['package/./x', 'leaves'],
    ['package//x', 'leaves'],
    ['/abs', 'absolute'],
    ['C:/x', 'absolute'],
    ['package\\x', 'backslash'],
    ['package/a\u0001b', 'control'],
    ['pkg/x', 'outside'],
    ['x', 'outside'],
    ['package', 'outside'],
  ])('refuses %j (%s)', (raw, why) => {
    expect(() => packagePath(raw, false)).toThrow(TarRefused);
    expect(() => packagePath(raw, false)).toThrow(why);
  });
});

describe('readPackageTarball', () => {
  it('reads a pax path, a ustar prefix and a GNU long name', () => {
    const deep = `package/${'d'.repeat(60)}/${'e'.repeat(60)}/file.js`;
    const entries = readPackageTarball(
      tgzOf([
        paxPath('package/from-pax.js'),
        { name: 'ignored-by-pax', data: 'p' },
        { name: deep, data: 'q' },
        { name: '././@LongLink', type: 'L', data: 'package/from-long-name.js\0' },
        { name: 'ignored-by-long-name', data: 'r' },
        { name: 'pax_global_header', type: 'g', data: '20 comment=ignored\n' },
      ]),
    );
    expect(entries.map((e) => [e.path, e.data.toString()])).toEqual([
      ['from-pax.js', 'p'],
      [deep.slice('package/'.length), 'q'],
      ['from-long-name.js', 'r'],
    ]);
  });

  it('refuses a damaged header, an archive that ends early, and something that is not gzip', () => {
    const tar = tarOf([{ name: 'package/a.js', data: 'abc' }]);
    const damaged = Buffer.from(tar);
    damaged[0] = 'q'.charCodeAt(0);
    expect(() => readPackageTarball(gzipSync(damaged))).toThrow('checksum');
    expect(() => readPackageTarball(gzipSync(tar.subarray(0, 512)))).toThrow('ends early');
    expect(() => readPackageTarball(gzipSync(tarOf([{ name: 'package/a.js', data: 'abc', sizeField: 100_000 }]).subarray(0, 2048)))).toThrow('ends early');
    expect(() => readPackageTarball(Buffer.from('plain text'))).toThrow('gzip');
  });

  it('refuses a duplicate path before anything is written, also one that differs only by case', () => {
    expect(() => readPackageTarball(tgzOf([{ name: 'package/a.js', data: '1' }, { name: 'package/a.js', data: '2' }]))).toThrow('duplicate');
    expect(() => readPackageTarball(tgzOf([{ name: 'package/a.js', data: '1' }, { name: 'package/A.js', data: '2' }]))).toThrow('duplicate');
    expect(() => readPackageTarball(tgzOf([{ name: 'package/d', data: '1' }, { name: 'package/D/', type: '5' }]))).toThrow('duplicate');
  });

  it('refuses every link and special entry type', () => {
    for (const type of ['1', '2', '3', '4', '6', '7']) {
      expect(() => readPackageTarball(tgzOf([{ name: 'package/x', type, linkname: 'package/sdk.mjs' }])), type).toThrow(TarRefused);
    }
  });

  it('refuses a pax header that sets a size or a link target', () => {
    expect(() => readPackageTarball(tgzOf([{ name: 'x', type: 'x', data: '12 size=999\n' }, { name: 'package/a.js', data: 'a' }]))).toThrow('pax');
  });
});

describe('writeEntries', () => {
  it('checks again where each path is used: nothing is written outside the destination', () => {
    const dest = mkdtempSync(join(tmpdir(), 'sdk-write-'));
    try {
      const pkg = join(dest, 'package');
      mkdirSync(pkg);
      expect(() => writeEntries([{ path: '../escaped.js', type: 'file', data: Buffer.from('x') }], pkg)).toThrow(TarRefused);
      expect(existsSync(join(dest, 'escaped.js'))).toBe(false);
    } finally {
      rmSync(dest, { recursive: true, force: true });
    }
  });
});
