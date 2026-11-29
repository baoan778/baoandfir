/**
 * Best-effort boot diagnostics shared by both plugin entries.
 *
 * The plugin has two entry points in one package:
 *   - the package root (`lib/index.js`): the profile-level UI row (Fetch routes;
 *     its `exports["./client"]` browser half is attributed to that row);
 *   - `lib/preset-entry.js`: the per-preset row that registers tools, the
 *     prompt section and the skill provider.
 *
 * Isolation: this file is the first thing a human reads to decide whether the
 * plugin loaded, so only a real host boot may append to it. Unit tests import
 * the preset entry directly and call `apply()` with a fake ctx; without this
 * guard they interleave fake `preset:model-class:unknown` and
 * `Lite v4 requires the official tools.guard API` lines into the same timeline
 * as the live install (observed 2026-11-26, and it made a healthy install look
 * broken). A process whose entry script lives under this package's `test/`
 * directory, or that runs the suite runner, is therefore a no-op.
 *
 * Overrides: `DFIR_BOOT_LOG=on` forces the log on (debugging a test),
 * `DFIR_BOOT_LOG=off` forces it off (CI, ad-hoc probes).
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { dshHome } from './dsh-home.js';

const TEST_ROOT = resolve(fileURLToPath(new URL('../test/', import.meta.url)));
const SUITE_RUNNER = resolve(fileURLToPath(new URL('../tools/run-tests.mjs', import.meta.url)));

const OFF = new Set(['off', '0', 'false', 'no']);
const ON = new Set(['on', '1', 'true', 'yes']);

/**
 * Whether this process is allowed to append to the shared boot timeline.
 *
 * Evaluated per call rather than cached: a test may flip `DFIR_BOOT_LOG` after
 * importing the preset entry, and the env override should win immediately.
 */
export function bootLogEnabled() {
  const configured = String(process.env.DFIR_BOOT_LOG ?? '').trim().toLowerCase();
  if (OFF.has(configured)) return false;
  if (ON.has(configured)) return true;
  // A host started with `--eval` has no script path in argv[1]; that is a real
  // boot, not a test, so it stays enabled.
  const entry = process.argv[1];
  if (!entry) return true;
  let resolved;
  try {
    resolved = resolve(entry);
  } catch {
    return true;
  }
  return (
    resolved !== SUITE_RUNNER &&
    resolved !== TEST_ROOT &&
    !resolved.startsWith(TEST_ROOT + sep)
  );
}

export function bootLog(stage, error) {
  if (!bootLogEnabled()) return;
  try {
    const home = dshHome();
    mkdirSync(home, { recursive: true });
    // One line per event: the file is a boot timeline, so a stack trace must not
    // dump every frame into it. Keep the first frame (the useful one) and the
    // message; the full stack stays in the host log.
    const detail = error
      ? String(error.stack || error.message || error)
          .split('\n')
          .slice(0, 2)
          .map((line) => line.trim())
          .filter(Boolean)
          .join(' | ')
      : 'ok';
    appendFileSync(
      join(home, 'baoandfir-boot.log'),
      `[${new Date().toISOString()}] ${stage}: ${detail.replace(/\s+/g, ' ')}\n`,
      'utf8',
    );
  } catch {
    // diagnostics must never break plugin loading
  }
}
