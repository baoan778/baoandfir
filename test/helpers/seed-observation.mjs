/**
 * Test helper: pretend a tool actually ran against an evidence item.
 *
 * The answer gate now demands a recorded observation whose digest/locator the
 * answer can cite, which is exactly what `recordObservation` writes after a real
 * GES query, `dfir_tools run`, or mount. Tests that only exercise *downstream*
 * behaviour (submission, writeup, verification) must not depend on a live
 * commercial suite or on WSL, so they seed the same record shape directly
 * instead of faking the gate.
 *
 * Keep this in sync with `recordObservation` in lib/lite-observation.js: an
 * extra field is harmless, a missing digest/path makes the gate unreachable.
 */
import { createHash } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export const PROVENANCE_INDEX = 'provenance.jsonl';

/**
 * @param {string} caseDir  opened case directory
 * @param {object} [opts]
 * @param {string} [opts.evidenceRef='ev-1']  which ev-N was examined
 * @param {string} [opts.tool='test:seed']    tool identity recorded in the row
 * @param {string} [opts.locator]             path/row/offset the answer may cite
 * @param {string} [opts.text]                simulated tool output (digested)
 * @param {string} [opts.artifactPath]        simulated saved artifact
 * @param {string[]} [opts.paths]             paths the run observed
 * @param {string[]} [opts.tables]            tables/keys/offsets observed
 * @param {string[]} [opts.keys]
 * @param {string[]} [opts.offsets]
 * @returns {Promise<{row:object, digest:string, locator:string}>}
 */
export async function seedObservation(caseDir, opts = {}) {
  const text = String(opts.text ?? 'seeded tool output for tests');
  const digest = createHash('sha256').update(text).digest('hex');
  const row = {
    at: new Date().toISOString(),
    evidenceRef: String(opts.evidenceRef ?? 'ev-1'),
    tool: String(opts.tool ?? 'test:seed'),
    artifactPath: String(opts.artifactPath ?? join(caseDir, 'artifacts', 'observations', 'seeded.json')),
    outputDigest: digest,
    locator: String(opts.locator ?? 'offset 0'),
    ok: true,
    paths: (opts.paths ?? []).slice(0, 20),
    tables: (opts.tables ?? []).slice(0, 20),
    keys: (opts.keys ?? []).slice(0, 20),
    offsets: (opts.offsets ?? []).slice(0, 20),
  };
  await mkdir(caseDir, { recursive: true });
  await appendFile(join(caseDir, PROVENANCE_INDEX), JSON.stringify(row) + '\n', 'utf8');
  return { row, digest, locator: row.locator };
}

/** A basis string that cites the seeded observation, for answer calls. */
export function citableBasis(seed, extra = '') {
  const head = `${seed.locator} sha256 ${seed.digest.slice(0, 16)}`;
  return extra ? `${head}；${extra}` : head;
}
