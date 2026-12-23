#!/usr/bin/env node
// An allowlisting HTTP proxy for the sandboxed agy runs (layer L3 of
// docs/proposals/_active_agy-harness.md, "Live testing under an operating-system sandbox").
// The sandbox lets agy reach one loopback port: this proxy. It tunnels CONNECT only to host names on the
// allowlist, on port 443, and records every name it connected and every name it refused. A plain-HTTP proxy
// request is refused unless its host is in `map` (a test-only name served by a local fake endpoint).
// It filters by the name in the request, not by content, and never logs a header or a body.
//
//   node scripts/agy-connect-proxy.mjs --allow host1,host2     (prints the port; for a manual run)
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const HOST_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

/**
 * @param {{allow?: string[], map?: Record<string, number>, log?: (line: string) => void}} o
 *   allow: exact host names, or `.example.com` for a name and its subdomains
 *   map: host name -> loopback port, for plain-HTTP requests to a fake endpoint
 */
export async function startProxy({ allow = [], map = {}, log = () => {} } = {}) {
  const connected = new Map();
  const refused = new Map();
  const count = (m, key) => m.set(key, (m.get(key) ?? 0) + 1);
  const allowed = (host) => allow.some((a) => (a.startsWith('.') ? host === a.slice(1) || host.endsWith(a) : host === a));
  const sockets = new Set();
  const track = (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => {});
  };
  let bytesUp = 0;
  let bytesDown = 0;

  const server = http.createServer((req, res) => {
    // A plain-HTTP proxy request: `GET http://host/path`.
    let url;
    try {
      url = new URL(req.url);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const host = url.hostname.toLowerCase();
    const port = map[host];
    if (url.protocol !== 'http:' || port === undefined) {
      count(refused, `http ${host}:${url.port || 80}`);
      log(`PROXY refused http ${host}`);
      res.writeHead(403, { 'content-type': 'text/plain' }).end('refused by the allowlisting proxy\n');
      return;
    }
    count(connected, `http ${host} -> fake`);
    log(`PROXY http ${host} -> loopback fake`);
    const headers = { ...req.headers, host: `127.0.0.1:${port}` };
    delete headers['proxy-connection'];
    const up = http.request({ host: '127.0.0.1', port, method: req.method, path: url.pathname + url.search, headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('error', () => res.writeHead(502).end());
    req.pipe(up);
  });
  server.on('connection', track);
  server.on('connect', (req, client, head) => {
    const m = /^([^:]+):(\d+)$/.exec(req.url ?? '');
    const host = (m?.[1] ?? '').toLowerCase();
    const port = Number(m?.[2] ?? 0);
    if (!m || !HOST_RE.test(host) || net.isIP(host) !== 0 || port !== 443 || !allowed(host)) {
      count(refused, `${host || '?'}:${port}`);
      log(`PROXY refused CONNECT ${host}:${port}`);
      client.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    const upstream = net.connect(port, host);
    track(upstream);
    upstream.on('connect', () => {
      count(connected, `${host}:${port}`);
      log(`PROXY CONNECT ${host}:${port}`);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.on('data', (c) => (bytesUp += c.length));
      upstream.on('data', (c) => (bytesDown += c.length));
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on('error', () => {
      count(refused, `${host}:${port} (upstream error)`);
      client.end('HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n');
    });
    client.on('error', () => upstream.destroy());
    client.on('close', () => upstream.destroy());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    connected,
    refused,
    report: () => ({ allow, connected: Object.fromEntries(connected), refused: Object.fromEntries(refused), bytesUp, bytesDown }),
    close: () =>
      new Promise((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--allow');
  const proxy = await startProxy({ allow: i > 0 ? process.argv[i + 1].split(',').filter(Boolean) : [], log: console.log });
  console.log(`allowlisting proxy on 127.0.0.1:${proxy.port}`);
}
