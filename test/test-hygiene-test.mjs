/**
 * Every test that can create a Lite session must isolate its binding directory.
 *
 * `dfir_open` (and `new LiteFlow(...)` + `bind()`) persists a session binding
 * under `<DSH_HOME>/profiles/<profile>/data/dfir-lite-bindings/`. A test that
 * does not redirect `DFIR_BINDINGS_DIR` therefore writes into the *real* profile
 * of whoever runs the suite, and nothing ever cleans it up: 145 stray bindings
 * had accumulated in this machine's desktop profile, pointing at long-deleted
 * temp case dirs. The damage is invisible — a binding still resolves by session
 * id, so the only symptom is that the profile slowly fills with noise — which is
 * exactly why it needs a mechanical check rather than a code review.
 *
 * This is a source-level assertion on purpose: the failure it prevents is an
 * omission (forgetting the override), and a behavioural test would have to run
 * the offending test to notice.
 */
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `URL.pathname` is `/E:/...` on Windows and would produce `E:\E:\...` when
// joined; fileURLToPath is the only portable conversion.
const TEST_DIR = fileURLToPath(new URL('.', import.meta.url));
const SUPPORT = new Set([
  'host-runtime.mjs',
  'mock-tools.mjs',
  'register-stub.mjs',
  'stub-loader.mjs',
  'preconditions.mjs',
  'helpers',
]);

/**
 * Files that can write a session binding.
 *
 * This used to discriminate on "is the test Lite?", because only the Lite mode
 * kept a binding — a Pro-mode `dfir_open` wrote nothing, so keying on `dfir_open`
 * alone produced three false positives. With ONE preset there is only one
 * runtime, and that runtime always binds: every `dfir_open` writes a binding now.
 * The discriminator is therefore just `dfir_open` (or an explicit scope/flow
 * construction), and the old lite-ness test would miss every migrated test.
 */
const CREATES_FLOW = [/new LiteFlow\b/, /createLiteRuntime\b/, /dfir_scope\b/, /dfir_open\b/];
/** Opening a case is what persists a binding. */
const OPENS_CASE = /dfir_open|new LiteFlow\b|dfir_scope\b/;

const entries = await readdir(TEST_DIR, { withFileTypes: true });
const files = entries
  .filter((e) => e.isFile() && e.name.endsWith('.mjs') && !SUPPORT.has(e.name))
  .map((e) => e.name)
  .sort();

const offenders = [];
for (const file of files) {
  const source = await readFile(join(TEST_DIR, file), 'utf8');
  // Both halves are still required: registering tools without opening a case
  // writes nothing.
  const creates = CREATES_FLOW.some((re) => re.test(source)) && OPENS_CASE.test(source);
  if (!creates) continue;
  if (!/process\.env\.DFIR_BINDINGS_DIR\s*=/.test(source)) offenders.push(file);
}

assert.deepEqual(
  offenders,
  [],
  `these tests create Lite sessions without isolating DFIR_BINDINGS_DIR, so they write into the live profile:\n  ${offenders.join('\n  ')}\nAdd: process.env.DFIR_BINDINGS_DIR = join(dir, 'bindings'); after creating their temp dir.`,
);

// Guard the guard: if the pattern list ever stops matching anything, this test
// would pass vacuously while the real file it cares about changed shape.
const flowUsers = [];
for (const file of files) {
  const source = await readFile(join(TEST_DIR, file), 'utf8');
  if (/dfir_open/.test(source)) flowUsers.push(file);
}
assert.ok(
  flowUsers.length >= 5,
  `expected several tests to exercise dfir_open; only found ${flowUsers.length} (${flowUsers.join(', ')}) — the detector above may have gone stale`,
);


// ── second leak: the DSH wiki ────────────────────────────────────────────────
// `dfir_report` runs auto experience capture. In Pro mode `autoEvolveCase()`
// calls `ingestCase()` + `addPattern()`, which write under `wikiRoot()`; in
// Lite mode `captureLiteExperience()` writes into the case dir instead, so only
// Pro needs this. Six wiki files (a case manifest and its patterns, `caseDir`
// pointing at a long-deleted `%TEMP%\dfir-e2e3-*`) had accumulated in the live
// profile from an unisolated report test. Either redirect `DFIR_WIKI_DIR` or
// set `DFIR_AUTO_EVOLVE=0` to switch the capture off entirely.
const REPORTS = /dfir_report/;
const wikiOffenders = [];
for (const file of files) {
  const source = await readFile(join(TEST_DIR, file), 'utf8');
  if (!REPORTS.test(source)) continue;
  if (/process\.env\.DFIR_WIKI_DIR\s*=/.test(source)) continue;
  if (/process\.env\.DFIR_AUTO_EVOLVE/.test(source)) continue;
  wikiOffenders.push(file);
}
assert.deepEqual(
  wikiOffenders,
  [],
  `these tests call dfir_report without redirecting DFIR_WIKI_DIR (and without DFIR_AUTO_EVOLVE=0), so auto experience capture writes case patterns into the live profile wiki:\n  ${wikiOffenders.join('\n  ')}\nAdd: process.env.DFIR_WIKI_DIR = join(dir, 'wiki'); after creating their temp dir.`,
);

// Guard the guard for the wiki half too.
const reporters = [];
for (const file of files) {
  const source = await readFile(join(TEST_DIR, file), 'utf8');
  if (REPORTS.test(source)) reporters.push(file);
}
assert.ok(
  reporters.length >= 3,
  `expected several tests to call dfir_report; only found ${reporters.length} — the wiki detector above may have gone stale`,
);

// ── third leak: a test that never actually asserts ──────────────────────────
// Four files used to end with `console.log('skip: ...'); process.exit(0)` and
// the runner counts /^SKIP / (upper case) as skipped — so they were reported as
// PASS while asserting nothing. Two more (`runtime-exports`, `host-smoke-v41`)
// only printed diagnostic values. A green suite that includes tests which
// cannot fail is worse than a smaller honest one, because it makes the green
// misleading. This check keeps that class from coming back.
const SUPPORT_MODULES = new Set([...SUPPORT, 'strata-adapter.mjs']);

/**
 * Files that are measurement harnesses, not tests.
 *
 * Both emit raw output for a human to read (`MODEL_REPLY`, `BENCH_RESULT`) and
 * are gated behind a live Strata endpoint that this machine does not run. They
 * cannot carry a verdict: the assertion would have to be invented, then never
 * exercised locally, which is the same trap this whole check exists to close.
 * They stay listed here by name so a new file cannot join them silently.
 */
const LIVE_HARNESSES = new Set(['bench-strata-v41.mjs', 'strata-smoke.mjs']);
const skipOffenders = [];
const silentOffenders = [];
for (const file of files) {
  if (SUPPORT_MODULES.has(file)) continue;
  const source = await readFile(join(TEST_DIR, file), 'utf8');
  // A self-declared skip must use the helper, or say SKIP in upper case.
  const lowerSkip = /console\.log\(\s*[`'"](skip|skipped|SKIP:)/.test(source);
  const usesHelper = /\bskip\(/.test(source) && /from '\.\/preconditions\.mjs'/.test(source);
  if (lowerSkip && !usesHelper) skipOffenders.push(file);
  // Executable tests must be able to fail. Support modules and live-endpoint
  // harnesses are excluded above; everything else needs a real assertion.
  if (LIVE_HARNESSES.has(file)) continue;
  // Recognise real assertions plus the `check(name, ok/*,*/)` + `failures`
  // counter harness that several tests use (it exits non-zero on any FAIL, so it
  // can fail; the detector must not flag it as assertion-free).
  const hasAssert = /\bassert\b|\bdeepEqual\(|\bprocess\.exitCode\s*=/.test(source);
  const hasCheckHarness = /\bcheck\(/.test(source) && /\bfailures\b/.test(source);
  const canFail = hasAssert || hasCheckHarness;
  if (!canFail) silentOffenders.push(file);
}
assert.deepEqual(
  skipOffenders,
  [],
  `these tests self-report a skip without the SKIP helper, so the runner counts them as PASS:\n  ${skipOffenders.join('\n  ')}\nUse: import { skip } from './preconditions.mjs'; skip('reason')`,
);
assert.deepEqual(
  silentOffenders,
  [],
  `these executable tests contain no assertion at all, so they pass no matter what breaks:\n  ${silentOffenders.join('\n  ')}\nAdd assertions, or list the file in tools/run-tests.mjs NOT_TESTS if it is a support module.`,
);

console.log(
  `test hygiene OK: ${flowUsers.length} tests exercise dfir_open with isolated bindings, ${reporters.length} call dfir_report with isolated wiki, no skip-as-pass or assertion-free tests`,
);
