/**
 * readonly-bind-test.mjs — P0-2s2: separate "may read evidence" from "owns state".
 *
 * The defect is structural. Binding a case used to be one indivisible act, so a
 * section worker had exactly two options:
 *
 *   a) dfir_scope resume  → takes the lead's execution state (epoch++) and the
 *                           lead's next flush throws "superseded";
 *   b) do not bind        → cannot call dfir_answer at all.
 *
 * Real sessions chose (b): one worker did 87 `wsl` calls, 1 `dfir_note` and ZERO
 * `dfir_answer` while the correct answer was already printed on screen.
 *
 * `bind(..., { readonly: true })` grants the evidence manifest without touching
 * `runtime-state.json`, which is the third option these assertions pin down.
 *
 * NOTE: `bind`/`allowed` are closures inside `createLiteRuntime`, so this test
 * drives the real factory rather than importing internals.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createLiteRuntime } from '../lib/lite-runtime.js';
import { flows, flowFor } from '../lib/lite-flow.js';

let passed = 0;
function ok(name, fn) {
  return Promise.resolve().then(fn)
    .then(() => { passed += 1; console.log(`  ok  ${name}`); })
    .catch((e) => { console.error(`  FAIL ${name}: ${e.message}`); throw e; });
}

/** Enough of a plugin context for createLiteRuntime to construct. */
function makeCtx() {
  return { tools: { guard: () => null, register() {} } };
}

const dir = await mkdtemp(join(tmpdir(), 'ro-bind-'));
// Every test that can create a Lite session must isolate its binding directory,
// or `bind()` persists a session binding into the *real* profile of whoever runs
// the suite (and nothing ever cleans it up). See test/test-hygiene-test.mjs.
process.env.DFIR_BINDINGS_DIR = join(dir, 'bindings');

function caseJson() {
  return {
    version: 1, caseId: 'case-ro', caseName: 'ro', scenario: 'competition',
    timezone: 'Asia/Shanghai', createdAt: new Date().toISOString(),
    evidence: [{ id: 'ev-1', path: join(dir, 'PC.E01'), kind: 'computer', sha256: 'a'.repeat(64) }],
    questions: [{ id: 'Q1', text: '测试题' }],
  };
}

/** A fresh runtime + entry, as the runtime builds on first tool use. */
function makeRuntime(sessionId) {
  const lite = createLiteRuntime(makeCtx(), { workspaceOf: () => dir });
  const flow = flowFor(sessionId);
  const entry = { caseDir: '', scope: null, skills: new Set(), inspected: new Set(),
    failures: new Map(), flow, base: dir };
  return { lite, entry, flow };
}

try {
  // ── case on disk ───────────────────────────────────────────────────────
  const c = caseJson();
  await writeFile(join(dir, 'case.json'), JSON.stringify(c), 'utf8');
  // scope.json is written by the first bind; leave it absent to exercise that path.

  // ── the owner (lead) owns the case ─────────────────────────────────────
  const ownerRun = makeRuntime('owner-session');
  await ok('a normal bind takes ownership and writes runtime-state', async () => {
    await ownerRun.lite.bind(ownerRun.entry, dir);
    assert.ok(!ownerRun.entry.readonly, 'a normal bind is not a reader');
    assert.equal(ownerRun.entry.caseDir, dir);
    assert.equal(ownerRun.entry.flow.caseDir, dir, 'a normal bind binds the flow');
    const state = JSON.parse(await readFile(join(dir, 'runtime-state.json'), 'utf8'));
    assert.equal(state.sessionId, 'owner-session');
  });

  const before = JSON.parse(await readFile(join(dir, 'runtime-state.json'), 'utf8'));

  // ── a worker binds READ-ONLY ───────────────────────────────────────────
  const workerRun = makeRuntime('worker-session');
  await ok('a read-only bind leaves the owner runtime-state untouched', async () => {
    await workerRun.lite.bind(workerRun.entry, dir, { readonly: true });
    const after = JSON.parse(await readFile(join(dir, 'runtime-state.json'), 'utf8'));
    assert.equal(after.sessionId, 'owner-session', 'the owner must keep ownership');
    assert.equal(after.epoch, before.epoch, 'a reader must never bump the epoch');
  });

  await ok('a read-only bind is flagged on the entry', async () => {
    assert.equal(workerRun.entry.readonly, true);
  });

  await ok('a read-only bind does NOT bind its own flow', async () => {
    assert.equal(workerRun.entry.flow.caseDir, '', 'the reader has no execution state');
  });

  await ok('the owner can still flush (no epoch conflict)', async () => {
    // This exact call threw "superseded by a newer session" under takeover.
    await ownerRun.flow.flush();
    await ownerRun.flow.flush();
  });

  await ok('the reader still gets the evidence manifest it needs', async () => {
    assert.deepEqual(workerRun.entry.scope.evidence.map((e) => e.id), ['ev-1']);
    assert.equal(workerRun.entry.caseDir, dir, 'path resolution needs caseDir');
  });

  await ok('the reader can resolve evidence paths in scope', async () => {
    const inside = workerRun.lite.allowed(workerRun.entry, join(dir, 'PC.E01'));
    const outside = workerRun.lite.allowed(workerRun.entry, join(dir, 'other.bin'));
    assert.ok(inside, 'the registered evidence must be readable');
    assert.ok(!outside, 'a path that is not evidence must stay out of scope');
  });

  await ok('the reader can attribute a path to its evidenceRef', async () => {
    const binding = workerRun.entry.flow.options.targetBinding?.(join(dir, 'PC.E01'));
    assert.equal(binding?.evidenceRef, 'ev-1', 'targetBinding is what makes answers auditable');
  });

  await ok('two readers on one case do not interfere', async () => {
    const w2 = makeRuntime('worker-2');
    await w2.lite.bind(w2.entry, dir, { readonly: true });
    assert.equal(w2.entry.readonly, true);
    const after = JSON.parse(await readFile(join(dir, 'runtime-state.json'), 'utf8'));
    assert.equal(after.sessionId, 'owner-session');
    await ownerRun.flow.flush();
  });

  await ok('flows stay distinct per session', async () => {
    assert.notEqual(ownerRun.flow, workerRun.flow);
    assert.equal(flows.get('worker-session'), workerRun.flow);
  });

  console.log(`\nreadonly bind test OK (${passed} assertions)`);
} finally {
  for (const id of ['owner-session', 'worker-session', 'worker-2']) flows.delete(id);
  await rm(dir, { recursive: true, force: true });
}