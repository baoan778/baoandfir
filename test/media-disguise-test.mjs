// dfir_media must find images that lie about their extension.
//   node test/media-disguise-test.mjs
//
// Measured on the real image: four files under `Program Files` named
// .xlsx/.jpg/.docx/.rar were ALL PNGs. `indexMedia` filtered purely on
// IMAGE_RE, so three of them were invisible to `dfir_media index` — the session
// was told "no images here" while sitting on four of them, and `read_image`
// refused the original names. Probing the first bytes is the only way to see
// them without opening all 100k files on the volume.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { indexMedia, pickTesseractEngine } from '../lib/media.js';
import { normalizePath, within } from '../lib/lite-runtime.js';
import { resolveWslDistro, wslHostPath } from '../lib/wsl.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]);
const TEXT = Buffer.from('这不是图片，只是一段文本。\n');

const dir = await mkdtemp(join(tmpdir(), 'dfir-media-'));
try {
  // Honest images: found by name, no probe needed.
  await writeFile(join(dir, 'real-photo.png'), PNG);
  await writeFile(join(dir, 'real-photo.jpg'), JPEG);
  // The measured lie: documents that are actually PNGs.
  await writeFile(join(dir, '价格表.xlsx'), PNG);
  await writeFile(join(dir, '合同.docx'), PNG);
  await writeFile(join(dir, 'backup.rar'), PNG);
  await writeFile(join(dir, 'scan.tiff'), JPEG); // .tiff IS an image name; fine
  // Things that must NOT be pulled in.
  await writeFile(join(dir, 'notes.txt'), TEXT);
  await writeFile(join(dir, 'archive.real.zip'), ZIP);
  await writeFile(join(dir, 'no-extension'), PNG); // no claim to contradict
  await mkdir(join(dir, 'sub'));
  await writeFile(join(dir, 'sub', 'inner.xlsx'), PNG);

  const index = await indexMedia(dir);

  // `relative()` yields `sub\inner.xlsx` on Windows; compare on POSIX form so
  // the assertion is about behaviour, not the host separator.
  const byRel = new Map(index.files.map((f) => [f.rel.replaceAll('\\', '/'), f]));
  // Honest images still indexed.
  assert.ok(byRel.has('real-photo.png'), '真实 png 必须被收录');
  assert.ok(byRel.has('real-photo.jpg'), '真实 jpg 必须被收录');
  assert.ok(byRel.has('scan.tiff'), '.tiff 属于图片名，必须被收录');
  // The lies, now visible, each tagged with its real type.
  for (const [rel, kind] of [['价格表.xlsx', 'png'], ['合同.docx', 'png'], ['backup.rar', 'png'], ['sub/inner.xlsx', 'png']]) {
    const item = byRel.get(rel);
    assert.ok(item, `${rel} 伪装成文档的图片必须被索引到`);
    assert.equal(item.extensionMismatch, true, `${rel} 必须标记扩展名不符`);
    assert.equal(item.actual, kind, `${rel} 的真实类型应为 ${kind}`);
  }
  // Non-images stay out even after probing.
  assert.equal(byRel.has('notes.txt'), false, '文本不得被当成图片');
  assert.equal(byRel.has('archive.real.zip'), false, '真 zip 不得被当成图片');
  // A PNG with NO extension is still an image: it must be FOUND (that is the
  // whole point of probing), but `extensionMismatch` means "the name claims
  // something else" and a nameless file claims nothing.
  assert.ok(byRel.has('no-extension'), '无扩展名的真图片必须被找到（这正是探测的意义）');
  assert.equal(byRel.get('no-extension').actual, 'png', '必须报出真实类型，调用方才能另存为正确名字');
  assert.equal(byRel.get('no-extension').extensionMismatch, undefined, '无扩展名不算"说谎"');

  // The index reports the count and a sample, so one call answers
  // "are any of these lying?" instead of N failed reads.
  assert.equal(index.disguised, 4, '应报告 4 个伪装文件，实际 ' + index.disguised);
  assert.equal(index.disguiseSample.length, 4);
  assert.ok(index.disguiseSample.every((s) => s.actual === 'png'));
  assert.ok(index.probes > 0, '必须实际探测过文件头');
  assert.equal(index.probeTruncated, false, '样本量未到上限');

  // Honest images must not be probed again (a .png costs nothing).
  assert.equal(byRel.get('real-photo.png').extensionMismatch, undefined);
  assert.equal(byRel.get('real-photo.png').actual, undefined);

  // Totality: a missing directory is an empty index, not a throw.
  const empty = await indexMedia(join(dir, 'does-not-exist'));
  assert.equal(empty.total, 0);
  assert.equal(empty.disguised, 0);

  // ISSUE-004 / INC-014: OCR must not auto-install a system package behind the
  // caller's back, but a host without tesseract should still reach the WSL one
  // (that was the field workaround). Installing is opt-in only.
  assert.deepEqual(await pickTesseractEngine({ probeHost: async () => true }), { ok: true, engine: 'host' });
  assert.deepEqual(
    await pickTesseractEngine({ probeHost: async () => false, probeWsl: async () => true }),
    { ok: true, engine: 'wsl' },
  );
  const refused = await pickTesseractEngine({ probeHost: async () => false, probeWsl: async () => false });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /autoInstall/);
  let installedRuns = 0;
  const installed = await pickTesseractEngine({
    probeHost: async () => false,
    probeWsl: async () => installedRuns > 0,
    autoInstall: true,
    install: async () => { installedRuns += 1; return { ok: true, output: 'apt ok' }; },
  });
  assert.deepEqual(installed, { ok: true, engine: 'wsl', installed: true });
  assert.equal(installedRuns, 1);
  const failedInstall = await pickTesseractEngine({
    probeHost: async () => false,
    probeWsl: async () => false,
    autoInstall: true,
    install: async () => ({ ok: false, output: 'E: Unable to locate package' }),
  });
  assert.equal(failedInstall.ok, false);
  assert.match(failedInstall.error, /安装 tesseract 失败/);

  // ISSUE-005: `dfir_mount` returns WSL mount points like /tmp/dsh-mount-*.
  // Treating them as Windows paths (`E:\\tmp\\...`) made the scope guard reject
  // the tool's own product; the POSIX spelling must stay comparable, and the
  // host tools need a UNC spelling to open it.
  assert.equal(normalizePath('/tmp/dsh-mount-x/a.png'), '/tmp/dsh-mount-x/a.png');
  assert.equal(within('/tmp/dsh-mount-x/a.png', '/tmp/dsh-mount-x'), true);
  assert.equal(within('/tmp/dsh-mount-xy/a.png', '/tmp/dsh-mount-x'), false);
  // The /mnt/<drive> mapping (WSL view of a Windows path) must keep working.
  assert.equal(within('/mnt/e/cases/a', 'E:\\cases\\a'), true);
  const hostPath = await wslHostPath('/tmp/dsh-mount-x/a.png');
  const distro = await resolveWslDistro();
  if (distro) assert.match(hostPath, /^\\\\wsl(\.localhost|\$)\\/);
  else assert.equal(hostPath, '/tmp/dsh-mount-x/a.png');
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log('media disguise test OK');
