/**
 * MCP servers the user has rejected, by name, read (never written) from where
 * the CLI records it. The CLI leaves these out by itself; this is only so that
 * setup can say so. Managed deny lists are not read.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { repoInfo } from '../repo';

type Json = Record<string, unknown>;

function readJson(path: string): Json {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return v && typeof v === 'object' ? (v as Json) : {};
  } catch {
    return {};
  }
}

const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export function rejectedMcpServers(cwd: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = env['CLAUDE_CONFIG_DIR'];
  const configDir = configured || join(homedir(), '.claude');
  const state = readJson(join(configured || homedir(), '.claude.json'));
  const projects = (state['projects'] ?? {}) as Record<string, Json | undefined>;
  const { real, top, main } = repoInfo(cwd);
  const found = new Set<string>();
  for (const key of new Set([cwd, real, top, main])) {
    const project = key ? projects[key] : undefined;
    for (const n of [...names(project?.['disabledMcpjsonServers']), ...names(project?.['disabledMcpServers'])]) found.add(n);
  }
  const base = top ?? real;
  for (const path of [
    join(configDir, 'settings.json'),
    join(base, '.claude', 'settings.json'),
    join(base, '.claude', 'settings.local.json'),
    join(cwd, '.claude', 'settings.json'),
    join(cwd, '.claude', 'settings.local.json'),
  ]) {
    for (const n of names(readJson(path)['disabledMcpjsonServers'])) found.add(n);
  }
  return [...found].sort();
}
