/**
 * Anthropic's Claude Agent SDK in the app's own profile: `userData/sdk/<version>`, app-private. No system npm, Node or
 * global `node_modules` is used or needed, and nothing is written outside `userData/sdk` and the consent file.
 *
 *  - Never downloaded without the user's yes for that version: main's own dialog (`ask`, Cancel the default), asked
 *    by an explicit start or Install; the answer is remembered per version (`consent.ts`). A start after a decline is
 *    refused without asking again: only Install asks again. A background path (a restore, a view attaching) never
 *    asks and never downloads.
 *  - One flight at a time: concurrent first uses share one dialog and one download.
 *  - Installed only whole: verified bytes (`download.ts`), checked entries (`tar.ts`), unpacked into
 *    `.incoming-<uuid>` beside the target and renamed into place with a marker; leftovers of a failed or interrupted
 *    install are removed by the next one. A directory without the marker is never loaded.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CLAUDE_SDK_TERMS_URL,
  claudeSdkRequiredText,
  type ClaudeSdkFailure,
  type ClaudeSdkState,
} from '@shared/agent/claudeSdk';
import { ClaudeSdkDownloadError, downloadVerified, type DownloadLimits, type FetchFn } from './download';
import { CLAUDE_SDK_PACKAGE, CLAUDE_SDK_PIN, NPM_REGISTRY, type ClaudeSdkPin } from './pin';
import { readPackageTarball, TarRefused, writeEntries, type TarLimits } from './tar';
import type { SdkConsentStore } from './consent';

/** Who may cause a download: an explicit start, the Install/Retry action, or a path the user did not ask for. */
export type EnsureHow = 'start' | 'install' | 'background';

/** What the download dialog names. */
export interface SdkAskInfo {
  version: string;
  unpackedBytes: number;
  termsUrl: string;
}

export interface ClaudeSdkInstallerDeps {
  /** `userData/sdk`. */
  root: () => string;
  consent: SdkConsentStore;
  fetch: FetchFn;
  /** Main's own dialog; true only for its Download button. */
  ask: (info: SdkAskInfo) => Promise<boolean>;
  registry?: string;
  pin?: ClaudeSdkPin;
  downloadLimits?: DownloadLimits;
  tarLimits?: TarLimits;
  info?: (message: string) => void;
  warn?: (message: string) => void;
}

/** Written last into a complete install, before it is renamed into place. */
export const INSTALL_MARKER = '.cockpit-sdk-install.json';
const INCOMING = '.incoming-';
const STALE = '.stale-';

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Why an install failed, in the terms the pane shows; `detail` never holds a path. */
export function classifyInstallError(err: unknown): { kind: ClaudeSdkFailure; detail: string } {
  if (err instanceof ClaudeSdkDownloadError) return { kind: err.kind, detail: err.message };
  if (err instanceof TarRefused) return { kind: 'refused', detail: err.message };
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'ENOSPC' || code === 'EDQUOT') return { kind: 'disk-full', detail: String(code) };
  if (code === 'EEXIST' || code === 'ENOTDIR' || code === 'EISDIR') return { kind: 'refused', detail: `conflicting entries (${String(code)})` };
  return { kind: 'failed', detail: typeof code === 'string' ? code : 'unexpected error' };
}

export class ClaudeSdkInstaller {
  readonly pin: ClaudeSdkPin;
  private flight: Promise<string> | null = null;
  private lastFailure: { kind: ClaudeSdkFailure; detail: string } | null = null;

  constructor(private readonly deps: ClaudeSdkInstallerDeps) {
    this.pin = deps.pin ?? CLAUDE_SDK_PIN;
  }

  /** Where this build's SDK lives (installed or not). */
  dir(): string {
    return join(this.deps.root(), this.pin.version);
  }

  /** A complete install of the pinned version: its marker names this version and integrity, and its entry exists. */
  isInstalled(): boolean {
    const dir = this.dir();
    try {
      const marker = JSON.parse(readFileSync(join(dir, INSTALL_MARKER), 'utf8')) as { version?: unknown; integrity?: unknown };
      return marker.version === this.pin.version && marker.integrity === this.pin.integrity && existsSync(join(dir, 'sdk.mjs'));
    } catch {
      return false;
    }
  }

  state(): ClaudeSdkState {
    if (this.isInstalled()) return { status: 'installed' };
    if (this.lastFailure) return { status: 'failed', ...this.lastFailure };
    return this.choice() === 'declined' ? { status: 'declined' } : { status: 'missing' };
  }

  /**
   * The installed directory, installing it first when `how` allows. Throws an error carrying `claude-sdk-required`
   * (with the state) when it is not installed afterwards.
   */
  ensure(how: EnsureHow): Promise<string> {
    if (this.isInstalled()) return Promise.resolve(this.dir());
    if (how === 'background') return Promise.reject(new Error(claudeSdkRequiredText(this.state())));
    if (this.flight) return this.flight;
    const flight = this.run(how).finally(() => {
      if (this.flight === flight) this.flight = null;
    });
    this.flight = flight;
    return flight;
  }

  /** Whether a dialog or download is in flight now. */
  busy(): boolean {
    return this.flight !== null;
  }

  private choice(): 'accepted' | 'declined' | null {
    try {
      return this.deps.consent.choice(this.pin.version);
    } catch (err) {
      this.deps.warn?.(`Claude Agent SDK consent not read: ${errorText(err)}`);
      return null;
    }
  }

  private async run(how: Exclude<EnsureHow, 'background'>): Promise<string> {
    const choice = this.choice();
    if (choice !== 'accepted') {
      if (how === 'start' && choice === 'declined') throw new Error(claudeSdkRequiredText({ status: 'declined' }));
      const yes = await this.deps.ask({ version: this.pin.version, unpackedBytes: this.pin.unpackedBytes, termsUrl: CLAUDE_SDK_TERMS_URL });
      try {
        this.deps.consent.record(this.pin.version, yes ? 'accepted' : 'declined');
      } catch (err) {
        // Not remembered: the user is asked again next time; this answer still holds now.
        this.deps.warn?.(`Claude Agent SDK consent not saved: ${errorText(err)}`);
      }
      if (!yes) {
        this.lastFailure = null;
        throw new Error(claudeSdkRequiredText({ status: 'declined' }));
      }
    }
    try {
      await this.install();
    } catch (err) {
      const failure = classifyInstallError(err);
      this.lastFailure = failure;
      this.deps.warn?.(`Claude Agent SDK ${this.pin.version} not installed (${failure.kind}): ${failure.detail}`);
      throw new Error(claudeSdkRequiredText({ status: 'failed', ...failure }));
    }
    this.lastFailure = null;
    this.deps.info?.(`Claude Agent SDK ${this.pin.version} installed in the app profile`);
    return this.dir();
  }

  /** Remove what an earlier install left behind (an unpack that did not finish, a replaced directory). */
  private clean(root: string): void {
    let names: string[] = [];
    try {
      names = readdirSync(root);
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith(INCOMING) || name.startsWith(STALE)) rmSync(join(root, name), { recursive: true, force: true });
    }
  }

  private async install(): Promise<void> {
    const root = this.deps.root();
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.clean(root);
    const tgz = await downloadVerified({
      fetch: this.deps.fetch,
      registry: this.deps.registry ?? NPM_REGISTRY,
      pin: this.pin,
      ...(this.deps.downloadLimits ? { limits: this.deps.downloadLimits } : {}),
    });
    // Every entry is checked before anything is written.
    const entries = readPackageTarball(tgz, this.deps.tarLimits);
    const work = join(root, `${INCOMING}${randomUUID()}`);
    mkdirSync(work, { mode: 0o700 });
    try {
      const pkg = join(work, 'package');
      mkdirSync(pkg, { mode: 0o755 });
      writeEntries(entries, pkg);
      let manifest: { name?: unknown; version?: unknown };
      try {
        manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')) as typeof manifest;
      } catch {
        throw new TarRefused('the package has no readable package.json');
      }
      if (manifest.name !== CLAUDE_SDK_PACKAGE || manifest.version !== this.pin.version) {
        throw new TarRefused('the package is not the pinned Claude Agent SDK version');
      }
      if (!existsSync(join(pkg, 'sdk.mjs'))) throw new TarRefused('the package has no sdk.mjs');
      writeFileSync(
        join(pkg, INSTALL_MARKER),
        `${JSON.stringify({ version: this.pin.version, integrity: this.pin.integrity, installedAt: new Date().toISOString() })}\n`,
        { flag: 'wx', mode: 0o644 },
      );
      const target = this.dir();
      // Not a complete install of this pin (ensure checked): moved aside, then removed.
      // (`lstat`: a link left there is moved aside too, never followed.)
      if (lstatSync(target, { throwIfNoEntry: false })) renameSync(target, join(root, `${STALE}${randomUUID()}`));
      renameSync(pkg, target);
    } finally {
      rmSync(work, { recursive: true, force: true });
      this.clean(root);
    }
  }
}
