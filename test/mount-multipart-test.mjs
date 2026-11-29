/**
 * Multi-partition mount regression (script construction + record shape).
 *
 * The measured failure: `buildMountScript` broke out of the partition loop on the
 * first success, so only part-2048 (System Reserved) was ever mounted while
 * part-1187840 — the Windows system volume holding every answer — was skipped.
 * Every later read then went to the wrong volume, and `dfir_source` reported
 * "TSK could not enumerate volume 2", which reads like filesystem corruption.
 *
 * mountImage() itself needs WSL/root/loop and skips elsewhere, but the script it
 * builds and the record it returns are pure and are what actually regressed. This
 * test pins both without touching a host.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const source = await readFile(`${ROOT}/lib/mount.js`, 'utf8');

// 1. No early exit from the partition loop.
const loopBody = /for row in \$CANDS; do([\s\S]*?)\n'\s*,\s*$/m.exec(source)?.[1] ?? source.slice(source.indexOf('for row in $CANDS'), source.indexOf('for row in $CANDS') + 1200);
assert.ok(!/MOUNTED"\s*=\s*"1"\s*\]\s*&&\s*break/.test(source), '分区循环里不得再有「挂到第一个就 break」');
assert.ok(!/\$\{?MOUNTED\}?"?\s*=\s*"?1"?\s*\]\s*&&\s*break/.test(loopBody), '分区循环里不得 break');

// 2. Each partition gets its own mount point derived from its start sector.
assert.ok(source.includes('root_$START'), '每个分区必须有独立挂载点 root_<起始扇区>');
assert.ok(source.includes('try_mount "$START" "$LEN" "$LABEL" "$WORK/root_$START"'), '分区循环必须传入独立挂载点');

// 3. Every success emits a MOUNT_OK row carrying the mount point, and the parser
//    reads ALL of them rather than only the first.
assert.ok(source.includes('MOUNT_OK=$LABEL|$LO|$T|$START|$TARGET'), 'MOUNT_OK 行必须带挂载点');
assert.ok(source.includes('matchAll(/MOUNT_OK='), '必须收集全部 MOUNT_OK 行，不只第一条');
assert.ok(source.includes('const okRows'), 'okRows 聚合缺失');
assert.ok(source.includes('mountsTried'), '失败分区必须进 mountsTried');

// 4. Read-only is enforced per mount, not by aborting the whole run.
assert.ok(source.includes('TRY_RO_FAILED'), '可写挂载必须按分区拒绝而不是整轮失败');
assert.ok(!source.includes("ERROR=not_readonly'), exit 9"), '不得再整轮退出 9');

// 5. Records persist every mount point, and unmount undoes every one of them.
assert.ok(source.includes('mounts: okRows'), '返回记录必须含 mounts[]');
assert.ok(source.includes('Array.isArray(m.mounts) ? m.mounts.map'), '卸载/校验必须遍历 mounts[]');
assert.ok(source.includes("for (const mp of points) lines.push('umount -l '"), '每个挂载点都要卸载');
assert.ok(source.includes('for (const mp of points) verifyLines.push'), '每个挂载点都要校验已卸载');

// 6. The safety gate still refuses forged records (a regression here is RCE).
const { unsafeMountRecords } = await import('../lib/mount.js');
const safe = unsafeMountRecords([
  { id: 'm-1', workDir: '/tmp/dsh-mount-abc', mountPoint: '/tmp/dsh-mount-abc/root_2048', loop: '/dev/loop0', mounts: [{ mountPoint: '/tmp/dsh-mount-abc/root_1187840', loop: '/dev/loop1' }] },
]);
assert.deepEqual(safe, [], '本工具写出的多挂载点记录必须被接受');
const forged = unsafeMountRecords([
  { id: 'm-2', workDir: '/tmp/dsh-mount-abc', mountPoint: '/etc', loop: '/dev/loop0' },
  { id: 'm-3', workDir: '/tmp/other', mountPoint: '/tmp/other/root', loop: '' },
  { id: 'm-4', workDir: '/tmp/dsh-mount-abc', mountPoint: '/tmp/dsh-mount-abc/root', loop: '/dev/loop0; rm -rf /' },
]);
assert.equal(forged.length, 3, '伪造记录必须全部拒绝');

// 7. The declared tool schema accepts what mountImage now returns — the missing
//    fields were the reason every successful mount was recorded as an error.
const tools = await readFile(`${ROOT}/lib/tools.js`, 'utf8');
for (const field of ['partition', 'startSector', 'prep', 'candidates', 'mountsTried']) {
  assert.ok(new RegExp(`\\b${field}:\\s*\\{ type:`).test(tools), `dfir_mount 输出 schema 缺字段 ${field}`);
}

console.log('mount multipart test OK');
