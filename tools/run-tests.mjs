#!/usr/bin/env node
/**
 * Run every test/*.mjs and print one PASS/FAIL/TIMEOUT line per file.
 *
 * The suite has no runner: each file calls process.exit on its own, three of
 * them are support modules (not tests), and mock-tools needs a loader
 * pre-registered. Hard-coding that knowledge into a shell pipeline means every
 * new test is invisible until someone remembers to edit the pipeline, so the
 * rules live here instead.
 */

import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEST_DIR = join(ROOT, 'test');

/**
 * Support modules that are imported by other tests, not run on their own.
 *
 * `strata-adapter.mjs` is here for the same reason as `host-runtime.mjs`: it
 * exports a class three tests import. Running it standalone printed nothing
 * and asserted nothing, yet it was counted as a passing test.
 */
const NOT_TESTS = new Set([
  'host-runtime.mjs',
  'register-stub.mjs',
  'stub-loader.mjs',
  'preconditions.mjs',
  'strata-adapter.mjs',
]);

/** Files that need a loader pre-registered before their bare imports resolve. */
const NEEDS_STUB = new Set(['mock-tools.mjs']);

const TIMEOUT_MS = Number(process.env.BAOANDFIR_TEST_TIMEOUT ?? 300000);

const files = readdirSync(TEST_DIR)
  .filter((f) => f.endsWith('.mjs') && !NOT_TESTS.has(f))
  .sort();

function run(file) {
  return new Promise((resolve) => {
    const args = [];
    if (NEEDS_STUB.has(file)) args.push('--import', './test/register-stub.mjs');
    args.push(join(TEST_DIR, file));
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      // No default distribution: lib/wsl.js resolves the registered WSL distro
      // itself, so pinning one here only worked on the machine it was named
      // after and turned "no WSL here" into a hard failure elsewhere.
      //
      // `DFIR_BOOT_LOG=off`: tests import the preset entry and call apply()
      // with a fake ctx, which used to append fake boot lines to the live
      // `<DSH_HOME>/baoandfir-boot.log`. lib/boot-log.js also refuses writes
      // from any process whose entry script is under test/; this env keeps the
      // guarantee even for a grandchild spawned from `-e`/stdin. An explicit
      // `DFIR_BOOT_LOG=on` still wins (debugging a test).
      env: { DFIR_BOOT_LOG: 'off', ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ file, status: 'TIMEOUT', out });
    }, TIMEOUT_MS);
    child.on('close', (code) => {
      clearTimeout(timer);
      // A test that self-reports SKIP exits 0. Counting it as PASS would claim
      // coverage that never ran, so the runner separates the two explicitly.
      const skipped = code === 0 && /^SKIP /m.test(out);
      resolve({ file, status: skipped ? 'SKIP' : code === 0 ? 'PASS' : 'FAIL', out });
    });
  });
}

const results = [];
const width = Math.max(...files.map((f) => f.length));
for (const file of files) {
  const r = await run(file);
  results.push(r);
  console.log(`${r.status.padEnd(8)} ${file.padEnd(width)}`);
  if (r.status !== 'PASS' && process.env.BAOANDFIR_TEST_VERBOSE) {
    console.log(r.out.split('\n').slice(-25).join('\n'));
  }
}

const pass = results.filter((r) => r.status === 'PASS').length;
const skipped = results.filter((r) => r.status === 'SKIP');
const fail = results.filter((r) => r.status === 'FAIL');
const timeout = results.filter((r) => r.status === 'TIMEOUT');
console.log('');
console.log(`PASS=${pass} SKIP=${skipped.length} FAIL=${fail.length} TIMEOUT=${timeout.length} TOTAL=${results.length}`);
for (const r of skipped) {
  console.log(`  SKIP ${r.file}: ${(r.out.split('\n').find((l) => l.startsWith('SKIP ')) ?? '').slice(5, 150)}`);
}
for (const r of [...fail, ...timeout]) {
  const line = r.out.split('\n').find((l) => /Error|error:|THREW|ENOENT/.test(l)) ?? r.out.split('\n')[0];
  console.log(`  ${r.status} ${r.file}: ${line.trim().slice(0, 160)}`);
}
process.exit(fail.length + timeout.length === 0 ? 0 : 1);
