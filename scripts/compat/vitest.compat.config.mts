// Vitest config for the previous-build compatibility harness (scripts/compat/previous-build.mjs). One config
// for both the current tree (COMPAT_ROOT = the repository) and an older build's exported tree
// (COMPAT_ROOT = tmp/compat/work/old-<commit>): the aliases point INTO that root, so '@shared/...' is the
// older commit's own shared code. Bare imports (better-sqlite3, vitest) resolve upward to the repository's
// node_modules because every root lives under the repository.
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const root = process.env.COMPAT_ROOT;
const spec = process.env.COMPAT_SPEC;
if (!root || !spec) throw new Error('COMPAT_ROOT and COMPAT_SPEC are required');

export default defineConfig({
  root,
  resolve: {
    alias: {
      '@shared': resolve(root, 'src/shared'),
      '@renderer': resolve(root, 'src/renderer'),
      '@main': resolve(root, 'electron/main'),
    },
  },
  test: { environment: 'node', include: [spec], testTimeout: 60_000, fileParallelism: false },
});
