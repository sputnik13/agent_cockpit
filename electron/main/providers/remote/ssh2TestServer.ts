/**
 * TEST SUPPORT ONLY (imported by tests, never by app code): a real ssh2 SERVER in
 * this process, bound to 127.0.0.1 on an ephemeral port, for wire tests of the
 * real `Ssh2Transport` and everything above it. No sshd, no remote host, nothing of
 * the machine's `~/.ssh`: the host key and the client key are generated here and
 * kept in a temporary directory the caller removes.
 *
 * It is the one test file allowed to import `ssh2` (the ESLint entry beside
 * `transport.ts` names it): the server half of ssh2 has no other way in, and no app
 * code may import this file.
 *
 * What it can do that a fake `Client` cannot: negotiate zlib compression, and end a
 * connection the three ways a real one ends, with ssh2's real teardown order on the
 * client side:
 * - `disconnect`: SSH_MSG_DISCONNECT, then the socket ends (a server that says goodbye);
 * - `fin`: the socket ends with no SSH message (the server process was killed);
 * - `reset`: the socket is reset (the link died).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server as NetServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { Server, utils, type Connection, type ServerChannel } from 'ssh2';
import type { RemoteConnectionSpec } from '../types';
import type { ResolvedSshTarget } from './sshConfigResolve';

/** How a connection is ended from the server side. */
export type DropKind = 'disconnect' | 'fin' | 'reset';

/** One accepted connection, as the server sees it. */
export interface ServerSideConnection {
  /** Compression the handshake negotiated, client to server (`none`, `zlib`, `zlib@openssh.com`). */
  compress: string;
  /** Commands of the exec channels opened on it, in order. */
  readonly commands: string[];
  /** Exec channels the client has not closed and the server has not ended, by command. */
  readonly open: Map<ServerChannel, string>;
  /** Commands whose channel got the client's EOF (a graceful close from the client). */
  readonly eofs: string[];
  /** SFTP sessions opened on it. */
  sftpSessions: number;
  /** SFTP MKDIR requests received, by path. */
  readonly mkdirs: string[];
  /** SFTP WRITE requests received. */
  writes: number;
  /** SFTP OPEN requests answered. */
  opens: number;
  /** SFTP READ requests received. */
  reads: number;
  closed: boolean;
  drop(kind: DropKind): void;
}

export interface TestSshServerOptions {
  /** Negotiate zlib (true) or no compression (false). */
  compress: boolean;
  /**
   * What an exec channel runs. Absent, or for a command it does not take (returns
   * false): `true` exits 0 at once, anything else stays open until the client's EOF
   * and then exits 0, as a helper does.
   */
  onExec?: (command: string, channel: ServerChannel) => boolean;
  /** Bytes of the one file every SFTP path names (default 1 MiB of zeroes). */
  sftpFile?: Buffer;
  /** Answer no SFTP READ (the read stays in flight until the connection ends). */
  holdSftpReads?: boolean;
  /** Answer no SFTP MKDIR (it stays in flight until the connection ends). */
  holdSftpMkdir?: boolean;
  /** Answer no SFTP WRITE (an upload stays in flight until the connection ends). */
  holdSftpWrites?: boolean;
}

export interface TestSshServer {
  readonly port: number;
  /** A project spec for this server (the remote path is a placeholder). */
  spec(remotePath?: string): RemoteConnectionSpec;
  /** The resolved target, with the generated client key. */
  target(): ResolvedSshTarget;
  /** A known_hosts file naming this server's key. */
  readonly knownHostsPath: string;
  /** Every connection accepted so far, in order. */
  readonly connections: ServerSideConnection[];
  /** Connections that are still up. */
  live(): ServerSideConnection[];
  close(): Promise<void>;
}

const SFTP_OK = 0;
const SFTP_EOF = 1;

/**
 * A generated ed25519 key pair that ssh2 can also read back. Its generator now and
 * then writes a private key its own parser calls malformed; such a pair is discarded.
 */
function usableKeyPair(): { private: string; public: string } {
  for (;;) {
    const pair = utils.generateKeyPairSync('ed25519');
    if (!(utils.parseKey(pair.private) instanceof Error)) return pair;
  }
}

/**
 * Start a server whose keys and known_hosts live under `dir` (a temporary directory
 * of the caller).
 */
export async function startTestSshServer(dir: string, opts: TestSshServerOptions): Promise<TestSshServer> {
  mkdirSync(dir, { recursive: true });
  const hostKey = usableKeyPair();
  const clientKey = usableKeyPair();
  const clientKeyPath = join(dir, 'client_key');
  writeFileSync(clientKeyPath, clientKey.private, { mode: 0o600 });
  const file = opts.sftpFile ?? Buffer.alloc(1 << 20);

  const connections: ServerSideConnection[] = [];
  const sockets = new Set<Socket>();
  const ssh = new Server({
    hostKeys: [hostKey.private],
    algorithms: { compress: opts.compress ? ['zlib@openssh.com', 'zlib'] : ['none'] },
  });

  ssh.on('connection', (conn: Connection) => {
    // The socket of this connection is the one most recently injected.
    const socket = [...sockets].pop()!;
    const side: ServerSideConnection = {
      compress: '',
      commands: [],
      open: new Map(),
      eofs: [],
      sftpSessions: 0,
      mkdirs: [],
      writes: 0,
      opens: 0,
      reads: 0,
      closed: false,
      drop: (kind) => {
        if (kind === 'disconnect') conn.end();
        else if (kind === 'fin') socket.end();
        else socket.resetAndDestroy();
      },
    };
    connections.push(side);
    conn.on('handshake', (negotiated) => {
      side.compress = String(negotiated.cs.compress);
    });
    conn.on('authentication', (ctx) => ctx.accept());
    conn.on('error', () => undefined);
    conn.on('close', () => {
      side.closed = true;
    });
    conn.on('ready', () => {
      conn.on('session', (acceptSession) => {
        const session = acceptSession();
        session.on('exec', (accept, _reject, info) => {
          const channel = accept();
          side.commands.push(info.command);
          side.open.set(channel, info.command);
          channel.on('error', () => undefined);
          channel.on('close', () => side.open.delete(channel));
          channel.on('end', () => side.eofs.push(info.command));
          if (opts.onExec?.(info.command, channel)) return;
          const exit = (): void => {
            if (!side.open.has(channel) || side.closed) return;
            side.open.delete(channel);
            try {
              channel.exit(0);
              channel.end();
            } catch {
              // the connection is already gone
            }
          };
          if (info.command === 'true') {
            exit();
            return;
          }
          channel.on('data', () => undefined);
          channel.on('end', exit);
        });
        session.on('sftp', (accept) => {
          side.sftpSessions += 1;
          const sftp = accept();
          sftp.on('error', () => undefined);
          // A real server answers the client's close of the channel with its own.
          sftp.on('end', () => {
            try {
              sftp.end();
            } catch {
              // the connection is already gone
            }
          });
          const handle = Buffer.from('h1');
          const attrs = { mode: 0o100644, uid: 0, gid: 0, size: file.byteLength, atime: 0, mtime: 0 };
          sftp.on('OPEN', (reqid) => {
            side.opens += 1;
            sftp.handle(reqid, handle);
          });
          sftp.on('STAT', (reqid) => sftp.attrs(reqid, attrs));
          sftp.on('LSTAT', (reqid) => sftp.attrs(reqid, attrs));
          sftp.on('FSTAT', (reqid) => sftp.attrs(reqid, attrs));
          sftp.on('READ', (reqid, _handle, offset, length) => {
            side.reads += 1;
            if (opts.holdSftpReads) return;
            if (offset >= file.byteLength) sftp.status(reqid, SFTP_EOF);
            else sftp.data(reqid, file.subarray(offset, Math.min(file.byteLength, offset + length)));
          });
          sftp.on('CLOSE', (reqid) => sftp.status(reqid, SFTP_OK));
          sftp.on('WRITE', (reqid) => {
            side.writes += 1;
            if (!opts.holdSftpWrites) sftp.status(reqid, SFTP_OK);
          });
          sftp.on('MKDIR', (reqid, path) => {
            side.mkdirs.push(path);
            if (!opts.holdSftpMkdir) sftp.status(reqid, SFTP_OK);
          });
        });
      });
    });
  });

  const net: NetServer = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    ssh.injectSocket(socket);
  });
  await new Promise<void>((resolve, reject) => {
    net.once('error', reject);
    net.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = net.address() as { port: number };
  const publicKey = hostKey.public.trim().split(/\s+/).slice(0, 2).join(' ');
  const knownHostsPath = join(dir, 'known_hosts');
  writeFileSync(knownHostsPath, `[127.0.0.1]:${port} ${publicKey}\n`);

  const spec = (remotePath = '/srv/placeholder'): RemoteConnectionSpec => ({
    kind: 'remote',
    host: '127.0.0.1',
    user: 'tester',
    port,
    remotePath,
    identityPath: clientKeyPath,
  });
  return {
    port,
    spec,
    target: () => ({
      host: '127.0.0.1',
      port,
      user: 'tester',
      identityPath: clientKeyPath,
      resolvedHostName: false,
    }),
    knownHostsPath,
    connections,
    live: () => connections.filter((c) => !c.closed),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => net.close(() => resolve()));
    },
  };
}
