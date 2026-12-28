/**
 * Test support for the Claude Agent SDK download: a stand-in npm registry (a local HTTP server, never the real one)
 * and stand-in tarballs built here (never the real SDK). No app code may import this.
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { CLAUDE_SDK_PACKAGE, type ClaudeSdkPin } from '../pin';

export interface TarSpec {
  name: string;
  /** `0` file (default), `5` directory, `1` hard link, `2` symbolic link, `x` pax header, `L` GNU long name, ... */
  type?: string;
  data?: Buffer | string;
  linkname?: string;
  /** Written as the header's size instead of the data's length. */
  sizeField?: number;
}

function octal(n: number, width: number): string {
  return n.toString(8).padStart(width - 1, '0') + '\0';
}

function header(spec: TarSpec, size: number): Buffer {
  const h = Buffer.alloc(512);
  let name = spec.name;
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', 155);
    prefix = name.slice(0, cut);
    name = name.slice(cut + 1);
  }
  h.write(name, 0, 100, 'utf8');
  h.write(octal(spec.type === '5' ? 0o755 : 0o644, 8), 100, 'ascii');
  h.write(octal(0, 8), 108, 'ascii');
  h.write(octal(0, 8), 116, 'ascii');
  h.write(octal(spec.sizeField ?? size, 12), 124, 'ascii');
  h.write(octal(0, 12), 136, 'ascii');
  h.write('        ', 148, 'ascii');
  h.write(spec.type ?? '0', 156, 'ascii');
  if (spec.linkname) h.write(spec.linkname, 157, 100, 'utf8');
  h.write('ustar\0', 257, 'ascii');
  h.write('00', 263, 'ascii');
  if (prefix) h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(octal(sum, 7) + ' ', 148, 'ascii');
  return h;
}

/** An uncompressed tar of the entries (two zero blocks at the end). */
export function tarOf(specs: TarSpec[]): Buffer {
  const parts: Buffer[] = [];
  for (const spec of specs) {
    const data = Buffer.from(spec.data ?? '');
    parts.push(header(spec, data.length), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

/** One pax `path` record header for the entry that follows. */
export function paxPath(path: string): TarSpec {
  const body = (len: number): string => `${len} path=${path}\n`;
  let len = body(0).length;
  while (body(len).length !== len) len = body(len).length;
  return { name: 'PaxHeader/x', type: 'x', data: body(len) };
}

export const tgzOf = (specs: TarSpec[]): Buffer => gzipSync(tarOf(specs));

export const integrityOf = (bytes: Buffer): string => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

/** The stand-in SDK's entry: what the loader imports. `who` tells which copy was loaded. */
export const standInSdk = (who: string): string =>
  `export const STAND_IN = ${JSON.stringify(who)};\nexport async function listSessions() { return []; }\nexport function query() { return null; }\n`;

export const STAND_IN_VERSION = '9.9.9';

/**
 * A stand-in SDK package: its package.json (with an install script that must never run), sdk.mjs and a nested file.
 * `extra` entries are added at the end.
 */
export function standInPackage(extra: TarSpec[] = [], version = STAND_IN_VERSION): TarSpec[] {
  return [
    {
      name: 'package/package.json',
      data: JSON.stringify({
        name: CLAUDE_SDK_PACKAGE,
        version,
        type: 'module',
        main: 'sdk.mjs',
        // Never run: nothing of the package is executed by the installer.
        scripts: { postinstall: 'node -e "require(\'fs\').writeFileSync(\'POSTINSTALL_RAN\', \'x\')"' },
        optionalDependencies: { [`${CLAUDE_SDK_PACKAGE}-darwin-arm64`]: version },
      }),
    },
    { name: 'package/sdk.mjs', data: standInSdk('profile') },
    { name: 'package/lib/', type: '5' },
    { name: 'package/lib/chunk.mjs', data: 'export const x = 1;\n' },
    ...extra,
  ];
}

export const pinFor = (tgz: Buffer, version = STAND_IN_VERSION): ClaudeSdkPin => ({
  version,
  integrity: integrityOf(tgz),
  unpackedBytes: 1234,
});

export interface FakeRegistry {
  url: string;
  /** Every request path, in order. */
  requests: string[];
  close(): Promise<void>;
}

export interface RegistryBehaviour {
  tgz: Buffer;
  version?: string;
  /** The `dist.integrity` the version document publishes (the tarball's by default). */
  published?: string;
  /** Send a Content-Length this much larger than the body, then end the connection (a cut-off download). */
  truncateBy?: number;
  /** Answer the tarball with a redirect to this URL. */
  redirectTarballTo?: string;
  /** Answer the version document with this status. */
  metadataStatus?: number;
  /** Send the tarball chunked, with no Content-Length (the size is known only by reading). */
  chunked?: boolean;
  /**
   * Send the version document gzip-encoded, its Content-Length the ENCODED length (as a registry or a re-compressing
   * proxy does): fetch decodes it, so the body read differs from that length.
   */
  gzipMetadata?: boolean;
}

export async function startRegistry(b: RegistryBehaviour): Promise<FakeRegistry> {
  const version = b.version ?? STAND_IN_VERSION;
  const requests: string[] = [];
  const meta = `/${CLAUDE_SDK_PACKAGE}/${version}`;
  const tarball = `/${CLAUDE_SDK_PACKAGE}/-/claude-agent-sdk-${version}.tgz`;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = req.url ?? '';
    requests.push(path);
    if (path === meta) {
      if (b.metadataStatus) {
        res.writeHead(b.metadataStatus).end();
        return;
      }
      const body = JSON.stringify({
        name: CLAUDE_SDK_PACKAGE,
        version,
        dist: { integrity: b.published ?? integrityOf(b.tgz), tarball: `http://${req.headers.host}${tarball}` },
      });
      if (b.gzipMetadata) {
        const encoded = gzipSync(Buffer.from(body));
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': String(encoded.length) });
        res.end(encoded);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(body);
      return;
    }
    if (path === tarball || path === '/alias.tgz') {
      if (b.redirectTarballTo && path === tarball) {
        res.writeHead(302, { location: b.redirectTarballTo }).end();
        return;
      }
      if (b.truncateBy) {
        res.writeHead(200, { 'content-length': String(b.tgz.length + b.truncateBy) });
        res.write(b.tgz);
        // End the connection before the declared length: the client sees the body cut short.
        setTimeout(() => res.socket?.destroy(), 20);
        return;
      }
      if (b.chunked) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.write(b.tgz.subarray(0, 32));
        res.end(b.tgz.subarray(32));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(b.tgz.length) }).end(b.tgz);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A port nothing listens on (a server opened and closed again). */
export async function closedPort(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}
