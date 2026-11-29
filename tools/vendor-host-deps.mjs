#!/usr/bin/env node
// Rebuild ./node_modules with the host packages this plugin imports.
//
// Why this exists: the plugin is installed with `link:` from the workspace, so
// Node resolves bare imports from the plugin's real path — the DSH profile's
// own node_modules is not on that path, and `@deepseek-ai/dsh-tools` would be
// invisible without a local copy.
//
// This script reads the host package directly out of the DSH installation:
// either an .asar archive (plain Node is enough — no Electron needed) or an
// already-extracted directory. It always vendors the version the host actually
// runs, so the compiled tool schemas cannot drift from the registry that
// validates them.
//
//   node tools/vendor-host-deps.mjs                     # auto-detect the host
//   node tools/vendor-host-deps.mjs <path-to-asar|dir>  # explicit host package
//   DSH_APP_ASAR=<path> node tools/vendor-host-deps.mjs
//
// Safe to re-run after a DSH upgrade: it replaces only the vendored packages
// and keeps the self-junction at node_modules/baoandfir.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findHost, PROBE } from './host-asar.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const PLUGIN = path.resolve(HERE, '..');
const NM = path.join(PLUGIN, 'node_modules');

/**
 * Roots are every host package this plugin (or its tests) imports by bare
 * specifier. Scanning beats a hand-written list: adding an import can never
 * silently ship a vendored tree that is missing it.
 */
function scanRoots() {
  const roots = new Set(['@deepseek-ai/dsh-tools']);
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        walk(full);
        continue;
      }
      if (!/\.(?:mjs|cjs|js)$/.test(entry.name)) continue;
      const source = fs.readFileSync(full, 'utf8');
      for (const match of source.matchAll(/(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"](@deepseek-ai\/[^'"]+)['"]/g)) {
        const spec = match[1];
        const parts = spec.split('/');
        roots.add(parts.length > 2 ? `${parts[0]}/${parts[1]}` : spec);
      }
    }
  };
  for (const sub of ['lib', 'test', 'tools']) {
    const dir = path.join(PLUGIN, sub);
    if (fs.existsSync(dir)) walk(dir);
  }
  return [...roots].sort();
}

const ROOTS = scanRoots();

const { host, tried } = findHost(process.argv[2]);
if (!host) {
  console.error('cannot find the DSH host package. Tried:');
  console.error(tried.join('\n'));
  console.error('Pass the path explicitly: node tools/vendor-host-deps.mjs <path-to-app.asar|node_modules>');
  process.exit(1);
}
const { reader, modules } = host;

/** Walk the dependency closure of the packages this plugin actually imports. */
function collect(names) {
  const seen = new Map();
  const missing = [];
  const queue = [...names];
  while (queue.length > 0) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    const manifestBuf = reader.read([...modules, ...name.split('/'), 'package.json']);
    if (!manifestBuf) {
      missing.push(name);
      seen.set(name, null);
      continue;
    }
    const manifest = JSON.parse(manifestBuf.toString('utf8'));
    seen.set(name, manifest);
    const deps = { ...(manifest.dependencies ?? {}), ...(manifest.peerDependencies ?? {}) };
    for (const dep of Object.keys(deps)) queue.push(dep);
  }
  return { packages: [...seen].filter(([, m]) => m !== null), missing };
}

const { packages, missing } = collect(ROOTS);

// Replace the previous host copies but keep the self junction.
for (const entry of fs.readdirSync(NM, { withFileTypes: true })) {
  if (entry.name === 'baoandfir') continue;
  fs.rmSync(path.join(NM, entry.name), { recursive: true, force: true });
}

function copyTree(parts, dest) {
  const dir = reader.dir(parts);
  if (!dir) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const name of Object.keys(dir)) {
    const child = [...parts, name];
    const target = path.join(dest, name);
    if (reader.dir(child)) copyTree(child, target);
    else {
      const data = reader.read(child);
      if (data) fs.writeFileSync(target, data);
    }
  }
}

for (const [name, manifest] of packages) {
  copyTree([...modules, ...name.split('/')], path.join(NM, ...name.split('/')));
  void manifest;
}

// Self junction: lets a resolution based at the plugin directory find the
// package by its own name (the preset row uses `baoandfir`).
const self = path.join(NM, 'baoandfir');
if (!fs.existsSync(self)) fs.symlinkSync(PLUGIN, self, 'junction');

const hostTools = JSON.parse(reader.read([...modules, ...PROBE.split('/'), 'package.json']).toString('utf8'));
const vendored = JSON.parse(fs.readFileSync(path.join(NM, ...PROBE.split('/'), 'package.json'), 'utf8'));
console.log(`host: ${host.root}`);
console.log(`host ${PROBE} ${hostTools.version} -> vendored ${packages.length} packages into ${NM}`);
if (vendored.version !== hostTools.version) {
  console.error(`version mismatch: vendored ${vendored.version} but host has ${hostTools.version}`);
  process.exit(1);
}
if (missing.length > 0) console.warn(`not present in host package: ${missing.join(', ')}`);
