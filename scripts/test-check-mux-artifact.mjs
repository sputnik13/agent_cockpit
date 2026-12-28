#!/usr/bin/env node
// Contract test for scripts/check-mux-artifact.mjs, the `predev` mux artifact check
// (run: node --test scripts/test-check-mux-artifact.mjs). It writes only under its own temporary directory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';
import { artifactPlatform, muxArtifactProblem } from './check-mux-artifact.mjs';

const base = mkdtempSync(join(tmpdir(), 'ac-check-mux-artifact-'));
after(() => rmSync(base, { recursive: true, force: true }));
const DARWIN = { os: 'darwin', arch: 'arm64' };
let n = 0;

function dist(files) {
  const dir = join(base, `d${n++}`);
  mkdirSync(dir);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}

const manifest = (binaries) => JSON.stringify({ version: '0.1.0', binaries });
const entry = (os, arch, filename) => ({ os, arch, filename, sha256: '0'.repeat(64) });

test('maps the platform as the app does', () => {
  assert.deepEqual(artifactPlatform('darwin', 'arm64'), { os: 'darwin', arch: 'arm64' });
  assert.deepEqual(artifactPlatform('linux', 'x64'), { os: 'linux', arch: 'amd64' });
  assert.deepEqual(artifactPlatform('linux', 'arm64'), { os: 'linux', arch: 'arm64' });
});

test('a missing dist directory fails with the build command and the platform', () => {
  const problem = muxArtifactProblem(join(base, 'absent'), DARWIN);
  assert.match(problem, /npm run mux:build/);
  assert.match(problem, /darwin-arm64/);
});

test('an empty directory, or an unreadable manifest, fails', () => {
  assert.match(muxArtifactProblem(dist({}), DARWIN), /no readable manifest.*npm run mux:build/);
  assert.match(muxArtifactProblem(dist({ 'manifest-0.1.0.json': '{' }), DARWIN), /no readable manifest/);
});

test('a manifest with no entry for this platform fails', () => {
  const dir = dist({ 'manifest-0.1.0.json': manifest([entry('linux', 'amd64', 'cockpit-mux-0.1.0-linux-amd64')]) });
  assert.match(muxArtifactProblem(dir, DARWIN), /lists none \(it lists linux-amd64\); run `npm run mux:build`/);
});

test('an x64 Node on macOS (Rosetta) looks for darwin-amd64, as the x64 Electron it installs does, and is told building will not help', () => {
  // The app maps Electron's process.arch the same way, and Electron's arch follows the installing Node's.
  assert.deepEqual(artifactPlatform('darwin', 'x64'), { os: 'darwin', arch: 'amd64' });
  const dir = dist({
    'manifest-0.1.0.json': manifest([entry('darwin', 'arm64', 'cockpit-mux-0.1.0-darwin-arm64')]),
    'cockpit-mux-0.1.0-darwin-arm64': 'bin',
  });
  const problem = muxArtifactProblem(dir, artifactPlatform('darwin', 'x64'));
  assert.match(problem, /darwin-amd64: .* lists none \(it lists darwin-arm64\)/);
  assert.match(problem, /builds no darwin-amd64 artifact/);
  assert.match(problem, /arm64 Node/);
  assert.doesNotMatch(problem, /run `npm run mux:build` first/);
  assert.match(muxArtifactProblem(join(base, 'absent'), { os: 'darwin', arch: 'amd64' }), /arm64 Node/);
});

test('a listed binary that is not there fails', () => {
  const dir = dist({ 'manifest-0.1.0.json': manifest([entry('darwin', 'arm64', 'cockpit-mux-0.1.0-darwin-arm64')]) });
  assert.match(muxArtifactProblem(dir, DARWIN), /cockpit-mux-0\.1\.0-darwin-arm64 .* is missing/);
});

test('the newest manifest decides, as in the app', () => {
  const older = manifest([entry('darwin', 'arm64', 'cockpit-mux-0.1.0-darwin-arm64')]);
  const newer = manifest([entry('darwin', 'arm64', 'cockpit-mux-0.10.0-darwin-arm64')]);
  const ok = dist({
    'manifest-0.1.0.json': older,
    'manifest-0.10.0.json': newer,
    'cockpit-mux-0.10.0-darwin-arm64': 'bin',
  });
  assert.equal(muxArtifactProblem(ok, DARWIN), null);
  const onlyOlder = dist({
    'manifest-0.1.0.json': older,
    'manifest-0.10.0.json': newer,
    'cockpit-mux-0.1.0-darwin-arm64': 'bin',
  });
  assert.match(muxArtifactProblem(onlyOlder, DARWIN), /0\.10\.0-darwin-arm64 .* is missing/);
});

test('the command exits non-zero exactly when the repository dist has no artifact for this machine', () => {
  const script = fileURLToPath(new URL('./check-mux-artifact.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  const problem = muxArtifactProblem(fileURLToPath(new URL('../cockpit-mux/dist', import.meta.url)));
  assert.equal(result.status, problem ? 1 : 0, result.stderr);
  if (problem) assert.match(result.stderr, /npm run mux:build/);
});
