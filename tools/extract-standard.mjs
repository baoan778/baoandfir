#!/usr/bin/env node
/**
 * Refresh `.standard.patch.yml` — the host `standard` preset that `build.mjs`
 * derives this plugin's preset from — with the copy shipped inside the DSH
 * build that is actually running.
 *
 * Why this exists: `build.mjs` pins a snapshot on purpose (a host upgrade must
 * not silently rewrite hand-verified preset wording), but the documented way to
 * refresh that snapshot was a PowerShell one-liner that needed the Electron
 * binary at one machine-specific path. Once that install moved, the snapshot
 * froze at 0.2.2-rc.3 while the host ran rc.5, and the next derivation produced
 * a preset missing the host's rows. Plain Node reads the asar, so the refresh
 * is one portable command.
 *
 * Usage:
 *   node tools/extract-standard.mjs            # write .standard.patch.yml
 *   node tools/extract-standard.mjs --check    # exit 1 when the snapshot is stale
 *   node tools/extract-standard.mjs <asar|dir> # explicit host package
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findHost } from './host-asar.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const OUT = path.resolve(HERE, '..', '.standard.patch.yml');
const PRESET = ['@deepseek-ai', 'dsh-web-app', 'presets', 'standard.patch.yml'];

const args = process.argv.slice(2);
const check = args.includes('--check');
const explicit = args.find((arg) => !arg.startsWith('--'));
const normalize = (text) => text.replace(/\r\n/g, '\n');
const sha = (text) => createHash('sha256').update(text).digest('hex');

const { host, tried } = findHost(explicit);
if (!host) {
  console.error('cannot find the DSH host package. Tried:');
  console.error(tried.join('\n'));
  console.error('Pass the path explicitly: node tools/extract-standard.mjs <path-to-app.asar|node_modules>');
  process.exit(1);
}

const raw = host.reader.read([...host.modules, ...PRESET]);
if (!raw) {
  host.reader.close();
  console.error(`host package has no ${PRESET.join('/')}`);
  console.error(`  host: ${host.root}`);
  process.exit(1);
}
const text = normalize(raw.toString('utf8'));
const rows = text.split('\n').filter((line) => /^\s*-\s+id:/.test(line)).length;
if (rows < 10) {
  host.reader.close();
  console.error(`refusing to write a ${rows}-row preset; the extracted file does not look like standard.patch.yml`);
  process.exit(1);
}

const current = existsSync(OUT) ? normalize(readFileSync(OUT, 'utf8')) : null;
const same = current === text;
const label = `@deepseek-ai/dsh-tools ${host.manifest.version} (${host.root})`;
host.reader.close();

if (check) {
  if (!same) {
    console.error(`STALE: ${OUT} does not match the running DSH host.`);
    console.error(`  host          : ${label}`);
    console.error(`  host sha256   : ${sha(text)}`);
    console.error(`  snapshot sha  : ${current === null ? '(missing)' : sha(current)}`);
    console.error('  Refresh with: node tools/extract-standard.mjs && node build.mjs');
    process.exit(1);
  }
  console.log(`standard snapshot is current: ${rows} rows, sha256 ${sha(text).slice(0, 12)}…`);
  process.exit(0);
}

if (same) {
  console.log(`unchanged: ${OUT} already matches ${label}`);
  console.log(`  rows ${rows}, sha256 ${sha(text).slice(0, 12)}…`);
  process.exit(0);
}
writeFileSync(OUT, text, 'utf8');
console.log(`wrote ${OUT} from ${label}`);
console.log(`  rows ${rows}, sha256 ${sha(text).slice(0, 12)}…`);
console.log('  Next: node build.mjs   (then review the cordis.patch.yml diff)');