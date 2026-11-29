/**
 * failure-test.mjs — failure classification contract.
 *
 * The load-bearing assertion is `environment` beating `evidence`: a real case
 * reported "文件损坏/分段缺失" for an absent path, and the model spent the next
 * steps inspecting EWF segments instead of fixing the mount.
 */
import assert from 'node:assert/strict';

import { classifyFailure, FAILURE_CLASSES, failureLine } from '../lib/failure.js';

let passed = 0;
function ok(name, fn) {
  try { fn(); passed += 1; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}: ${e.message}`); throw e; }
}

// ── the mis-attribution that motivated this module ─────────────────────────
ok('an absent path is environment, not a corrupt file', () => {
  const r = classifyFailure(new Error('dfir_mount mount 失败：E01 打开失败：No such file or directory: /mnt/a/PC.E01'));
  assert.equal(r.cls, 'environment');
  assert.match(r.hint, /不要去怀疑检材|不是检材问题/);
});

ok('environment outranks a concurrent corruption wording', () => {
  // The exact real-world shape: a generic EWF message PLUS an ENOENT cause.
  const r = classifyFailure('文件损坏/分段缺失: ENOENT /mnt/a/x.E01');
  assert.equal(r.cls, 'environment', 'the absent path explains the parse failure');
});

ok('a genuinely corrupt file is evidence', () => {
  const r = classifyFailure('ewfinfo: invalid header magic, unsupported EWF variant');
  assert.equal(r.cls, 'evidence');
  assert.match(r.hint, /换解析路径|blocked/);
});

// ── quota never retries ────────────────────────────────────────────────────
ok('quota is classified and not retried', () => {
  for (const msg of ['429 Too Many Requests', 'insufficient_quota', '额度不足', 'invalid api key']) {
    const r = classifyFailure(msg);
    assert.equal(r.cls, 'quota', msg);
    assert.equal(r.retry, false, `${msg} must not retry`);
  }
});

// ── transient is the only retryable class ──────────────────────────────────
ok('transient retries exactly once', () => {
  const r = classifyFailure('ETIMEDOUT while reading');
  assert.equal(r.cls, 'transient');
  assert.equal(r.retry, true);
});

ok('no other class retries', () => {
  for (const msg of ['ENOENT /x', 'unsupported format', '429', 'bad argument']) {
    assert.equal(classifyFailure(msg).retry, false, msg);
  }
});

// ── usage is the fallback, and it is actionable ────────────────────────────
ok('an unrecognised message falls back to usage', () => {
  const r = classifyFailure(new Error('questionId is required'));
  assert.equal(r.cls, 'usage');
  assert.match(r.hint, /参数/);
});

// ── shape robustness ──────────────────────────────────────────────────────
ok('accepts a string, an Error, and a tool-result object', () => {
  assert.equal(classifyFailure('ENOENT').cls, 'environment');
  assert.equal(classifyFailure(new Error('ENOENT')).cls, 'environment');
  assert.equal(classifyFailure({ stderr: 'ENOENT x' }).cls, 'environment');
  assert.equal(classifyFailure(null).cls, 'usage', 'no message at all must not throw');
});

ok('carries the tool name through', () => {
  assert.equal(classifyFailure('ENOENT', { tool: 'dfir_mount' }).tool, 'dfir_mount');
});

ok('every class is declared', () => {
  for (const r of [classifyFailure('429'), classifyFailure('ENOENT'), classifyFailure('corrupt'),
    classifyFailure('timeout'), classifyFailure('x')]) {
    assert.ok(FAILURE_CLASSES.includes(r.cls), `${r.cls} must be declared`);
  }
});

// ── the one-line prefix is short enough to prepend to any result ───────────
ok('failureLine is a compact tag', () => {
  const line = failureLine(classifyFailure('ENOENT /mnt/a/x'));
  assert.match(line, /^\[环境\]/);
  assert.ok(line.length < 90, `prefix must stay short, got ${line.length}`);
});

console.log(`\nfailure test OK (${passed} assertions)`);