// ISSUE-003 / INC-016 regression: a GES mount-view query can fail because the
// vendor's TSK cannot enumerate a volume ("TSK could not enumerate volume 2").
// That is an access-path failure, not "the directory is empty". The tool must
// name the distinction and hand back a sanctioned fallback (dfir_mount →
// dfir_search), which is what the measured session did by hand with wsl -u root.
//
// Run: node test/source-query-fallback-test.mjs
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerTools } from '../lib/tools.js';
import { seedObservation } from './helpers/seed-observation.mjs';

const dir = await mkdtemp(join(tmpdir(), 'dfir-tsk-fallback-'));
process.env.DFIR_BINDINGS_DIR = join(dir, 'bindings');
process.env.DFIR_WIKI_DIR = join(dir, 'wiki');
try {
  const evidence = join(dir, 'PC.E01');
  await writeFile(evidence, 'synthetic E01 fixture, never an actual image');
  await mkdir(join(dir, 'mounted'));

  const gesRunner = async (argv) => {
    if (argv.includes('status')) {
      return { ok: true, stdout: JSON.stringify({ cid: '11', ges_url: 'http://127.0.0.1:8927', evidence_mounts: [{ eid: '7', route: '/evidence_mounts/eid-7', mount_point: join(dir, 'mounted') }] }), stderr: '' };
    }
    if (argv.includes('evidence')) return { ok: true, stdout: JSON.stringify({ evidences: [{ eid: '7', name: 'PC.E01', path: evidence, status: 'complete' }] }), stderr: '' };
    if (argv.includes('/case/')) return { ok: true, stdout: JSON.stringify({ entries: [{ path: '/case/PC.E01', is_dir: true }] }), stderr: '' };
    if (argv.includes('read')) return { ok: true, stdout: argv.some((a) => a.includes('检材信息')) ? `originalPath=${evidence}` : 'OSVersion=Windows 11; row=1', stderr: '' };
    // The mount view fails exactly the way the measured GES did: exit 0 with an
    // error envelope on stdout, which the plugin must treat as a failure.
    if (argv.includes('grep')) return { ok: true, stdout: 'ERROR (grep): TSK could not enumerate volume 2 (NTFS)', stderr: '' };
    return { ok: true, stdout: JSON.stringify({ entries: [{ path: '/evidence_mounts/eid-7/Windows', is_dir: true }] }), stderr: '' };
  };

  const list = [];
  let guard;
  const ctx = {
    tools: { guard(fn) { guard = fn; }, register(d) { list.push(d); } },
    get(name) { return name === 'workingDirectory' ? { get: () => dir } : undefined; },
    on() {},
  };
  registerTools(ctx, { modelClass: 'unknown', liteOptions: { gesRunner } });
  const by = Object.fromEntries(list.map((t) => [t.name, t]));
  const session = { agent: { session: { id: 'tsk-A' } }, signal: undefined };
  const run = async (name, args) => by[name].execute(args, session);

  const opened = await run('dfir_open', {
    caseName: 'tsk-fallback',
    evidence: [{ path: evidence, kind: 'computer' }],
    questions: [{ id: 'Q1', text: '该目录下是否有记录？', evidenceRefs: ['ev-1'] }],
  });
  const caseDir = opened.caseDir;
  await seedObservation(caseDir, { evidenceRef: 'ev-1', tool: 'test:seed', locator: 'row 1', text: 'OSVersion=Windows 11' });
  await run('dfir_source', { action: 'inspect', evidenceRef: 'ev-1' });

  // A normal listing still works through the same channel.
  const ls = await run('dfir_source', { action: 'query', evidenceRef: 'ev-1', command: 'ls', path: '/evidence_mounts/eid-7/Windows' });
  assert.equal(ls.ok, true, JSON.stringify(ls));

  const grep = await run('dfir_source', {
    action: 'query', evidenceRef: 'ev-1', command: 'grep', query: '中华城', syntax: 'regex',
    path: '/evidence_mounts/eid-7/Users/Administrator',
  });
  assert.equal(grep.ok, false);
  assert.equal(grep.tskVolumeEnumerationFailed, true, JSON.stringify(grep).slice(0, 400));
  assert.match(grep.fallback.reason, /不是该目录为空/);
  assert.equal(grep.fallback.evidenceRef, 'ev-1');
  assert.equal(grep.fallback.imagePath, evidence);
  assert.equal(grep.fallback.steps.length, 2);
  assert.match(grep.fallback.steps[0], /dfir_mount action=mount/);
  assert.match(grep.next, /不要据此记录/);
  console.log('GES volume-enumeration fallback OK');
} finally {
  await rm(dir, { recursive: true, force: true });
}