/**
 * The boot log is a diagnostic timeline for the *live* install; a test run must
 * never append to it.
 *
 * Observed 2026-11-26: `node tools/run-tests.mjs` interleaved fake
 * `preset:model-class:unknown` and `Lite v4 requires the official tools.guard
 * API` lines into `<DSH_HOME>/baoandfir-boot.log`, right next to a healthy
 * boot's `preset:model-class:online`. The log is the first thing a human reads
 * to decide whether the plugin loaded, so a contaminated timeline is a false
 * alarm that costs real debugging time.
 *
 * Three behaviours are pinned:
 *   1. a process whose entry script is under `test/` writes nothing;
 *   2. `DFIR_BOOT_LOG=off` writes nothing even from a host-like entry;
 *   3. `DFIR_BOOT_LOG=on` still writes (debugging a test needs the timeline).
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { bootLog, bootLogEnabled } from '../lib/boot-log.js';

const saved = {
  DSH_HOME: process.env.DSH_HOME,
  DFIR_BOOT_LOG: process.env.DFIR_BOOT_LOG,
};

const restore = () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};

const dir = mkdtempSync(join(tmpdir(), 'baoandfir-bootlog-'));
const logFile = join(dir, 'baoandfir-boot.log');

try {
  // 1. This very process is a test: argv[1] points into test/, so the entry
  //    rule alone must keep the production timeline untouched.
  delete process.env.DFIR_BOOT_LOG;
  process.env.DSH_HOME = dir;
  assert.equal(
    bootLogEnabled(),
    false,
    'a test process (argv[1] under test/) must not write the boot log',
  );
  bootLog('preset:isolation-probe', null);
  assert.equal(existsSync(logFile), false, 'no file may be created by a test run');

  // 2. An explicit off wins even where the entry rule would allow writing.
  process.env.DFIR_BOOT_LOG = 'off';
  assert.equal(bootLogEnabled(), false);

  // 3. An explicit on is the escape hatch for debugging a test.
  process.env.DFIR_BOOT_LOG = 'on';
  assert.equal(bootLogEnabled(), true);
  bootLog('preset:isolation-probe', null);
  assert.equal(existsSync(logFile), true, 'DFIR_BOOT_LOG=on must write');
  assert.match(readFileSync(logFile, 'utf8'), /preset:isolation-probe: ok/);

  // 4. An unrecognised value falls back to the entry rule, not to "on".
  process.env.DFIR_BOOT_LOG = 'maybe';
  assert.equal(bootLogEnabled(), false);
} finally {
  restore();
  rmSync(dir, { recursive: true, force: true });
}

console.log('PASS boot log isolation (tests never append to the live timeline)');
