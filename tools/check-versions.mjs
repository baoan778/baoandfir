#!/usr/bin/env node
/**
 * Version consistency: package.json, dsh-plugin.json, README title and the
 * install doc must agree. Three hand-edited copies drift; this makes the drift
 * a failed check instead of a stale landing page.
 *
 * Usage: node tools/check-versions.mjs
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => readFileSync(join(ROOT, file), 'utf8');

const pkg = JSON.parse(read('package.json'));
const plugin = JSON.parse(read('dsh-plugin.json'));
const problems = [];

if (pkg.version !== plugin.version) {
  problems.push(`package.json ${pkg.version} != dsh-plugin.json ${plugin.version}`);
}

const readme = read('README.md');
const readmeVersion = /Lite v[\d.]+ \/ (\d+\.\d+\.\d+)/.exec(readme)?.[1];
if (readmeVersion !== pkg.version) {
  problems.push(`README.md title says ${readmeVersion ?? 'no version'}, package.json says ${pkg.version}`);
}

const install = read('docs/install.md');
const installVersion = /全量包安装说明（(\d+\.\d+\.\d+) \/ 取证 Lite v[\d.]+）/.exec(install)?.[1];
if (installVersion !== pkg.version) {
  problems.push(`docs/install.md title says ${installVersion ?? 'no version'}, package.json says ${pkg.version}`);
}

const changelog = read('CHANGELOG.md');
if (!changelog.includes(`## [${pkg.version}]`)) {
  problems.push(`CHANGELOG.md has no [${pkg.version}] section`);
}

if (problems.length) {
  console.error('version check FAILED:');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`versions OK: ${pkg.version} in package.json / dsh-plugin.json / README / install / CHANGELOG`);