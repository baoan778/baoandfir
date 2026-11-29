/**
 * Open-source ges backend (lib/os-ges.js) end-to-end against a real image.
 *
 * The backend exists because the shipped plugin only spoke to GoldenEyes V4, so
 * on a host without that suite every disk-evidence path died at "not found"
 * even though TSK could read the same image perfectly. That claim is only worth
 * something if the virtual-path layer actually returns the file bytes, so this
 * test builds a real ext4 volume inside WSL and drives the same argv surface the
 * tools use: case open -> evidence ls -> ls /case/ -> ls vol -> read -> grep ->
 * glob -> copy.
 *
 * Checks that need nothing but Node (format mapping, evidence keys, root
 * resolution, argv grammar rejections) run first and never skip: they cover the
 * pure functions a missing WSL would otherwise leave untested.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { gesBackend, runGes } from '../lib/ges.js';
import { buildProtocol } from '../lib/protocol.js';
import { evidenceKey, imageFormatOf, osGesProbe, osGesRoot, osGesRun } from '../lib/os-ges.js';
import { probeWslTools } from '../lib/wsl.js';
import { skip } from './preconditions.mjs';

/* ------------------------------------------------------------ pure checks -- */

// Vendor extensions, case-insensitively; anything unknown must fall back to raw
// rather than throwing, because a mistyped sample name must still be tried.
assert.equal(imageFormatOf('C:/cases/disk.E01'), 'ewf');
assert.equal(imageFormatOf('/evidence/mem.ex01'), 'ewf');
assert.equal(imageFormatOf('x.s01'), 'ewf');
assert.equal(imageFormatOf('x.vhd'), 'vhd');
assert.equal(imageFormatOf('x.vpc'), 'vhd');
assert.equal(imageFormatOf('x.vmdk'), 'vmdk');
assert.equal(imageFormatOf('x.qcow2'), 'qcow2');
assert.equal(imageFormatOf('x.raw'), 'raw');
assert.equal(imageFormatOf('x.dd'), 'raw');
assert.equal(imageFormatOf('x.001'), 'raw');
assert.equal(imageFormatOf('x.img'), 'raw');
assert.equal(imageFormatOf('no-extension'), 'raw');
assert.equal(imageFormatOf(undefined), 'raw');
assert.equal(imageFormatOf(null), 'raw');

// One evidence must keep one index no matter how the path was spelled: the
// caller passes Windows paths and the mount view passes POSIX ones.
assert.equal(evidenceKey('E:/cases/disk.img'), evidenceKey('e:\\cases\\disk.img'));
assert.match(evidenceKey('E:/cases/disk.img'), /^[0-9a-f]{16}$/);
assert.notEqual(evidenceKey('E:/cases/a.img'), evidenceKey('E:/cases/b.img'));

// Root resolution: an explicit override must win over the profile default, so a
// test (or a second case store) never writes into the live profile.
const pinnedRoot = join(await mkdtemp(join(tmpdir(), 'dfir-osges-root-')), 'store');
const savedRoot = process.env.DFIR_OSGES_DIR;
process.env.DFIR_OSGES_DIR = pinnedRoot;
assert.equal(osGesRoot(), pinnedRoot);
if (savedRoot === undefined) delete process.env.DFIR_OSGES_DIR;
else process.env.DFIR_OSGES_DIR = savedRoot;
assert.ok(osGesRoot().length > 0);

// Backend pinning is the debugging lever; an unknown value must behave as auto.
const savedBackend = process.env.DFIR_GES_BACKEND;
process.env.DFIR_GES_BACKEND = 'opensource';
assert.equal(gesBackend(), 'opensource');
process.env.DFIR_GES_BACKEND = 'bogus-value';
assert.ok(['vendor', 'opensource'].includes(gesBackend()), 'unknown pin must resolve to a real backend');
if (savedBackend === undefined) delete process.env.DFIR_GES_BACKEND;
else process.env.DFIR_GES_BACKEND = savedBackend;

// The protocol text must name the open-source backend instead of claiming the
// host has no parse layer at all.
const osText = buildProtocol({ available: false, reason: 'not installed' }, { modelClass: 'unknown', teamTools: null, backend: 'opensource' });
assert.match(osText, /开源/);
assert.match(osText, /TSK/);
const noneText = buildProtocol({ available: false, reason: 'not installed' }, { modelClass: 'unknown', teamTools: null, backend: 'none' });
assert.match(noneText, /不可用/);
assert.doesNotMatch(noneText, /TSK 只读视图/);

/* --------------------------------------------------- argv grammar rejects -- */

// An unsupported verb must answer with the supported list, not a bare crash.
const unsupported = await osGesRun(['frobnicate']);
assert.equal(unsupported.ok, false);
assert.equal(unsupported.backend, 'opensource');
assert.match(unsupported.error, /unsupported verb/);
assert.match(unsupported.error, /evidence/);

const noPath = await osGesRun(['evidence', 'ls', '--json']);
assert.equal(noPath.ok, false);
assert.match(noPath.error, /--path is required/);

const missing = await osGesRun(['evidence', 'ls', '--path', join(tmpdir(), 'dfir-does-not-exist.img'), '--json']);
assert.equal(missing.ok, false);
assert.match(missing.error, /does not exist/);

// A path outside the two documented grammars must be refused with the grammar
// in the message: silently answering "empty" would read as "no such data".
const badGrammar = await osGesRun(['ls', '/somewhere/else/', '--json']);
assert.equal(badGrammar.ok, false);
assert.match(badGrammar.error, /\/case\/|\/evidence_mounts\//);

/* ------------------------------------------------------------- real image -- */

const fixtureTools = await probeWslTools(['mkfs.ext4', 'debugfs', 'dd', 'mmls', 'fls', 'icat', 'fsstat']);
const needed = ['mkfs.ext4', 'debugfs', 'dd', 'mmls', 'fls', 'icat', 'fsstat'];
const absent = needed.filter((t) => !fixtureTools[t]?.available);
if (absent.length) skip('WSL 缺少 ' + absent.join('/') + '，无法构建开源后端夹具');
const probe = await osGesProbe({ timeoutMs: 60000 });
if (!probe.ready) skip('开源 ges 后端未就绪：WSL 缺 ' + (probe.missing.join('/') || 'fls/icat/fsstat/mmls'));

const work = await mkdtemp(join(tmpdir(), 'dfir-osges-e2e-'));
const img = join(work, 'whole.img');
const store = join(work, 'store');
const copyDest = join(work, 'copied-config.ini');
process.env.DFIR_OSGES_DIR = store;

const NL = String.fromCharCode(10);
const posix = img.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_m, d) => '/mnt/' + d.toLowerCase());
const build = [
  'set +e',
  'rm -f ' + JSON.stringify(posix),
  'dd if=/dev/zero of=' + JSON.stringify(posix) + ' bs=1M count=8 status=none',
  'mkfs.ext4 -q -F ' + JSON.stringify(posix),
  'printf "alpha,1,hello\nbeta,2,world\n" > ' + JSON.stringify(posix + '.csv'),
  'printf "secret token AKIA-0123456789\nkeep this line\n" > ' + JSON.stringify(posix + '.ini'),
  'debugfs -w -R "mkdir /evidence" ' + JSON.stringify(posix) + ' 2>/dev/null',
  'debugfs -w -R "write ' + posix + '.csv /evidence/report.csv" ' + JSON.stringify(posix) + ' 2>/dev/null',
  'debugfs -w -R "write ' + posix + '.ini /evidence/config.ini" ' + JSON.stringify(posix) + ' 2>/dev/null',
  'rm -f ' + JSON.stringify(posix + '.csv') + ' ' + JSON.stringify(posix + '.ini'),
  'echo "IMG_BYTES=$(stat -c %s ' + JSON.stringify(posix) + ' 2>/dev/null || echo 0)"',
].join(NL);

try {
  const built = await (await import('../lib/wsl.js')).runWslScript(build.split(NL), { timeoutMs: 120000 });
  assert.ok(built.ok && /IMG_BYTES=[1-9]/.test(built.stdout || ''), 'failed to build image: ' + (built.stderr || built.stdout));

  const opened = await osGesRun(['case', 'open', 'osges-e2e', '--json'], { timeoutMs: 60000 });
  assert.equal(opened.ok, true, opened.error || '');
  assert.equal(JSON.parse(opened.stdout).cid, 'osges-e2e');

  const registered = await osGesRun(['evidence', 'ls', '--path', img, '--json'], { timeoutMs: 60000 });
  assert.equal(registered.ok, true, registered.error || '');
  const evidenceRow = JSON.parse(registered.stdout).evidences[0];
  assert.equal(evidenceRow.eid, '1');
  assert.equal(evidenceRow.backend, 'opensource');
  assert.ok(evidenceRow.size > 0, 'evidence size must be the real file size');

  // /case/ is the discovery root the Lite runtime lists first. It carries no
  // eid, so it takes a special case in lsCommand - the one place a refactor
  // silently returns an empty list and the whole case looks unparsed.
  const caseRoot = await osGesRun(['ls', '/case/', '--json'], { timeoutMs: 60000 });
  assert.equal(caseRoot.ok, true, caseRoot.error || '');
  const caseEntries = JSON.parse(caseRoot.stdout).entries;
  assert.equal(caseEntries.length, 1);
  assert.equal(caseEntries[0].path, '/case/1');

  const container = await osGesRun(['ls', '/case/1/', '--json'], { timeoutMs: 120000 });
  assert.equal(container.ok, true, container.error || '');
  const names = JSON.parse(container.stdout).entries.map((e) => e.name);
  assert.ok(names.includes('vol_1'), 'container must expose vol_1, got ' + names.join(','));
  assert.ok(names.includes('检材信息'), 'container must expose the metadata directory, got ' + names.join(','));

  // The metadata CSV is the identity proof of the original path; a wrong cell
  // would make a copied report lie about which evidence it came from.
  const meta = await osGesRun(['read', '/case/1/检材信息/data.csv'], { timeoutMs: 60000 });
  assert.equal(meta.ok, true, meta.error || '');
  assert.match(meta.stdout, /原始路径/);
  // The CSV quotes the path as registered (Windows spelling is legitimate), so
  // compare after normalising separators rather than demanding one spelling.
  assert.ok(
    meta.stdout.replace(/\\/g, '/').includes(img.replace(/\\/g, '/')),
    'data.csv must carry the registered path: ' + meta.stdout,
  );

  const volumeCsv = await osGesRun(['read', '/case/1/检材信息/volumes.csv'], { timeoutMs: 60000 });
  assert.equal(volumeCsv.ok, true, volumeCsv.error || '');
  // fsstat spells the type with a capital ("Ext4"); the exact word is upstream's
  // business, so match case-insensitively instead of freezing one spelling.
  assert.match(volumeCsv.stdout, /ext/i, 'volumes.csv must report the detected filesystem: ' + volumeCsv.stdout);

  const volRoot = await osGesRun(['ls', '/case/1/vol_1/', '--json'], { timeoutMs: 120000 });
  assert.equal(volRoot.ok, true, volRoot.error || '');
  const volNames = JSON.parse(volRoot.stdout).entries.map((e) => e.name);
  assert.ok(volNames.includes('evidence'), 'volume root must list the evidence directory, got ' + volNames.join(','));

  const report = await osGesRun(['read', '/case/1/vol_1/evidence/report.csv'], { timeoutMs: 60000 });
  assert.equal(report.ok, true, report.error || '');
  assert.match(report.stdout, /alpha,1,hello/);
  assert.match(report.stdout, /beta,2,world/);

  // --limit pages over LINES, not bytes: a caller asking for one line of a CSV
  // must get a whole line.
  const firstLine = await osGesRun(['read', '/case/1/vol_1/evidence/report.csv', '--limit', '1'], { timeoutMs: 60000 });
  assert.equal(firstLine.ok, true, firstLine.error || '');
  assert.equal(firstLine.stdout, 'alpha,1,hello');

  // The mount-view spelling must resolve to the same tree: tools are told both.
  const mountView = await osGesRun(['ls', '/evidence_mounts/eid-1/vol_1/', '--json'], { timeoutMs: 120000 });
  assert.equal(mountView.ok, true, mountView.error || '');
  assert.deepEqual(
    JSON.parse(mountView.stdout).entries.map((e) => e.name),
    volNames,
    'mount view and case view must enumerate the same tree',
  );

  const globbed = await osGesRun(['glob', '-p', '*.csv', '--path', '/case/1/vol_1/', '--json'], { timeoutMs: 120000 });
  assert.equal(globbed.ok, true, globbed.error || '');
  const globHits = JSON.parse(globbed.stdout).entries.map((e) => e.path);
  assert.ok(globHits.some((p) => p.endsWith('/evidence/report.csv')), 'glob must find report.csv, got ' + globHits.join(','));

  const grepped = await osGesRun(['grep', 'secret', '--path', '/case/1/vol_1/', '--json'], { timeoutMs: 180000 });
  assert.equal(grepped.ok, true, grepped.error || '');
  const grepData = JSON.parse(grepped.stdout);
  assert.ok(grepData.matches.length > 0, 'grep must find the token in config.ini');
  assert.ok(
    grepData.matches.some((m) => m.path.endsWith('/evidence/config.ini') && /AKIA-0123456789/.test(m.text)),
    'grep must report the matching file and line: ' + JSON.stringify(grepData.matches).slice(0, 300),
  );
  assert.equal(grepData.coverage, 'complete');

  // A keyword search must treat the query literally: '.' is not "any char".
  const literal = await osGesRun(['grep', 'alpha,1', '--syntax', 'keyword', '--path', '/case/1/vol_1/', '--json'], { timeoutMs: 180000 });
  assert.equal(literal.ok, true, literal.error || '');
  assert.ok(JSON.parse(literal.stdout).matches.some((m) => /alpha,1,hello/.test(m.text)));

  // --glob must narrow the walk, not be ignored: search.js passes it on every
  // scoped search, and an ignored glob quietly widens the scan to the whole
  // volume (slower, and hits come from files the caller excluded).
  const scopedHit = await osGesRun(['grep', 'secret', '--path', '/case/1/vol_1/', '--glob', '*.csv', '--json'], { timeoutMs: 180000 });
  assert.equal(scopedHit.ok, true, scopedHit.error || '');
  const scopedData = JSON.parse(scopedHit.stdout);
  assert.equal(
    scopedData.matches.filter((m) => /AKIA-0123456789/.test(m.text)).length,
    0,
    'grep --glob *.csv must not read config.ini: ' + JSON.stringify(scopedData.matches).slice(0, 300),
  );
  const scopedYes = await osGesRun(['grep', 'alpha', '--path', '/case/1/vol_1/', '--glob', '*.csv', '--json'], { timeoutMs: 180000 });
  assert.equal(scopedYes.ok, true, scopedYes.error || '');
  assert.ok(
    JSON.parse(scopedYes.stdout).matches.some((m) => m.path.endsWith('/evidence/report.csv')),
    'grep --glob *.csv must still read report.csv',
  );

  const copied = await osGesRun(['copy', '/case/1/vol_1/evidence/config.ini', '--dest', copyDest, '--json'], { timeoutMs: 60000 });
  assert.equal(copied.ok, true, copied.error || '');
  assert.ok(JSON.parse(copied.stdout).bytes > 0);
  assert.match(await readFile(copyDest, 'utf8'), /AKIA-0123456789/);

  const status = await osGesRun(['status', '--json'], { timeoutMs: 60000 });
  assert.equal(status.ok, true, status.error || '');
  const statusData = JSON.parse(status.stdout);
  assert.equal(statusData.backend, 'opensource');
  assert.match(statusData.backend_note, /不是 OS 挂载点/);
  assert.equal(statusData.evidence_mounts[0].eid, '1');

  // Honest failure paths: a wrong inode/volume must say so, not return empty.
  const noVolume = await osGesRun(['ls', '/case/1/vol_9/', '--json'], { timeoutMs: 60000 });
  assert.equal(noVolume.ok, false);
  assert.match(noVolume.error, /volume 9 does not exist/);

  const noFile = await osGesRun(['read', '/case/1/vol_1/evidence/nope.txt'], { timeoutMs: 60000 });
  assert.equal(noFile.ok, false);
  assert.match(noFile.error, /no such file/);

  const noEvidence = await osGesRun(['ls', '/case/7/vol_1/', '--json'], { timeoutMs: 60000 });
  assert.equal(noEvidence.ok, false);
  assert.match(noEvidence.error, /no evidence with eid 7/);

  // runGes() is what every tool calls: with the vendor suite absent it must
  // route to this backend instead of answering "GoldenEyes not found".
  const routed = await runGes(['status', '--json'], { timeoutMs: 60000 });
  assert.equal(routed.ok, true, routed.error || '');
  assert.equal(routed.backend, 'opensource');

  console.log('os-ges: image -> case -> vol -> read/grep/glob/copy all served by WSL TSK');
  console.log('os-ges test OK');
} finally {
  await rm(work, { recursive: true, force: true }).catch(() => {});
  if (savedRoot === undefined) delete process.env.DFIR_OSGES_DIR;
  else process.env.DFIR_OSGES_DIR = savedRoot;
}
