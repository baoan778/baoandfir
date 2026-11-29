#!/usr/bin/env node
/**
 * One command for the real-evidence acceptance run.
 *
 * Three tests need actual evidence and cannot run in the default suite:
 *   - live-case-test:       evidence access, read-only bind, board, answer path
 *   - live-session-e2e:     the whole session chain through the real Host runtime
 *   - local-evidence-smoke: a real case directory (triage/gate/checkpoint/media)
 *
 * They SKIP when the evidence is absent, which is right for `run-tests.mjs` and
 * wrong for an acceptance job: a green run that tested nothing is the failure
 * mode this repository has hit four times. So this runner:
 *   - builds the case directory the smoke test needs (via dfir_open) when it is
 *     not provided;
 *   - treats any `SKIP ` from the three tests as a failure unless --allow-skip.
 *
 * Usage:
 *   node tools/live-e2e.mjs                       # requires evidence, fails on SKIP
 *   node tools/live-e2e.mjs --allow-skip          # local box without evidence
 *   DFIR_LIVE_EVIDENCE=<E01> DFIR_LIVE_QUESTIONS=<题目.txt> node tools/live-e2e.mjs
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const allowSkip = process.argv.includes('--allow-skip');

const EVIDENCE = process.env.DFIR_LIVE_EVIDENCE || 'E:\\Evidence\\2-计算机检材\\PC.E01';
const QUESTIONS = process.env.DFIR_LIVE_QUESTIONS || 'E:\\Evidence\\题目.txt';

function fail(message) {
  console.error(`live-e2e FAILED: ${message}`);
  process.exit(1);
}

if (!existsSync(EVIDENCE)) {
  if (allowSkip) {
    console.log(`SKIP live-e2e: evidence not present (${EVIDENCE})`);
    process.exit(0);
  }
  fail(`evidence not present (${EVIDENCE}); set DFIR_LIVE_EVIDENCE or pass --allow-skip`);
}

const results = [];

async function step(name, file, args, env = {}) {
  const started = Date.now();
  let out = '';
  let code = 0;
  try {
    const r = await run(process.execPath, [join(ROOT, file), ...args], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      maxBuffer: 32 * 1024 * 1024,
    });
    out = `${r.stdout}${r.stderr}`;
  } catch (error) {
    out = `${error.stdout || ''}${error.stderr || ''}`;
    code = error.code ?? 1;
  }
  const skipped = /^SKIP /m.test(out);
  const status = skipped ? 'SKIP' : code === 0 ? 'PASS' : 'FAIL';
  results.push({ name, status, ms: Date.now() - started, out });
  const tail = out.trim().split('\n').filter((line) => line && !line.startsWith('  ok ')).slice(-2).join(' | ');
  console.log(`${status.padEnd(5)} ${name} (${Date.now() - started} ms)${tail ? ` — ${tail.slice(0, 180)}` : ''}`);
}

/** Build a case directory from the real evidence + question sheet, via dfir_open. */
async function makeCase() {
  const dir = mkdtempSync(join(tmpdir(), 'dfir-live-case-'));
  const script = `
import { readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { registerTools } from ${JSON.stringify(new URL('../lib/tools.js', import.meta.url).href)};
const evidence = process.env.DFIR_LIVE_EVIDENCE;
const questionsFile = process.env.DFIR_LIVE_QUESTIONS;
const out = process.env.DFIR_LIVE_CASE_OUT;
mkdirSync(out, { recursive: true });
const text = readFileSync(questionsFile, 'utf8');
const start = text.indexOf('计算机取证');
const seg = start >= 0 ? text.slice(start, start + 8000) : text.slice(0, 8000);
const questions = [...seg.matchAll(/^(\\d+)\\.请分析计算机检材，(.+?)【答案格式：(.+?)】\\s*$/gm)]
  .map((m) => ({ id: 'C' + m[1], text: m[2].trim() + '【答案格式：' + m[3].trim() + '】', topic: 'computer' }));
if (!questions.length) throw new Error('no computer questions parsed from ' + questionsFile);
const registered = [];
registerTools({ tools: { guard() { return () => {}; }, register(d) { registered.push(d); return () => {}; } }, get() { return undefined; } }, { modelClass: 'online', budget: { output: 4000, state: 2500 } });
const open = registered.find((d) => d.name === 'dfir_open');
const res = await open.execute({ caseName: 'live-e2e', scenario: 'competition', evidence: [{ path: evidence, kind: 'computer' }], questions, caseDir: join(out, 'case') }, { agent: undefined, signal: undefined });
if (!res.caseDir) throw new Error('dfir_open did not report a caseDir');
console.log(res.caseDir);
`;
  const r = await run(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: ROOT,
    env: { ...process.env, DFIR_LIVE_EVIDENCE: EVIDENCE, DFIR_LIVE_QUESTIONS: QUESTIONS, DFIR_LIVE_CASE_OUT: dir },
    maxBuffer: 16 * 1024 * 1024,
  });
  const caseDir = r.stdout.trim().split('\n').pop();
  if (!caseDir || !existsSync(join(caseDir, 'case.json'))) {
    throw new Error(`case directory was not created (${caseDir || 'no output'})`);
  }
  return { dir, caseDir };
}

const evidence = process.env.DFIR_LIVE_EVIDENCE;
const questions = process.env.DFIR_LIVE_QUESTIONS;
process.env.DFIR_LIVE_EVIDENCE = EVIDENCE;
process.env.DFIR_LIVE_QUESTIONS = QUESTIONS;

let caseTmp = null;
try {
  console.log(`# evidence: ${EVIDENCE}`);
  console.log(`# questions: ${QUESTIONS}`);

  let caseDir = process.env.DFIR_LOCAL_CASE;
  if (!caseDir || !existsSync(join(caseDir, 'case.json'))) {
    caseTmp = await makeCase();
    caseDir = caseTmp.caseDir;
  }
  console.log(`# case dir: ${caseDir}`);

  await step('live-case-test（检材访问/只读 bind/黑板/答案通道）', 'test/live-case-test.mjs', []);
  await step('live-session-e2e（完整会话链路）', 'test/live-session-e2e.mjs', [], { DFIR_LIVE_E2E: '1' });
  await step('local-evidence-smoke（真实案件目录）', 'test/local-evidence-smoke.mjs', [], { DFIR_LOCAL_CASE: caseDir });
} catch (error) {
  fail(String(error.message || error));
} finally {
  if (caseTmp) {
    try { rmSync(caseTmp.dir, { recursive: true, force: true }); } catch { /* temp cleanup is best effort */ }
  }
  // restore env the runner mutated
  if (evidence === undefined) delete process.env.DFIR_LIVE_EVIDENCE; else process.env.DFIR_LIVE_EVIDENCE = evidence;
  if (questions === undefined) delete process.env.DFIR_LIVE_QUESTIONS; else process.env.DFIR_LIVE_QUESTIONS = questions;
}

const failed = results.filter((r) => r.status === 'FAIL');
const skipped = results.filter((r) => r.status === 'SKIP');
if (failed.length) {
  for (const r of failed) console.error(`\n--- ${r.name} ---\n${r.out.trim().slice(-2000)}`);
  fail(`${failed.length} of ${results.length} steps failed`);
}
if (skipped.length && !allowSkip) {
  fail(`${skipped.length} of ${results.length} steps skipped (${skipped.map((r) => r.name).join(', ')}); a green run must test something`);
}
console.log(`\nlive-e2e OK: ${results.filter((r) => r.status === 'PASS').length}/${results.length} real-evidence steps passed`);