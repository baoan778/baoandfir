/** Real local 7-Zip + John workflow on newly generated synthetic archives. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerTools } from '../lib/tools.js';
import { validateArchiveListing, extractFiveDigitPassword } from '../lib/lite-archive.js';
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import { resolveSevenZip } from '../lib/tool-paths.js';
const runP = promisify(execFile), seven = resolveSevenZip();
const dir = await mkdtemp(join(tmpdir(), 'dfir-archive-v4-'));
// Session bindings must not land in the live profile: `dfir_open` persists one
// per case under <DSH_HOME>/profiles/<profile>/data/dfir-lite-bindings, so an
// unisolated test leaves test litter in the real profile forever (145 such
// files had accumulated in the desktop profile before this was isolated).
process.env.DFIR_BINDINGS_DIR = join(dir, 'bindings');
try {
  const input = join(dir, 'originals'); await mkdir(input);
  await writeFile(join(input, 'payload.txt'), 'synthetic answer=archive-content-verified\n');
  for (const [file, password] of [['known (样例).zip', '00427'], ['five digits.zip', '00042']]) {
    await runP(seven, ['a', '-tzip', '-mem=ZipCrypto', `-p${password}`, '-y', join(input, file), 'payload.txt'], { cwd: input, timeout: 30000, windowsHide: true });
  }
  const list = []; registerTools({ tools: { guard() { return () => {}; }, register(d) { list.push(d); }, guard() {} }, get() { return { get: () => dir }; } }, { modelClass: 'unknown', liteOptions:{flowOptions:{enforceLeases:false}} });
  const by = Object.fromEntries(list.map(t => [t.name, t]));
  const exec = { agent: { session: { id: 'archive-test' } } };
  const call = async args => {
    const r = await by.dfir_archive.execute(args, exec);
    assert.deepEqual(validateJsonSchemaValue(by.dfir_archive.output.schema, r), []); return r;
  };
  const opened = await by.dfir_open.execute({ caseName: 'synthetic-archives', evidence: [{ path: input, kind: 'directory' }], questions: [{ id:'Q1',text:'五位数字密码？' }] }, exec);
  const known = await call({ action:'digits5',path:join(input,'known (样例).zip'),password:'00427',evidenceRefs:['ev-1'] });
  assert.equal(known.ok, true, JSON.stringify(known)); assert.equal(known.passwordSource, 'supplied'); assert.equal(known.candidateCount, 1);
  assert.match(await readFile(join(known.extracted,'payload.txt'),'utf8'), /archive-content-verified/);
  const cached = await call({ action:'digits5',path:join(input,'known (样例).zip'),evidenceRefs:['ev-1'] });
  assert.equal(cached.cached,true); assert.equal(cached.status,'extracted');
  const bad = await call({ action:'unlock',path:join(input,'five digits.zip'),password:'11111',evidenceRefs:['ev-1'] });
  assert.equal(bad.ok,false); assert.equal(bad.status,'password_verification_failed');
  const cracked = await call({ action:'digits5',path:join(input,'five digits.zip'),timeoutMs:120000,evidenceRefs:['ev-1'] });
  assert.equal(cracked.ok,true,JSON.stringify(cracked)); assert.equal(cracked.password,'00042'); assert.equal(cracked.passwordSource,'digits5');
  assert.match(await readFile(join(cracked.extracted,'payload.txt'),'utf8'), /archive-content-verified/);
  const again = await call({ action:'digits5',path:join(input,'five digits.zip'),evidenceRefs:['ev-1'] }); assert.equal(again.cached,true);
  assert.equal(extractFiveDigitPassword('a.zip:00001:file.txt:a.zip'), '00001');
  assert.throws(() => validateArchiveListing('Path = ../escape.txt\n', 'a.zip'), /unsafe/);
  assert.throws(() => validateArchiveListing('Path = C:\\escape.txt\n', 'a.zip'), /unsafe/);
  assert.throws(() => validateArchiveListing('Path = link\nSymbolic Link = ../target\n', 'a.zip'), /link/);
  const artifacts = join(opened.caseDir,'artifacts','archive');
  const logs = await Promise.all((await readdir(artifacts)).map(async p => readdir(join(artifacts,p))));
  assert.equal(logs.filter(xs => xs.includes('john.log')).length,1,'supplied password and cached results must never launch John');
  console.log('Real archive workflow passed: known key wins; 00042 recovered; test+extract+read; cached rerun does not crack.');
} finally { await rm(dir,{recursive:true,force:true}); }
