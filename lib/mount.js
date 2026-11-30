/**
 * Read-only image mounting through WSL.
 *
 * Scope: E01/Ex01, raw/dd, ext2/3/4, XFS, Btrfs, vfat/exfat, NTFS (ntfs-3g),
 * LVM, and VHDX/VMDK/QCOW2 via qemu-img -> raw. Writes are never attempted.
 *
 * Three host facts drove this implementation (measured on a real WSL2 host
 * after the project was moved off its build machine):
 *
 *  1. LOOP DEVICES NEED ROOT. A normal WSL user gets
 *     "failed to set up loop device: Permission denied". The only privilege
 *     path that needs no password is "wsl.exe -d <distro> -u root", so the
 *     mount script always runs with asRoot:true.
 *
 *  2. "losetup --partscan" IS BROKEN ON WSL2. It fails with ENOENT even as
 *     root. Partitions are therefore discovered with "mmls" (TSK) and mounted
 *     with "losetup --offset=<start*512> --sizelimit=<len*512>".
 *
 *  3. THE KERNEL HAS NO ntfs/exfat/btrfs DRIVER. /proc/filesystems lists
 *     ext2/ext3/ext4/xfs/vfat/fuseblk/udf/iso9660/squashfs only. NTFS must go
 *     through ntfs-3g (fuse), and vfat/exfat need an explicit "-t".
 *
 * The returned mount point is a WSL path (e.g. /tmp/dsh-mount-xxx/root).
 */

import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { readMounts, writeMounts } from './case-store.js';
import {
  clip,
  probeLoopCapability,
  probeWsl,
  probeWslRoot,
  probeWslTools,
  runWslScript,
  shQuote,
  toWslPath,
  wslDistro,
} from './wsl.js';

const IMAGE_FORMATS = new Set(['e01', 'ex01', 'raw', 'dd', 'img', '001', 'vhd', 'vpc', 'vhdx', 'vmdk', 'qcow2']);
const CONVERT_FORMATS = new Set(['vpc', 'vhdx', 'vmdk', 'qcow2']);
const NL = String.fromCharCode(10);

function normalizeFormat(value) {
  const f = String(value ?? '').toLowerCase();
  if (f === 'vhd') return 'vpc'; // qemu-img calls VHD "vpc"
  if (f === 'ex01') return 'e01';
  return f;
}

function detectFormat(path, explicit) {
  if (explicit && explicit !== 'auto') return normalizeFormat(explicit);
  const lower = String(path ?? '').toLowerCase();
  if (/\.(e01|ex01)$/.test(lower)) return 'e01';
  if (/\.vhd$/.test(lower)) return 'vpc';
  if (/\.(vhdx|vmdk|qcow2)$/.test(lower)) return lower.split('.').pop();
  return 'raw';
}

function newId() {
  return 'm-' + Date.now().toString(36) + '-' + randomBytes(3).toString('hex');
}

/**
 * Windows-side spelling of a WSL path, for GUI tools that cannot see /tmp
 * (FTK Imager, X-Ways, UFS Explorer open the share instead).
 *
 * Display only. A `\\wsl.localhost\...` string is NOT a path this plugin can
 * authorize: it resolves to a UNC root, not to the case directory, so anything
 * that compares paths must keep using `mountPoint`. Feeding it into a scope or
 * an allow-list would either reject valid reads or open a hole.
 */
function wslWindowsPath(wslPath) {
  const p = String(wslPath ?? '');
  if (p.indexOf('/tmp/') === 0) {
    return '\\\\wsl.localhost\\' + (wslDistro() || 'localhost') + '\\tmp\\' + p.slice(5).replace(/\//g, '\\');
  }
  if (p.indexOf('/mnt/') === 0) {
    const m = /^\/mnt\/([a-z])\/(.*)$/.exec(p);
    if (m) return m[1].toUpperCase() + ':\\' + m[2].replace(/\//g, '\\');
  }
  return p;
}

/**
 * Capability report for dfir_mount probe / dfir_check.
 *
 * Reported separately on purpose: "losetup exists" is NOT "mounting works" on
 * WSL2, and a probe that conflates them sends the user down the wrong path.
 */
let probeCache = null;
let probeAt = 0;
const PROBE_TTL_MS = 30000;

/**
 * Cached capability probe.
 *
 * dfir_check runs at every stage boundary and the loop test costs a
 * dd+mkfs+mount round trip; a 30 s cache keeps the self-check cheap without
 * hiding a real change (the operator can force a re-probe).
 */
export async function mountProbe(options = {}) {
  const force = Boolean(options.force);
  if (!force && probeCache && Date.now() - probeAt < PROBE_TTL_MS) return probeCache;
  const fresh = await mountProbeUncached();
  probeCache = fresh;
  probeAt = Date.now();
  return fresh;
}

async function mountProbeUncached() {
  const wsl = await probeWsl();
  if (!wsl.available) return { wsl, tools: {}, filesystems: '', error: wsl.error };
  const probed = await Promise.all([probeWslTools(), probeWslRoot(), probeLoopCapability()]);
  const tools = probed[0];
  const root = probed[1];
  const loop = probed[2];
  const fs = await runWslScript(['grep -wE "ext4|ext3|ext2|xfs|btrfs|vfat|exfat|ntfs|fuse" /proc/filesystems || true'], {
    timeoutMs: 15000,
  });
  const warnings = [];
  if (!root.available) {
    warnings.push('WSL 无 root 通道（' + (root.error ?? 'unknown') + '）：loop 挂载不可用。挂载需要免密的 wsl -u root。');
  }
  if (root.available && !loop.available) {
    warnings.push('WSL root 可用但 loop 挂载失败：' + (loop.error ?? 'unknown'));
  }
  for (const name of ['ewfmount', 'mmls', 'ntfs-3g', 'qemu-img']) {
    if (!tools[name] || !tools[name].available) warnings.push('WSL 缺少 ' + name + '：对应格式无法挂载');
  }
  const ntfs3g = tools['ntfs-3g'];
  return {
    wsl,
    root,
    loop,
    tools,
    filesystems: fs.stdout,
    ntfs: { kernel: /(^|\n)\s*ntfs(\n|$)/.test(fs.stdout), ntfs3g: Boolean(ntfs3g && ntfs3g.available) },
    warnings,
  };
}

/**
 * Build the root-side mount script.
 *
 * One script, one WSL start-up: prepare the source (ewfmount / qemu-img),
 * detect a superfloppy image, enumerate partitions with mmls, and try a typed
 * mount for each candidate until one works. Markers are parsed by the caller.
 */
function buildMountScript(opts) {
  const fmt = opts.fmt;
  const work = opts.work;
  const mnt = opts.mnt;
  const requestedPart = opts.requestedPart || '';
  const lvm = Boolean(opts.lvm);
  const q = shQuote;
  const lines = [
    'set +e',
    'WORK=' + q(work),
    'MP=' + q(mnt),
    'mkdir -p "$WORK/root" "$WORK/ewf" >/dev/null 2>&1',
    'SRC=' + q(opts.src),
    // Partition discovery must run against the ORIGINAL image, not the FUSE file:
    // `ewfmount` exposes ewf1 with st_size 0, and mmls sizes the volume from stat
    // before it seeks, so a table that blkid can see (PTTYPE=gpt) comes back as
    // "no partitions". TSK reads E01 natively, so the original path answers.
    'MMLS_SRC=' + q(opts.src),
    'PREP=direct',
    // Mount every partition, not just the first: see the loop below. `whole` and
    // LVM still short-circuit (they are the whole image), but a partition table
    // means the caller wants every volume it can read.
    'MOUNT_ALL=1',
    'WORK_ROOT=' + q(work),
  ];

  if (fmt === 'e01') {
    lines.push(
      'if ! ewfmount "$SRC" "$WORK/ewf" >/dev/null 2>&1; then echo "ERROR=ewfmount_failed"; exit 4; fi',
      'SRC="$WORK/ewf/ewf1"',
      'PREP=ewfmount',
    );
  } else if (CONVERT_FORMATS.has(fmt)) {
    lines.push(
      'if ! qemu-img convert -f ' + fmt + ' -O raw "$SRC" "$WORK/converted.raw" >/dev/null 2>&1; then echo "ERROR=qemu_failed"; exit 5; fi',
      'SRC="$WORK/converted.raw"',
      'PREP=qemu-img',
    );
  }

  lines.push(
    'echo "PREP=$PREP"',
    'echo "SRC=$SRC"',
    'if [ ! -e "$SRC" ]; then echo "ERROR=source_missing"; exit 6; fi',
    'WHOLETYPE=$(blkid -o value -s TYPE "$SRC" 2>/dev/null)',
    'PTTYPE=$(blkid -o value -s PTTYPE "$SRC" 2>/dev/null)',
    'echo "WHOLETYPE=$WHOLETYPE"',
    'echo "PTTYPE=$PTTYPE"',
    'MOUNTED=0',
    // Per-partition mount points, because ONE MP meant the second partition could
    // never be mounted even after the loop was fixed. Each success appends its
    // own root_<start> and its own MOUNT_OK row.
    'OK_LIST=""',
    'try_mount() {',
    '  START=$1; LEN=$2; LABEL=$3; TARGET=$4',
    '  if [ "$LABEL" = "whole" ]; then',
    '    LO=$(losetup -f --show --read-only "$SRC" 2>/dev/null)',
    '  else',
    '    LO=$(losetup -f --show --read-only --offset=$((START*512)) --sizelimit=$((LEN*512)) "$SRC" 2>/dev/null)',
    '  fi',
    '  if [ -z "$LO" ]; then echo "TRY=$LABEL:$START:$LEN:no_loop:"; return 1; fi',
    '  T=$(blkid -o value -s TYPE "$LO" 2>/dev/null)',
    '  echo "TRY=$LABEL:$START:$LEN:$LO:$T"',
    '  if [ -z "$T" ]; then losetup -d "$LO" >/dev/null 2>&1; return 1; fi',
    '  mkdir -p "$TARGET" >/dev/null 2>&1',
    '  case "$T" in',
    '    ntfs) ntfs-3g -o ro "$LO" "$TARGET" >/dev/null 2>&1 ;;',
    '    vfat|exfat) mount -t "$T" -o ro "$LO" "$TARGET" >/dev/null 2>&1 ;;',
    '    *) mount -o ro,noload "$LO" "$TARGET" >/dev/null 2>&1 ;;',
    '  esac',
    '  if findmnt -no TARGET "$TARGET" >/dev/null 2>&1; then',
    '    OPTS=$(findmnt -no OPTIONS "$TARGET" 2>/dev/null)',
    '    case ",$OPTS," in',
    '      *,ro,*) MOUNTED=1; echo "MOUNT_OK=$LABEL|$LO|$T|$START|$TARGET"; return 0 ;;',
    '      *) umount -l "$TARGET" >/dev/null 2>&1; losetup -d "$LO" >/dev/null 2>&1; echo "TRY_RO_FAILED=$LABEL:$START"; return 1 ;;',
    '    esac',
    '  fi',
    '  losetup -d "$LO" >/dev/null 2>&1; return 1',
    '}',
  );

  if (lvm) {
    lines.push(
      'LVLOOP=$(losetup -f --show --read-only "$SRC" 2>/dev/null)',
      'if [ -n "$LVLOOP" ]; then',
      '  vgscan >/dev/null 2>&1',
      '  vgchange -ay --readonly >/dev/null 2>&1',
      "  LV=$(lvs --noheadings -o lv_path 2>/dev/null | awk 'NF{print $1; exit}')",
      '  echo "LV=$LV"',
      '  if [ -n "$LV" ]; then',
      '    LVT=$(blkid -o value -s TYPE "$LV" 2>/dev/null)',
      '    case "$LVT" in',
      '      ntfs) ntfs-3g -o ro "$LV" "$MP" >/dev/null 2>&1 ;;',
      '      vfat|exfat) mount -t "$LVT" -o ro "$LV" "$MP" >/dev/null 2>&1 ;;',
      '      "") : ;;',
      '      *) mount -o ro,noload "$LV" "$MP" >/dev/null 2>&1 ;;',
      '    esac',
      '    if findmnt -no TARGET "$MP" >/dev/null 2>&1; then',
      '      OPTS=$(findmnt -no OPTIONS "$MP" 2>/dev/null)',
      '      case ",$OPTS," in',
      '        *,ro,*) MOUNTED=1; echo "MOUNT_OK=lvm|$LV|$LVT|0|$MP" ;;',
      '        *) umount -l "$MP" >/dev/null 2>&1; echo "TRY_RO_FAILED=lvm" ;;',
      '      esac',
      '    fi',
      '  fi',
      'fi',
      'if [ "$MOUNTED" = "0" ]; then echo "LVM_FAILED=1"; fi',
    );
  }

  lines.push(
    'if [ "$MOUNTED" = "0" ] && [ -n "$WHOLETYPE" ]; then',
    '  try_mount 0 0 whole "$MP"',
    'fi',
    'if [ -n "$WHOLETYPE" ] && [ "$MOUNTED" = "1" ]; then',
    '  echo "WHOLE_MOUNTED=1"',
    'fi',
    // Enumerate EVERY partition and mount every one that mounts.
    //
    // The old loop broke out on the first success. On the measured image the
    // first mountable partition was part-2048 (System Reserved), so the Windows
    // system volume at part-1187840 — where all the evidence lives — was never
    // mounted, and every later read went to the wrong volume. `break` here is
    // the single most expensive line this project has shipped.
    'NOBREAK=0',
    'if [ "$MOUNTED" = "0" ] || [ "$MOUNT_ALL" = "1" ]; then',
    // WHY NOT `$2 ~ /^[0-9]{3}:[0-9]{3}$/` (the old form): that slot shape is the
    // DOS/MBR 4-entry scheme. On GPT, mmls prints a bare 3-digit slot
    // (`004:  000   0000673792 ...`), so the regex matched nothing, CANDS stayed
    // empty, and every GPT image reported "no_mountable_partition" even though
    // blkid had already read the table. Measured 2026-11-30 on a 128 GiB Win10
    // E01: mount failed, the session fell back to raw TSK offsets for the whole
    // run. Match on column SHAPE instead: numeric start/length, and drop the
    // meta/unallocated rows whose second column is not a slot.
    `  CANDS=$(mmls "$MMLS_SRC" 2>/dev/null | awk '$1 ~ /^[0-9][0-9][0-9]:$/ && $2 !~ /^(Meta|-+)$/ && $3 ~ /^[0-9]+$/ && $5 ~ /^[0-9]+$/ { print $3":"$5 }')`,
    // libewf may be absent from this TSK build; the FUSE file still works for
    // mmls when its size is reported. Second attempt, not a replacement.
    '  if [ -z "$CANDS" ] && [ "$SRC" != "$MMLS_SRC" ]; then',
    `    CANDS=$(mmls "$SRC" 2>/dev/null | awk '$1 ~ /^[0-9][0-9][0-9]:$/ && $2 !~ /^(Meta|-+)$/ && $3 ~ /^[0-9]+$/ && $5 ~ /^[0-9]+$/ { print $3":"$5 }')`,
    '  fi',
    '  echo "CANDS=$(echo "$CANDS" | tr " " ",")"',
    '  for row in $CANDS; do',
    '    START=$((10#${row%%:*}))',
    '    LEN=$((10#${row##*:}))',
    '    [ "$LEN" -le 0 ] && continue',
    '    LABEL="part-$START"',
  );

  if (requestedPart) {
    lines.push(
      '    if [ "$LABEL" != ' + q(requestedPart) + ' ] && [ "$START" != ' + q(requestedPart) + ' ]; then continue; fi',
    );
  }

  lines.push(
    '    try_mount "$START" "$LEN" "$LABEL" "$WORK/root_$START"',
    '    RC=$?',
    '    if [ "$RC" != "0" ]; then echo "PART_FAILED=$LABEL:$START:$LEN"; fi',
    '  done',
    'fi',
    'if [ "$MOUNTED" = "1" ]; then',
    '  echo "MOUNTPOINT=$MP"',
    '  echo "MOUNT_DONE=1"',
    '  exit 0',
    'fi',
    'echo "ERROR=no_mountable_partition"',
    'exit 7',
  );

  return lines.join(NL);
}

export async function mountImage(opts = {}) {
  const imagePath = opts.imagePath;
  const format = opts.format || 'auto';
  const partition = opts.partition || '';
  const lvm = Boolean(opts.lvm);
  const timeoutMs = opts.timeoutMs || 180000;

  if (!imagePath) throw new Error('dfir_mount requires imagePath');
  const fmt = detectFormat(imagePath, format);
  if (!IMAGE_FORMATS.has(fmt)) throw new Error('unsupported image format: ' + fmt);

  const wsl = await probeWsl();
  if (!wsl.available) throw new Error('WSL ' + wsl.distro + ' 不可用：' + wsl.error);

  const probed = await Promise.all([probeWslTools(), probeWslRoot()]);
  const tools = probed[0];
  const root = probed[1];
  if (!root.available) {
    throw new Error(
      'WSL 无 root 通道，无法创建 loop 设备（' + (root.error || 'unknown') + '）。' +
        '挂载需要能免密使用 wsl.exe -u root；否则请改用 TSK（fls/icat）直接读镜像。',
    );
  }
  const ewfmount = tools.ewfmount;
  const qemu = tools['qemu-img'];
  if (fmt === 'e01' && !(ewfmount && ewfmount.available)) {
    throw new Error('WSL 没有 ewfmount；E01 请走火眼/FTK，或先装 libewf（apt install libewf-tools）');
  }
  if (CONVERT_FORMATS.has(fmt) && !(qemu && qemu.available)) {
    throw new Error('WSL 没有 qemu-img；VHDX/VMDK/QCOW2 请先装 qemu-utils');
  }
  if (!(tools.losetup && tools.losetup.available)) throw new Error('WSL 没有 losetup（apt install util-linux）');
  if (!(tools.mmls && tools.mmls.available)) throw new Error('WSL 没有 mmls（apt install sleuthkit）');

  const id = newId();
  const src = toWslPath(imagePath);
  const work = '/tmp/dsh-mount-' + id;
  const mnt = work + '/root';
  const ewfDir = work + '/ewf';

  const script = buildMountScript({
    fmt,
    src,
    work,
    mnt,
    requestedPart: String(partition).trim(),
    lvm,
  });

  const r = await runWslScript(script.split(NL), { timeoutMs, asRoot: true });
  const out = (r.stdout || '') + NL + (r.stderr || '');
  // One row per mounted partition now (label|loop|fstype|start|mountpoint).
  const okRows = [...out.matchAll(/MOUNT_OK=([^|\n]+)\|([^|\n]+)\|([^|\n]*)\|(\d+)\|([^\n]+)/g)]
    .map((m) => ({ partition: m[1], loop: m[2], fsType: m[3], startSector: Number(m[4]), mountPoint: m[5].trim(), ok: true }))
    .filter((m) => m.mountPoint);
  const tried = [...out.matchAll(/PART_FAILED=([^:\n]+):(\d+):(\d+)/g)]
    .map((m) => ({ partition: m[1], startSector: Number(m[2]), length: Number(m[3]), ok: false, reason: 'mount_or_fstype_failed' }));
  const mountOk = okRows.length ? [null, okRows[0].partition, okRows[0].loop, okRows[0].fsType, String(okRows[0].startSector)] : null;

  if (!r.ok || !mountOk) {
    const failedLoop = /TRY=[^:\n]+:[^:\n]+:[^:\n]+:([^:\n]+)/.exec(out);
    const cleanup = ['set +e', 'umount -l ' + shQuote(mnt) + ' 2>/dev/null'];
    if (failedLoop && failedLoop[1]) cleanup.push('losetup -d ' + shQuote(failedLoop[1]) + ' 2>/dev/null');
    cleanup.push('fusermount -u ' + shQuote(ewfDir) + ' 2>/dev/null || umount ' + shQuote(ewfDir) + ' 2>/dev/null');
    cleanup.push('rm -rf ' + shQuote(work));
    await runWslScript(cleanup, { timeoutMs: 30000, asRoot: true }).catch(() => {});

    const errCode = (/ERROR=([^\s]+)/.exec(out) || [])[1] || 'mount_failed';
    let explanation;
    if (errCode === 'ewfmount_failed') explanation = 'E01 打开失败：文件损坏/分段缺失，或 libewf 不支持该 EWF 变体';
    else if (errCode === 'qemu_failed') explanation = 'qemu-img 转换失败：检查虚拟磁盘格式与分片文件';
    else if (errCode === 'no_mountable_partition') explanation = '没有可挂载分区：mmls 未发现可识别文件系统（可能是加密卷、未激活 LVM，或 HPA/DCO 隐藏区）';
    else if (errCode === 'not_readonly') explanation = '挂载落成了可写，已拒绝：审计要求只读';
    else if (errCode === 'source_missing') explanation = '镜像路径在 WSL 内不可见：确认 /mnt/<盘符>/ 已挂载';
    else explanation = '挂载失败（' + errCode + '）';

    return {
      ok: false,
      id,
      format: fmt,
      imagePath,
      wslImagePath: src,
      commands: script.split(NL),
      output: clip(out, 2000),
      error: explanation,
      warnings: /no_loop:/.test(out) ? ['losetup 分配失败：loop 设备可能耗尽（losetup -a 查看残留）'] : [],
    };
  }

  const label = mountOk[1];
  const loopNode = mountOk[2];
  const fsType = mountOk[3] || (/FS=([^\s]+)/.exec(out) || [])[1] || '';
  const startSector = Number(mountOk[4]);
  // `mountPoint` stays the FIRST successful mount for backwards compatibility.
  // Callers that need a specific volume (the system partition, vol_2) read
  // `mounts` and pick by fsType/startSector instead of guessing that the first
  // mountable partition is the interesting one.
  const mountPoint = (okRows[0] && okRows[0].mountPoint) || (/MOUNTPOINT=([^\s]+)/.exec(out) || [])[1] || mnt;
  const record = {
    ok: true,
    id,
    format: fmt,
    imagePath,
    wslImagePath: src,
    loop: loopNode,
    partition: label,
    startSector,
    fsType,
    mountPoint,
    mounts: okRows,
    mountsTried: tried,
    windowsPath: wslWindowsPath(mountPoint),
    prep: (/PREP=([^\s]+)/.exec(out) || [])[1] || 'direct',
    candidates: (/CANDS=([^\n]*)/.exec(out) || [])[1] || '',
    commands: script.split(NL),
    output: clip(out, 1500),
    workDir: work,
  };

  // Persist BEFORE returning: unmountImage() looks the mount up by id in the
  // case store, so a mount that is never recorded is a mount nobody can undo.
  // Passing caseDir here keeps the library API symmetric with dfir_mount.
  if (opts.caseDir) {
    try {
      const mounts = await readMounts(opts.caseDir);
      mounts.push({ ...record, createdAt: new Date().toISOString() });
      await writeMounts(opts.caseDir, mounts);
    } catch (error) {
      record.warnings = [...(record.warnings ?? []), '挂载成功但记账失败，需手工 umount：' + (error?.message ?? error)];
    }
  }
  return record;
}

/**
 * Which persisted mount records may be turned into root shell commands.
 *
 * `mounts.json` lives inside a case directory, so anything that can write a
 * case file — a prompt-injected agent, a hand-edited record — controls these
 * fields, and unmount runs `asRoot: true`. Only records this tool wrote are
 * allowed: workDir under /tmp/dsh-mount-*, mountPoint equal to or below it, and
 * a loop node (or empty) or LVM mapper path. The mount point additionally has
 * to be a plain path so shell metacharacters can never be smuggled into a root
 * script even if a future edit forgets to quote.
 *
 * Exported for tests: this gate is the difference between a refusal and RCE.
 */
const SAFE_WORK = /^\/tmp\/dsh-mount-[A-Za-z0-9-]+$/;
const SAFE_TAIL = /^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

export function unsafeMountRecords(targets) {
  return targets.filter((m) => {
    const work = String(m?.workDir || '');
    const mp = posix.normalize(String(m?.mountPoint || ''));
    const loop = String(m?.loop || '');
    const safeLoop = loop === '' || /^\/dev\/(loop\d+|mapper\/[A-Za-z0-9_.+-]+)$/.test(loop);
    const safeWork = SAFE_WORK.test(work);
    const safeMp = mp === work ? safeWork : Boolean(safeWork && mp.startsWith(work + '/') && SAFE_TAIL.test(mp.slice(work.length)));
    return !safeWork || !safeMp || !safeLoop;
  });
}

export async function unmountImage(caseDir, opts = {}) {
  const id = opts.id || '';
  const all = Boolean(opts.all);
  const mounts = await readMounts(caseDir);
  const targets = all ? mounts : mounts.filter((m) => m.id === id);
  if (targets.length === 0) return { ok: true, removed: 0 };

  // Never trust mounts.json for destructive host commands.
  const unsafe = unsafeMountRecords(targets);
  if (unsafe.length > 0) {
    return { ok: false, removed: 0, error: 'refusing unsafe mount record(s): ' + unsafe.map((m) => m.id).join(', ') };
  }

  // asRoot is required: a loop device created by root cannot be detached by a
  // normal user, and the fuse mount is owned by root.
  const lines = ['set +e'];
  for (const m of targets) {
    // A record can hold several mount points (one per partition). Unmounting only
    // the first one leaked the rest: the workDir rm -rf then removed their
    // directories while the kernel still had them mounted.
    const points = [...new Set([...(Array.isArray(m.mounts) ? m.mounts.map((x) => x && x.mountPoint) : []), m.mountPoint].filter(Boolean))];
    const work = m.workDir || '';
    const loops = [...new Set([...(Array.isArray(m.mounts) ? m.mounts.map((x) => x && x.loop) : []), m.loop].filter(Boolean))];
    for (const mp of points) lines.push('umount -l ' + shQuote(mp) + ' 2>/dev/null');
    for (const loop of loops) lines.push('losetup -d ' + shQuote(loop) + ' 2>/dev/null');
    if (work) {
      lines.push('fusermount -u ' + shQuote(work + '/ewf') + ' 2>/dev/null');
      lines.push('rm -rf ' + shQuote(work) + ' 2>/dev/null');
    }
  }
  const r = await runWslScript(lines, { timeoutMs: 45000, asRoot: true });
  if (!r.ok) return { ok: false, removed: 0, error: clip(r.stderr || r.stdout || 'umount failed', 800) };

  // The marker text is built by the shell from a QUOTED value: putting the raw
  // path inside double quotes let a mount record containing $(...) or a
  // backtick run as root (mounts.json is writable from the case directory).
  // printf with a single %s keeps the path opaque to the shell.
  const verifyLines = ['set +e'];
  for (const m of targets) {
    const points = [...new Set([...(Array.isArray(m.mounts) ? m.mounts.map((x) => x && x.mountPoint) : []), m.mountPoint].filter(Boolean))];
    const loops = [...new Set([...(Array.isArray(m.mounts) ? m.mounts.map((x) => x && x.loop) : []), m.loop].filter(Boolean))];
    for (const mp of points) verifyLines.push(`if findmnt -no TARGET ${shQuote(mp)} >/dev/null 2>&1; then printf 'STILL_MOUNTED:%s\\n' ${shQuote(mp)}; fi`);
    for (const loop of loops) verifyLines.push(`if losetup -a 2>/dev/null | grep -F -- ${shQuote(loop)} >/dev/null; then printf 'STILL_LOOP:%s\\n' ${shQuote(loop)}; fi`);
  }
  verifyLines.push('exit 0');
  const verified = await runWslScript(verifyLines, { timeoutMs: 20000, asRoot: true });
  if (!verified.ok || /STILL_(MOUNTED|LOOP):/.test(verified.stdout || '')) {
    return { ok: false, removed: 0, error: clip(verified.stdout || verified.stderr || 'umount did not complete', 800) };
  }
  const remaining = all ? [] : mounts.filter((m) => m.id !== id);
  await writeMounts(caseDir, remaining);
  return { ok: true, removed: targets.length, remaining: remaining.length };
}

export async function listMounts(caseDir) {
  const mounts = await readMounts(caseDir);
  return mounts.map((m) => ({
    id: m.id,
    format: m.format,
    imagePath: m.imagePath,
    mountPoint: m.mountPoint,
    fsType: m.fsType,
    loop: m.loop,
    partition: m.partition,
    // Every mounted volume, not just the first: on a real Windows image the
    // volume the questions point at is the SECOND partition, so a listing that
    // showed only `mountPoint` made it look like only one volume existed.
    mounts: Array.isArray(m.mounts) ? m.mounts : (m.mountPoint ? [{ partition: m.partition, startSector: m.startSector, fsType: m.fsType, mountPoint: m.mountPoint, loop: m.loop, ok: true }] : []),
    createdAt: m.createdAt,
  }));
}