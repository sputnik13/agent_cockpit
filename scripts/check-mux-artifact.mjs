#!/usr/bin/env node
// `predev` check: `npm run dev` needs a Cockpit mux binary for this machine, because Cockpit mux is the only
// terminal backend. It finds the binary the way the app does (electron/main/providers/local/mux.ts and
// muxArtifacts.ts: the newest `manifest-X.Y.Z.json` in cockpit-mux/dist, its entry for this os and arch) and
// fails fast with the command to run when there is none, instead of an app whose terminals cannot open.
// It reads files only; it builds, starts and changes nothing.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BUILD_COMMAND = 'npm run mux:build';

/**
 * The os and arch names of the mux artifact manifest, mapped as the app maps them (`localBinary` in
 * electron/main/providers/local/mux.ts reads Electron's `process.arch`). The arch of THIS process is the right input:
 * Electron's install picks its binary from the installing Node's arch, so an x64 Node under Rosetta on Apple Silicon
 * runs an x64 Electron that looks for a darwin-amd64 artifact, whatever the hardware is.
 */
export function artifactPlatform(platform = process.platform, arch = process.arch) {
  return { os: platform === 'darwin' ? 'darwin' : 'linux', arch: arch === 'arm64' ? 'arm64' : 'amd64' };
}

/**
 * What to do about a missing artifact. `npm run mux:build` (cockpit-mux/scripts/build-artifacts.sh) builds macOS
 * for arm64 only, so for darwin-amd64 (an x64 Node, usually under Rosetta) building cannot help.
 */
function fixFor({ os, arch }) {
  if (os === 'darwin' && arch === 'amd64') {
    return (
      `\`${BUILD_COMMAND}\` builds no darwin-amd64 artifact (macOS is built for arm64 only); this Node runs as x64 ` +
      '(under Rosetta on Apple Silicon?): use an arm64 Node and reinstall (`npm ci`) so Electron is arm64 too'
    );
  }
  return `run \`${BUILD_COMMAND}\` first (it builds cockpit-mux/dist)`;
}

function newestManifest(dir) {
  const versioned = readdirSync(dir)
    .map((name) => ({ name, version: /^manifest-(\d+)\.(\d+)\.(\d+)\.json$/.exec(name) }))
    .filter((entry) => entry.version !== null)
    .sort((left, right) => {
      for (let index = 1; index <= 3; index += 1) {
        const delta = Number(right.version[index]) - Number(left.version[index]);
        if (delta !== 0) return delta;
      }
      return 0;
    });
  return join(dir, versioned[0]?.name ?? 'manifest.json');
}

/**
 * Why `dir` holds no usable mux binary for `os`-`arch`, or null when it does. The message names the platform and
 * the command that builds the artifact.
 */
export function muxArtifactProblem(dir, { os, arch } = artifactPlatform()) {
  const fix = fixFor({ os, arch });
  const target = `${os}-${arch}`;
  if (!existsSync(dir)) return `no Cockpit mux artifact for ${target}: ${dir} does not exist; ${fix}`;
  let manifestPath;
  let manifest;
  try {
    manifestPath = newestManifest(dir);
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return `no Cockpit mux artifact for ${target}: no readable manifest in ${dir} (${reason}); ${fix}`;
  }
  const entry = Array.isArray(manifest?.binaries)
    ? manifest.binaries.find((binary) => binary?.os === os && binary?.arch === arch)
    : undefined;
  if (!entry || typeof entry.filename !== 'string') {
    const listed = Array.isArray(manifest?.binaries)
      ? manifest.binaries.map((binary) => `${binary?.os}-${binary?.arch}`).join(', ')
      : '';
    return `no Cockpit mux artifact for ${target}: ${manifestPath} lists none (it lists ${listed || 'nothing'}); ${fix}`;
  }
  const binaryPath = join(dir, entry.filename);
  if (!existsSync(binaryPath) || !statSync(binaryPath).isFile())
    return `no Cockpit mux artifact for ${target}: ${binaryPath} (listed in ${manifestPath}) is missing; ${fix}`;
  return null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = fileURLToPath(new URL('../cockpit-mux/dist', import.meta.url));
  const problem = muxArtifactProblem(dir);
  if (problem) {
    console.error(`npm run dev: ${problem}`);
    process.exit(1);
  }
}
