/**
 * GPT partition enumeration regression (`dfir_mount` on an E01).
 *
 * The measured failure (2026-11-30, case E01能力探测, 128 GiB Win10 E01):
 * `dfir_mount` returned `no_mountable_partition` while `blkid` had already read
 * `PTTYPE=gpt`. Root cause was the candidate filter:
 *
 *     $2 ~ /^[0-9]{3}:[0-9]{3}$/
 *
 * That slot shape only exists in DOS/MBR output. On GPT, mmls prints a bare
 * 3-digit slot (`004:  000   0000673792 ...`), so nothing matched, CANDS stayed
 * empty, and EVERY GPT image was unmountable — the session then fell back to raw
 * TSK offsets for all 18 questions, which is 2–4 extra steps per question.
 *
 * Second half of the same failure: enumeration ran against the ewfmount FUSE
 * node (`st_size=0`), and mmls sizes the volume from stat before seeking. The
 * script must therefore enumerate the ORIGINAL image (TSK reads E01 natively).
 *
 * This test pins both without needing WSL: source assertions plus a JS mirror of
 * the shipped awk predicate, evaluated on the real mmls output captured from the
 * case (`artifacts/observations/1795999344966-2ad281ca.json`).
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const source = await readFile(`${ROOT}/lib/mount.js`, 'utf8');

// ── 1. the shipped script must not filter on the MBR-only slot shape ──────────
assert.ok(!source.includes('/^[0-9][0-9][0-9]:[0-9][0-9][0-9]$/'), '分区候选不得再按 MBR 的 000:000 slot 形状过滤（GPT 是裸 000）');
assert.ok(source.includes('/^[0-9][0-9][0-9]:$/'), 'slot 列形状判定缺失：$1 应匹配 NNN:');
assert.ok(source.includes('$2 !~ /^(Meta|-+)$/'), '必须排除 Meta / ------- 这类非分区行');
assert.ok(source.includes('$3 ~ /^[0-9]+$/'), '起点列必须是数字（列位判定，不依赖固定宽度）');
assert.ok(source.includes('$5 ~ /^[0-9]+$/'), '长度列必须是数字（mmls 第 5 列）');

// ── 2. enumeration source must be the original image, not the FUSE node ──────
const mmlsSrcAt = source.indexOf('MMLS_SRC=');
const ewfmountAt = source.indexOf('ewfmount "$SRC"');
assert.ok(mmlsSrcAt > 0, '缺少 MMLS_SRC 变量');
assert.ok(mmlsSrcAt < ewfmountAt, 'MMLS_SRC 必须在 ewfmount 改写 $SRC 之前赋值，否则拿到的是 FUSE 节点');
assert.ok(/mmls \\"\$MMLS_SRC\\"/.test(source) || /mmls "\$MMLS_SRC"/.test(source), 'mmls 必须枚举 MMLS_SRC');

// ── 3. JS mirror of the awk predicate, on real captured mmls output ─────────
// Field split is awk's default (whitespace, leading blanks ignored).
const parseCands = (text) => text.split('\n').flatMap((line) => {
  const f = line.trim().split(/\s+/);
  if (!/^[0-9][0-9][0-9]:$/.test(f[0] || '')) return [];
  if (/^(Meta|-+)$/.test(f[1] || '')) return [];
  if (!/^[0-9]+$/.test(f[2] || '') || !/^[0-9]+$/.test(f[4] || '')) return [];
  return [`${f[2]}:${f[4]}`];
});

// Captured verbatim from the live case (GPT, Windows 10, two NTFS volumes).
const GPT = [
  '      Slot      Start        End          Length       Description',
  '000:  Meta      0000000000   0000000000   0000000001   Safety Table',
  '001:  -------   0000000000   0000002047   0000002048   Unallocated',
  '002:  Meta      0000000001   0000000001   0000000001   GPT Header',
  '003:  Meta      0000000002   0000000033   0000000032   Partition Table',
  '004:  000       0000002048   0000411647   0000409600   EFI system partition',
  '005:  001       0000411648   0000673791   0000262144   Microsoft reserved partition',
  '006:  002       0000673792   0085850111   0085176320   Basic data partition',
  '007:  -------   0085850112   0167768063   0081917952   Unallocated',
  '008:  003       0167768064   0268431359   0100663296   Basic data partition',
  '009:  -------   0268431360   0268435455   0000004096   Unallocated',
].join('\n');

// DOS/MBR shape must keep working (the old regex was correct only here).
const MBR = [
  '      Slot      Start        End          Length       Description',
  '000:  Meta      0000000000   0000000000   0000000001   Primary Table (#0)',
  '001:  -------   0000000000   0000000062   0000000063   Unallocated',
  '002:  000:000   0000000063   0000209727   0000209665   NTFS / exFAT (0x07)',
  '003:  000:001   0000209728   0000419391   0000209664   Win95 Extended (0x0f)',
].join('\n');

const gpt = parseCands(GPT);
assert.deepEqual(gpt, [
  '0000002048:0000409600',
  '0000411648:0000262144',
  '0000673792:0085176320',
  '0167768064:0100663296',
], 'GPT 必须枚举出 4 个真实分区（含 673792 与 167768064 两个 NTFS 卷），元数据行不得计入');

assert.deepEqual(parseCands(MBR), ['0000000063:0000209665', '0000209728:0000209664'], 'MBR 仍须枚举 2 个分区');

// ── 4. the answer must survive bash arithmetic with leading zeros ────────────
// `$((10#0000673792))` is what the loop does; a bare `$((0000673792))` is octal
// in principle and silently wrong. Pin the 10# form.
assert.ok(source.includes('START=$((10#'), '起始扇区必须用 10# 展开，前导零不能按八进制解释');

console.log('mount-gpt-partition OK —', gpt.length, 'GPT candidates,', 2, 'MBR candidates');
