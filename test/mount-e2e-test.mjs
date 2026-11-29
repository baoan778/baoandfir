/**
 * End-to-end mount regression, run against a REAL two-partition image.
 *
 * The earlier mount tests only exercised probeWsl/probeLoopCapability and the
 * script builder. Nothing proved that mountImage() can actually enumerate a
 * partition table with mmls, create an offset loop, mount it read-only, and
 * hand back a path a tool can read. That path is where a migration breaks:
 * a wrong offset, a missing -t vfat, or a root-only losetup fails at runtime,
 * not at import time.
 *
 * The fixture is built on the fly inside WSL so the repo carries no binary
 * blob, and the test skips honestly when WSL/root/loop/mkfs is missing.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mountProbe, mountImage, unmountImage } from '../lib/mount.js';
import { runWslScript, probeWslTools } from '../lib/wsl.js';
import { skip } from './preconditions.mjs';

const NL = String.fromCharCode(10);
const WORK = '/tmp/dfir-e2e-fixture';

const probe = await mountProbe({ force: true });
if (!probe.wsl?.available) skip('WSL 不可用：' + (probe.wsl?.error || 'unknown'));
if (!probe.root?.available) skip('WSL 无 root 通道，挂载无法验证（' + (probe.root?.error || 'unknown') + '）');
if (!probe.loop?.available) skip('WSL loop 挂载不可用：' + (probe.loop?.error || 'unknown'));
// mkfs/parted are NOT in probeWslTools' default list (that list describes the
// investigative toolchain, not fixture-building), so probe them explicitly.
const fixtureTools = await probeWslTools(['mmls', 'losetup', 'mkfs.ext4', 'mkfs.vfat', 'parted']);
for (const need of ['mmls', 'losetup', 'mkfs.ext4', 'mkfs.vfat', 'parted']) {
  if (!fixtureTools[need]?.available) skip('WSL 缺少 ' + need + '，无法构建端到端夹具');
}

// Build: msdos table, p1 ext4 @2048, p2 vfat @67584. Content is written
// through the loop so the test proves bytes round-trip, not that mount(2)
// merely returned 0.
const build = [
  'set -e',
  'rm -rf ' + WORK + '; mkdir -p ' + WORK + '; cd ' + WORK,
  'dd if=/dev/zero of=disk.img bs=1M count=64 status=none',
  'parted -s disk.img mklabel msdos',
  'parted -s disk.img mkpart primary ext4 1MiB 33MiB',
  'parted -s disk.img mkpart primary fat32 33MiB 63MiB',
  'L1=$(losetup -f --show --offset=$((2048*512)) --sizelimit=$((65536*512)) disk.img)',
  'mkfs.ext4 -q -F -L casetest "$L1"',
  'M=$(mktemp -d); mount -o rw "$L1" "$M"',
  'mkdir -p "$M/Users/alice/Documents"',
  'echo "hello from ext4 partition" > "$M/Users/alice/Documents/note.txt"',
  'echo "flag{e2e_ext4_ok}" > "$M/Users/alice/secret.txt"',
  'umount "$M"; losetup -d "$L1"; rm -rf "$M"',
  'L2=$(losetup -f --show --offset=$((67584*512)) --sizelimit=$((61440*512)) disk.img)',
  'mkfs.vfat -F 32 -n FATDATA "$L2" >/dev/null 2>&1',
  'M2=$(mktemp -d); mount -t vfat "$L2" "$M2"',
  'echo "hello from vfat partition" > "$M2/readme.txt"',
  'umount "$M2"; losetup -d "$L2"; rm -rf "$M2"',
  'echo FIXTURE_OK',
].join(NL);

const built = await runWslScript(build.split(NL), { timeoutMs: 240000, asRoot: true });
assert.ok(built.ok && /FIXTURE_OK/.test(built.stdout || ''), 'failed to build fixture: ' + (built.stderr || built.stdout));

const wslImage = WORK + '/disk.img';
const caseDir = await mkdtemp(join(tmpdir(), 'dfir-e2e-case-'));

try {
  // Partition 1: no partition given, so the tool must enumerate via mmls.
  //
  // It now mounts EVERY mountable partition (ext4 @2048 and vfat @67584), not just
  // the first one. That is the whole point of the fix: on a real Windows image the
  // first mountable partition is System Reserved and the evidence lives on the
  // second one, so "mount the first and stop" made the evidence volume unreadable.
  const first = await mountImage({ imagePath: wslImage, format: 'raw', caseDir });
  assert.equal(first.ok, true, 'ext4 partition should mount: ' + (first.error || ''));
  assert.equal(first.fsType, 'ext4', 'first mount should be the ext4 partition, got ' + first.fsType);
  assert.equal(first.startSector, 2048, 'mmls must supply the real offset, got ' + first.startSector);
  assert.match(first.candidates, /0000002048:0000065536/, 'partition table should be enumerated: ' + first.candidates);

  // Both volumes must be mounted and reported, each at its own mount point.
  assert.equal(Array.isArray(first.mounts), true, 'mount record must carry mounts[]');
  assert.equal(first.mounts.length, 2, 'both partitions should mount, got ' + first.mounts.length);
  const ext4Mount = first.mounts.find((m) => m.startSector === 2048);
  const vfatMount = first.mounts.find((m) => m.startSector === 67584);
  assert.ok(ext4Mount && vfatMount, 'mounts[] must cover 2048 and 67584: ' + JSON.stringify(first.mounts));
  assert.notEqual(ext4Mount.mountPoint, vfatMount.mountPoint, 'each partition needs its own mount point');
  assert.equal(first.mountPoint, first.mounts[0].mountPoint, 'mountPoint stays the first success (back-compat)');

  // The mount must be usable, not merely recorded.
  const read = await runWslScript(['cat ' + JSON.stringify(first.mountPoint + '/Users/alice/secret.txt')], { timeoutMs: 20000, asRoot: true });
  assert.match(read.stdout, /flag\{e2e_ext4_ok\}/, 'mounted ext4 content must be readable');

  // Exactly one record per mount: dfir_mount used to append a second copy,
  // so unmounting the returned id left a phantom record behind.
  const ledger = JSON.parse(await readFile(join(caseDir, 'mounts.json'), 'utf8'));
  assert.equal(ledger.length, 1, 'mount must be recorded exactly once, got ' + ledger.length);
  assert.equal(ledger[0].id, first.id);
  assert.equal(ledger[0].mounts.length, 2, 'the ledger must remember every mounted volume, else it cannot unmount them');

  const opts = await runWslScript(['findmnt -no OPTIONS ' + JSON.stringify(first.mountPoint)], { timeoutMs: 15000, asRoot: true });
  assert.match(opts.stdout, /(^|,)ro(,|$)/, 'mount must be read-only, got ' + opts.stdout.trim());
  const opts2 = await runWslScript(['findmnt -no OPTIONS ' + JSON.stringify(vfatMount.mountPoint)], { timeoutMs: 15000, asRoot: true });
  assert.match(opts2.stdout, /(^|,)ro(,|$)/, 'every mounted volume must be read-only, got ' + opts2.stdout.trim());

  // Unmounting by id must release EVERY mount point of that record — unmounting
  // only the first one leaks the others, and the workDir rm -rf then deletes
  // directories the kernel still has mounted.
  const un1 = await unmountImage(caseDir, { id: first.id });
  assert.equal(un1.ok, true, 'unmount must succeed: ' + (un1.error || ''));
  assert.equal(un1.removed, 1);
  const afterUn1 = await runWslScript(['findmnt -rno TARGET 2>/dev/null | grep -c dsh-mount || true'], { timeoutMs: 20000, asRoot: true });
  assert.equal((afterUn1.stdout || '').trim(), '0', 'unmount by id must release all volumes of the record');

  // Partition 2 explicitly: vfat needs an explicit -t. A bare offset mount reports
  // 'wrong fs type', which would look like 'no mountable partition'.
  const second = await mountImage({ imagePath: wslImage, format: 'raw', partition: 'part-67584', caseDir });
  assert.equal(second.ok, true, 'vfat partition should mount: ' + (second.error || ''));
  assert.equal(second.fsType, 'vfat', 'expected vfat, got ' + second.fsType);
  assert.equal(second.mounts.length, 1, 'requestedPart must restrict the mount to that partition only');
  const fat = await runWslScript(['cat ' + JSON.stringify(second.mountPoint + '/readme.txt')], { timeoutMs: 20000, asRoot: true });
  assert.match(fat.stdout, /hello from vfat partition/, 'mounted vfat content must be readable');

  const un2 = await unmountImage(caseDir, { all: true });
  assert.equal(un2.ok, true, 'unmount all must succeed: ' + (un2.error || ''));

  // A leak here means later mounts silently fail with loop exhaustion.
  // grep -c prints '0' AND exits 1 when nothing matches, so a trailing
  // '|| echo 0' doubles the line. '|| true' keeps exactly one line per probe.
  const leak = await runWslScript([
    'echo "M=$(findmnt -rno TARGET 2>/dev/null | grep -c dsh-mount || true)"',
    'echo "L=$(losetup -a 2>/dev/null | grep -c dfir-e2e-fixture || true)"',
  ], { timeoutMs: 20000, asRoot: true });
  const counts = leak.stdout
    .split(NL)
    .map((x) => x.trim())
    .filter((x) => x.startsWith('M=') || x.startsWith('L='))
    .map((x) => x.slice(2));
  assert.deepEqual(counts, ['0', '0'], 'no stray mount/loop may remain, got ' + counts.join(','));

  console.log('ok: ext4 @2048 + vfat @67584 mounted read-only, content read, unmounted clean');
} finally {
  await unmountImage(caseDir, { all: true }).catch(() => {});
  await runWslScript(['rm -rf ' + WORK + '; exit 0'], { timeoutMs: 60000, asRoot: true }).catch(() => {});
  await rm(caseDir, { recursive: true, force: true }).catch(() => {});
}