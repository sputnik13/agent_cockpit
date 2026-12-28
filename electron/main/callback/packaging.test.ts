/**
 * How the local `cockpit` CLI ships and is signed (scenario 14, packaging side).
 *
 * The CLI is the remote helper's Go binary for the host platform: no new artifact.
 * What can be checked without running electron-builder or notarization is checked
 * here — the config ships `remote-helper/dist` where the runtime resolver looks for
 * it, and the macOS signer treats the helper's darwin binary like the mux binaries
 * (selected from its manifest, signed by the real signer, hashes refreshed). A real
 * `package:dir` + notarization are NOT run by this suite.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const REPO = fileURLToPath(new URL('../../..', import.meta.url));

describe('electron-builder config', () => {
  const config = parse(readFileSync(join(REPO, 'electron-builder.yml'), 'utf8')) as {
    extraResources: Array<{ from: string; to: string; filter?: string[] }>;
    mac: { sign: string };
    afterPack: string;
  };

  it('ships the whole remote-helper dist (the CLI included) where the runtime resolver looks', () => {
    // helperDistDir() resolves <resourcesPath>/remote-helper/dist when packaged.
    const entry = config.extraResources.find((r) => r.from === 'remote-helper/dist');
    expect(entry).toBeDefined();
    expect(entry!.to).toBe('remote-helper/dist');
    expect(entry!.filter).toEqual(['**/*']);
  });

  it('ships THIRD_PARTY_NOTICES.md as a plain resource file, and the file exists', () => {
    const entry = config.extraResources.find((r) => r.from === 'THIRD_PARTY_NOTICES.md');
    expect(entry).toBeDefined();
    expect(entry!.to).toBe('THIRD_PARTY_NOTICES.md');
    expect(existsSync(join(REPO, 'THIRD_PARTY_NOTICES.md'))).toBe(true);
  });

  it('seals macOS builds with the custom signer that covers the helper binary', () => {
    expect(config.mac.sign).toBe('scripts/sign-macos.mjs');
    expect(config.afterPack).toBe('scripts/sign-macos-after-pack.mjs');
  });
});

/**
 * The app ships no file of Anthropic's Claude Agent SDK and no harness CLI: the packaged app downloads the SDK, after the
 * user agreed, into its own profile (docs/BUILD.md "Claude Agent SDK"), and every Claude session runs the `claude` on
 * the login PATH of the host it runs on. Checked with electron-builder's own node_modules matcher (what
 * `computeNodeModuleFileSets` filters every dependency file with), not a copy of its glob rules; and the SDK is a
 * devDependency (which the npm collector never follows) kept external by the main bundle.
 */
describe('no Claude Agent SDK file and no Claude CLI executable is packaged', () => {
  const config = parse(readFileSync(join(REPO, 'electron-builder.yml'), 'utf8')) as { files: string[]; asarUnpack: string[] };
  type Matcher = { patterns: string[]; createFilter(): (file: string, stat: unknown) => boolean };
  const lib = createRequire(import.meta.url)('app-builder-lib/out/fileMatcher') as {
    getNodeModuleFileMatcher: (appDir: string, to: string, expand: (s: string) => string, platform: object, packager: object) => Matcher;
    FileMatcher: new (from: string, to: string, expand: (s: string) => string, patterns: string[]) => Matcher;
  };
  const expand = (s: string): string => s;
  const nodeModules = lib.getNodeModuleFileMatcher(REPO, '/app', expand, {}, { config, debugLogger: { isEnabled: false } });
  /** Whether electron-builder copies the dependency file `rel` (under the app's node_modules) into the package. */
  const packaged = (rel: string): boolean => {
    const dep = rel.split('/').slice(0, rel.startsWith('node_modules/@') ? 3 : 2).join('/');
    const filter = new lib.FileMatcher(join(REPO, dep), join('/app', dep), expand, nodeModules.patterns).createFilter();
    return filter(join(REPO, rel), { isDirectory: () => false, moduleFullFilePath: rel });
  };

  it("leaves every file of the SDK and of every platform's native package out", () => {
    for (const file of ['sdk.mjs', 'package.json', 'core.mjs', 'bridge.mjs', 'LICENSE.md', 'lib/any.mjs']) {
      expect(packaged(`node_modules/@anthropic-ai/claude-agent-sdk/${file}`), file).toBe(false);
    }
    for (const platform of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'linux-x64-musl', 'linux-arm64-musl']) {
      const pkg = `node_modules/@anthropic-ai/claude-agent-sdk-${platform}`;
      expect(packaged(`${pkg}/claude`), platform).toBe(false);
      expect(packaged(`${pkg}/package.json`), platform).toBe(false);
      // Also where npm nests it under the SDK, or the SDK under another package.
      expect(packaged(`node_modules/@anthropic-ai/claude-agent-sdk/node_modules/@anthropic-ai/claude-agent-sdk-${platform}/claude`)).toBe(false);
    }
    expect(packaged('node_modules/some-dep/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs')).toBe(false);
    // The matcher still packages ordinary dependencies.
    expect(packaged('node_modules/better-sqlite3/package.json')).toBe(true);
  });

  it('the SDK is a devDependency (never collected) and the main bundle keeps it external (no SDK code bundled)', () => {
    const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies).filter((d) => d.includes('claude-agent-sdk'))).toEqual([]);
    expect(pkg.devDependencies['@anthropic-ai/claude-agent-sdk']).toBeDefined();
    // externalizeDepsPlugin externalizes only `dependencies` unless told: without the include the SDK would be
    // bundled into out/main (and so into the asar).
    const vite = readFileSync(join(REPO, 'electron.vite.config.ts'), 'utf8');
    expect(vite).toMatch(/main:\s*\{[^}]*externalizeDepsPlugin\(\{\s*include:\s*\['@anthropic-ai\/claude-agent-sdk'\]\s*\}\)/);
  });

  it('unpacks nothing of the SDK from the asar', () => {
    expect(config.asarUnpack.filter((p) => p.includes('claude-agent-sdk'))).toEqual([]);
  });

  it('no app source resolves the SDK by name at run time except the development loader', () => {
    // The native package, never.
    const native = spawnSync('git', ['grep', '--untracked', '-l', '@anthropic-ai/claude-agent-sdk-', '--', 'electron', 'src', ':!*.test.ts', ':!*.test.tsx'], { cwd: REPO, encoding: 'utf8' });
    expect(native.stdout.trim()).toBe('');
    // A value import (not `import type`) of the SDK: only the loader, for development.
    const value = spawnSync('git', ['grep', '--untracked', '-lE', "import\\('@anthropic-ai/claude-agent-sdk'\\)|from '@anthropic-ai/claude-agent-sdk'", '--', 'electron', 'src', ':!*.test.ts', ':!*.test.tsx'], { cwd: REPO, encoding: 'utf8' });
    const files = value.stdout.trim().split('\n').filter(Boolean);
    for (const file of files) {
      if (file === 'electron/main/agent/claudeSdk/loader.ts') continue;
      // Every other mention is a type-only import.
      const text = readFileSync(join(REPO, file), 'utf8');
      expect(text, file).not.toMatch(/import\('@anthropic-ai\/claude-agent-sdk'\)/);
      expect(text.match(/^import (?!type )[^;]*from '@anthropic-ai\/claude-agent-sdk'/m), file).toBeNull();
    }
  });
});

describe('third-party notices', () => {
  it('no publish gate is left: the notice says the SDK is not shipped, and no package script refers to a gate', () => {
    const notices = readFileSync(join(REPO, 'THIRD_PARTY_NOTICES.md'), 'utf8');
    expect(notices).not.toContain('PENDING OWNER CONFIRMATION');
    expect(notices).toContain('Claude Agent SDK (not shipped)');
    expect(notices).toContain('https://code.claude.com/docs/en/legal-and-compliance');
    const scripts = (JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
    for (const [name, script] of Object.entries(scripts)) expect(script, name).not.toContain('check-notices-cleared');
  });
});

describe('macOS signer: the helper darwin binary is the local CLI', () => {
  let app: string;
  let dist: string;

  beforeEach(() => {
    app = mkdtempSync('/tmp/acsg-') + '/Cockpit.app';
    dist = join(app, 'Contents', 'Resources', 'remote-helper', 'dist');
    mkdirSync(dist, { recursive: true });
  });
  afterEach(() => rmSync(join(app, '..'), { recursive: true, force: true }));

  const writeManifest = (binaries: unknown): void =>
    writeFileSync(
      join(dist, 'manifest.json'),
      JSON.stringify({ version: '0.1.0', binaries }, null, 2),
    );

  it('selects only darwin entries from the helper manifest', async () => {
    const { helperDarwinBinaries } = await import('../../../scripts/sign-macos.mjs');
    writeManifest([
      { os: 'linux', arch: 'amd64', filename: 'helper-0.1.0-linux-amd64' },
      { os: 'darwin', arch: 'arm64', filename: 'helper-0.1.0-darwin-arm64' },
      { os: 'linux', arch: 'arm64', filename: 'helper-0.1.0-linux-arm64' },
    ]);
    expect(helperDarwinBinaries(app)).toEqual([join(dist, 'helper-0.1.0-darwin-arm64')]);
  });

  it('fails the build loudly when the helper manifest is missing or malformed', async () => {
    const { helperDarwinBinaries, refreshHelperManifest } =
      await import('../../../scripts/sign-macos.mjs');
    expect(() => helperDarwinBinaries(app)).toThrow(); // no manifest at all
    writeFileSync(join(dist, 'manifest.json'), JSON.stringify({ binaries: 'nope' }));
    expect(() => helperDarwinBinaries(app)).toThrow(/Malformed remote-helper manifest/);
    writeManifest([]);
    expect(() => refreshHelperManifest(app)).toThrow(/Malformed remote-helper manifest/);
    writeManifest([{ os: 'darwin', arch: 'arm64' }]);
    expect(() => refreshHelperManifest(app)).toThrow(/Malformed binary entry/);
  });

  it("refreshes every entry's sha256 to the final bytes (signing changes them)", async () => {
    const { refreshHelperManifest } = await import('../../../scripts/sign-macos.mjs');
    const files = {
      'helper-0.1.0-linux-amd64': 'linux amd64 bytes',
      'helper-0.1.0-darwin-arm64': 'darwin arm64 bytes AFTER signing',
    };
    for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dist, name), bytes);
    writeManifest([
      { os: 'linux', arch: 'amd64', filename: 'helper-0.1.0-linux-amd64', sha256: 'stale' },
      { os: 'darwin', arch: 'arm64', filename: 'helper-0.1.0-darwin-arm64', sha256: 'stale' },
    ]);
    refreshHelperManifest(app);
    const manifest = JSON.parse(readFileSync(join(dist, 'manifest.json'), 'utf8')) as {
      version: string;
      binaries: Array<{ filename: string; sha256: string }>;
    };
    expect(manifest.version).toBe('0.1.0'); // everything else is preserved
    for (const entry of manifest.binaries) {
      const expected = createHash('sha256')
        .update(files[entry.filename as keyof typeof files])
        .digest('hex');
      expect(entry.sha256).toBe(expected);
    }
  });
});
