import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '@playwright/test';

/**
 * Naming projects and giving them windows against the BUILT app (`npm run build`) under Cockpit mux
 * (`project-names.spec.ts`): rename, a new project with a name and a folder (created, and cancelled after a refusal),
 * the empty strip's three create buttons,
 * and a terminal window moved into a project homed on another host (a loopback address nothing listens
 * on; no host is contacted). One worker, serialized: the describe launches its own isolated app
 * (`CallbackRun`).
 *
 * Run: `npm run test:e2e:projects`.
 */
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: ['project-names.spec.ts'],
  // Not ./test-results (untracked and not ignored in this repo).
  outputDir:
    process.env['COCKPIT_E2E_RESULTS_DIR'] ?? join(tmpdir(), 'agent-cockpit-projects-e2e-results'),
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
