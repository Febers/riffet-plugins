#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const pluginsRoot = join(root, 'plugins');
const DIR_NAME = /^[a-z0-9][a-z0-9-]*$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHARED_PATHS = [
  'package.json',
  'pnpm-lock.yaml',
  'tsconfig.json',
  'scripts/',
  '.github/workflows/',
];

function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function discoverPlugins() {
  if (!existsSync(pluginsRoot)) return [];
  const list = [];
  for (const entry of readdirSync(pluginsRoot).sort()) {
    const dir = join(pluginsRoot, entry);
    if (!statSync(dir).isDirectory()) continue;
    const manifestPath = join(dir, 'riffet-plugin.json');
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const pkgPath = join(dir, 'package.json');
    const pkg = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, 'utf8')) : undefined;
    const files = walkFiles(dir);
    list.push({
      name: entry,
      dir,
      manifest,
      pkg,
      hasTs: files.some(file => file.endsWith('.ts') || file.endsWith('.tsx')),
      testFiles: files.filter(file => file.endsWith('.test.ts') || file.endsWith('.test.mjs')).sort(),
    });
  }
  return list;
}

function parseArgs(argv) {
  let all = false;
  let changedBase;
  let riffet = 'riffet';
  const names = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--all') all = true;
    else if (arg === '--changed-base') changedBase = argv[++i];
    else if (arg === '--riffet') riffet = argv[++i];
    else if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    else names.push(arg);
  }
  return { all, changedBase, riffet, names };
}

function run(cmd, args, options = {}) {
  return execFileSync(cmd, args, { cwd: root, stdio: 'inherit', ...options });
}

function runCapture(cmd, args, options = {}) {
  return execFileSync(cmd, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
}

function selectTargets(plugins, opts) {
  if (opts.all) return plugins;
  if (opts.names.length) {
    const byName = new Map(plugins.map(p => [p.name, p]));
    return opts.names.map(name => {
      const found = byName.get(name);
      if (!found) throw new Error(`Unknown plugin directory: plugins/${name}`);
      return found;
    });
  }
  if (opts.changedBase) {
    const diff = runCapture('git', ['diff', '--name-only', `${opts.changedBase}...HEAD`])
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
    if (!diff.length) return [];
    if (diff.some(file => SHARED_PATHS.some(prefix => file === prefix || file.startsWith(prefix)))) {
      console.log('Shared config/dependencies changed; checking all plugins.');
      return plugins;
    }
    const touched = new Set();
    for (const file of diff) {
      const match = /^plugins\/([^/]+)\//.exec(file);
      if (match) touched.add(match[1]);
    }
    return plugins.filter(p => touched.has(p.name));
  }
  return plugins;
}

const opts = parseArgs(process.argv.slice(2));
const plugins = discoverPlugins();
if (!plugins.length) throw new Error('No plugins found under plugins/.');

const seenIds = new Map();
const problems = [];
for (const plugin of plugins) {
  if (!DIR_NAME.test(plugin.name)) problems.push(`plugins/${plugin.name}: directory name must match ${DIR_NAME}`);
  const id = plugin.manifest?.id;
  const version = plugin.manifest?.version;
  if (typeof id !== 'string' || !id) problems.push(`plugins/${plugin.name}: manifest missing id`);
  else if (id.startsWith('riffet.')) problems.push(`plugins/${plugin.name}: third-party plugin id "${id}" must not use the reserved "riffet." namespace`);
  else if (seenIds.has(id)) problems.push(`plugins/${plugin.name}: duplicate plugin id "${id}" (already used by plugins/${seenIds.get(id)})`);
  else seenIds.set(id, plugin.name);
  if (typeof version !== 'string' || !SEMVER.test(version)) problems.push(`plugins/${plugin.name}: invalid manifest version "${version}"`);
  if (plugin.pkg?.version && plugin.pkg.version !== version) {
    problems.push(`plugins/${plugin.name}: package.json version (${plugin.pkg.version}) does not match riffet-plugin.json (${version})`);
  }
}
if (problems.length) {
  console.error(`Plugin metadata check failed:\n${problems.map(p => `  - ${p}`).join('\n')}`);
  process.exit(1);
}
console.log(`Metadata OK: ${plugins.length} plugin(s), all IDs unique.`);

const targets = selectTargets(plugins, opts);
if (!targets.length) {
  console.log('No plugins affected by this change.');
  process.exit(0);
}
console.log(`Checking ${targets.length} plugin(s): ${targets.map(p => p.name).join(', ')}`);

if (targets.some(p => p.hasTs)) {
  console.log('\n==> Typecheck');
  run('pnpm', ['exec', 'tsc', '--noEmit']);
}

const testFiles = targets.flatMap(p => p.testFiles);
if (testFiles.length) {
  console.log(`\n==> Tests (${testFiles.length} file(s))`);
  run('pnpm', ['exec', 'tsx', '--test', ...testFiles]);
}

const scratch = mkdtempSync(join(tmpdir(), 'febers-plugins-check-'));
try {
  for (const plugin of targets) {
    console.log(`\n==> Pack & install: ${plugin.name} (${plugin.manifest.id}@${plugin.manifest.version})`);
    const archiveOut = join(scratch, `${plugin.manifest.id}-${plugin.manifest.version}.tgz`);
    const packedOut = runCapture(opts.riffet, ['plugin', 'pack', `plugins/${plugin.name}`, '--out', archiveOut]);
    const lines = packedOut.trim().split('\n').map(line => line.trim()).filter(Boolean);
    const integrity = lines.find(line => line.startsWith('sha256-'));
    if (!integrity || !existsSync(archiveOut)) {
      throw new Error(`plugins/${plugin.name}: pack did not produce archive and integrity hash\n${packedOut}`);
    }
    console.log(`  packed: ${archiveOut} (${integrity})`);

    const stateDir = join(scratch, `state-${plugin.name}`);
    const needsTrust = Boolean(plugin.manifest.requiresTrustedHost || plugin.manifest.contributes?.sharePublisher);
    const installArgs = ['--state-dir', stateDir, 'plugin', 'install', archiveOut, '--yes', ...(needsTrust ? ['--trusted'] : [])];
    const installOut = runCapture(opts.riffet, installArgs);
    if (installOut.trim()) console.log(installOut.trim());
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\nAll ${targets.length} plugin(s) passed.`);
