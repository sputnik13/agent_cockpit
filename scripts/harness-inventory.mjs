#!/usr/bin/env node
// List the protocol and SDK surfaces the harness inventory
// (docs/design/agent-harness-inventory.md) covers, so a refresh can diff the
// installed versions against the tables. Reads files only: it starts no
// harness, makes no model call and needs no dependency.
//
// Usage (see the inventory's "How to refresh this inventory"):
//   node scripts/harness-inventory.mjs \
//     --codex-ts <dir from `codex app-server generate-ts --out`> \
//     --codex-ts-experimental <dir from `generate-ts --experimental --out`> \
//     --sdk-dts node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts
// Any of the three may be left out; its sections are skipped.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key?.startsWith('--') || value === undefined) {
      throw new Error(`expected --flag value pairs, got "${key ?? ''}"`);
    }
    out[key.slice(2)] = value;
  }
  return out;
}

/** `method -> params type` of one generated union (ClientRequest, ServerRequest, ServerNotification). */
function codexMethods(dir, file) {
  const path = join(dir, `${file}.ts`);
  if (!existsSync(path))
    throw new Error(`${path} not found: run codex app-server generate-ts first`);
  const src = readFileSync(path, 'utf8');
  const re = /"method": "([^"]+)"(?:, id: RequestId)?(?:, "?params"?\??: ([^,}]+))?/g;
  const out = new Map();
  for (const m of src.matchAll(re)) out.set(m[1], (m[2] ?? 'none').trim());
  return out;
}

function printCodex(stableDir, experimentalDir) {
  for (const file of [
    'ClientRequest',
    'ServerRequest',
    'ServerNotification',
    'ClientNotification',
  ]) {
    const stable = stableDir ? codexMethods(stableDir, file) : new Map();
    const experimental = experimentalDir ? codexMethods(experimentalDir, file) : new Map();
    const all = new Map([...stable, ...experimental]);
    console.log(
      `\n## Codex ${file}: ${stable.size} stable, ${[...all.keys()].filter((k) => !stable.has(k)).length} experimental-only`,
    );
    for (const [method, params] of [...all].sort(([a], [b]) => a.localeCompare(b))) {
      console.log(`${stable.has(method) ? '  ' : 'X '}${method}\t${params}`);
    }
  }
}

/** The body of `export declare <kind> <name>` up to its closing brace at column 0. */
function block(src, header) {
  const start = src.indexOf(header);
  if (start < 0) return '';
  const end = src.indexOf('\n}', start);
  return src.slice(start, end < 0 ? undefined : end);
}

function printSdk(path) {
  const src = readFileSync(path, 'utf8');
  const query = [
    ...block(src, 'export declare interface Query ').matchAll(/^ {4}([A-Za-z_]+)[<(]/gm),
  ].map((m) => m[1]);
  console.log(`\n## Claude SDK Query methods (${query.length})\n${query.join('\n')}`);
  const fns = [...src.matchAll(/^export declare function ([A-Za-z_]+)/gm)].map((m) => m[1]);
  console.log(`\n## Claude SDK module functions (${fns.length})\n${fns.join('\n')}`);
  const options = [
    ...block(src, 'export declare type Options = {').matchAll(/^ {4}([A-Za-z_]+)\??:/gm),
  ].map((m) => m[1]);
  console.log(`\n## Claude SDK query() options (${options.length})\n${options.join('\n')}`);
  const union = /export declare type SDKMessage = ([^;]+);/.exec(src)?.[1] ?? '';
  const variants = union
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);
  console.log(`\n## Claude SDK SDKMessage variants (${variants.length})`);
  for (const name of variants) {
    const body =
      block(src, `export declare type ${name} = `) || block(src, `declare type ${name} = `);
    const type = /type: '([a-z_]+)'/.exec(body)?.[1] ?? '?';
    const subtype = /^ {4}subtype: '([a-z_]+)'/m.exec(body)?.[1];
    console.log(`${name}\t${type}${subtype ? `/${subtype}` : ''}`);
  }
  for (const name of ['HOOK_EVENTS', 'BUILTIN_TOOL_NAMES']) {
    const list =
      new RegExp(`export declare const ${name}: readonly \\[([^\\]]+)\\]`).exec(src)?.[1] ?? '';
    const items = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    console.log(`\n## Claude SDK ${name} (${items.length})\n${items.join(' ')}`);
  }
  for (const name of ['PermissionMode', 'EffortLevel', 'SettingSource']) {
    console.log(
      `\n## Claude SDK ${name}: ${new RegExp(`export declare type ${name} = ([^;]+);`).exec(src)?.[1] ?? '?'}`,
    );
  }
}

const opts = args(process.argv.slice(2));
if (opts['codex-ts'] || opts['codex-ts-experimental'])
  printCodex(opts['codex-ts'], opts['codex-ts-experimental']);
if (opts['sdk-dts']) printSdk(opts['sdk-dts']);
if (!opts['codex-ts'] && !opts['codex-ts-experimental'] && !opts['sdk-dts']) {
  console.error('nothing to list: pass --codex-ts, --codex-ts-experimental and/or --sdk-dts');
  process.exitCode = 2;
}
