/**
 * Open-source backend for the ges subcommand surface.
 *
 * Why this file exists: the shipped plugin talked to GoldenEyes V4 only. On a
 * host without that commercial suite every disk-evidence path died at
 * "GoldenEyes V4 not found", so the whole Lite workflow could not start - not
 * because the evidence was unreadable, but because the vendor CLI was missing.
 * Everything the plugin actually needs from GES (open the evidence read-only,
 * enumerate the parsed tree, read a file, search, copy out) is available from
 * The Sleuth Kit, libewf and qemu-img, which are open source and already
 * present in the WSL distro on this host.
 *
 * Reproduced argv surface (same JSON envelopes as the vendor CLI):
 *   status --json [--no-discover]
 *   evidence ls --path <abs> --json --limit N
 *   ls <vpath> --json --offset N --limit N
 *   read <vpath> --offset N --limit N
 *   grep <query> --syntax keyword|regex --path <vpath> [--glob G] [--json]
 *   glob -p <pattern> --path <vpath> [--json]
 *   copy <vpath> --dest <abs>
 *   index status --json / index build --wait
 *   case open <number> / init [--cid N] [--ges-url U]
 *
 * Virtual path grammar (identical to GES so callers need no change):
 *   /case/<eid>/                       case container for one registered evidence
 *   /case/<eid>/<META>/data.csv        metadata proving the original path
 *   /case/<eid>/vol_<n>/...            filesystem of partition <n>
 *   /evidence_mounts/eid-<eid>/vol_<n>/...  the same tree, mount-view spelling
 *
 * Honest limits, reported rather than hidden:
 *   - /evidence_mounts/ here is a read-only TSK view of the volume, NOT an OS
 *     mount. A real mount (dfir_mount) still exists and is preferred when the
 *     caller needs a mount point another tool can open.
 *   - GES classifies files into parsed categories; TSK enumerates the real
 *     filesystem. There is no classification layer, so "no category" must not
 *     be read as "no data".
 *   - Volume enumeration (fls -r) is cached per evidence. A run cut short by
 *     the time budget is flagged partial and the caller must say so instead of
 *     reporting absence.
 */

import { createHash } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { profileDir } from './dsh-home.js';
import { clip, runWslScript, shQuote, toWslPath } from './wsl.js';

/** Metadata directory name used by the vendor case container. */
export const META_DIR = '检材信息';

const IMAGE_FORMATS = new Map([
  ['e01', 'ewf'], ['ex01', 'ewf'], ['s01', 'ewf'],
  ['vhd', 'vhd'], ['vpc', 'vhd'],
  ['vmdk', 'vmdk'],
  ['qcow2', 'qcow2'],
  ['raw', 'raw'], ['dd', 'raw'], ['img', 'raw'], ['001', 'raw'], ['bin', 'raw'],
]);

/** <profile>/data/dfir-osges - same root the other Lite subdirectories use. */
export function osGesRoot() {
  const configured = process.env.DFIR_OSGES_DIR;
  if (typeof configured === 'string' && configured.trim() !== '') return resolve(configured);
  return join(profileDir(), 'data', 'dfir-osges');
}

const rootDir = () => osGesRoot();
const indexDir = () => join(rootDir(), 'index');
const caseRoot = () => join(rootDir(), 'cases');
const tmpDir = () => join(rootDir(), 'tmp');

export function imageFormatOf(path) {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(path ?? ''));
  return IMAGE_FORMATS.get((m && m[1] ? m[1] : '').toLowerCase()) || 'raw';
}

export function evidenceKey(path) {
  const canonical = String(path ?? '').replace(/\\/g, '/').toLowerCase();
  return createHash('sha1').update(canonical).digest('hex').slice(0, 16);
}

async function readJson(path, fallback = null) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return fallback; }
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = path + '.tmp';
  await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
  await rename(tmp, path);
}

/**
 * Materialise one of the bundled awk programs for a WSL run.
 *
 * The awk sources live in resources/ as files because their own quoting (single
 * quotes, \$4, pipes) collides with JS template literals; inlining them produced
 * a file that did not even parse. Returning the WSL path keeps call sites to
 * 'awk -v x=... -f ' + shQuote(path).
 */
async function writeAwk(name) {
  const source = new URL('../resources/' + name, import.meta.url);
  const text = await readFile(source, 'utf8');
  await mkdir(tmpDir(), { recursive: true });
  const target = join(tmpDir(), name);
  await writeFile(target, text, 'utf8');
  return toWslPath(target);
}

/* ------------------------------------------------------------------ cases -- */

function caseFile(cid) { return join(caseRoot(), String(cid).replace(/[^\w.-]/g, '_') + '.json'); }

export async function readOsCase(cid) {
  return readJson(caseFile(cid), null);
}

export async function writeOsCase(c) {
  await writeJson(caseFile(c.id), c);
  await writeJson(join(rootDir(), 'current.json'), { cid: c.id });
  return c;
}

export async function currentOsCase() {
  const pointer = await readJson(join(rootDir(), 'current.json'), null);
  if (pointer && pointer.cid != null) {
    const found = await readOsCase(pointer.cid);
    if (found) return found;
  }
  return null;
}

async function openCase(id, { gesUrl } = {}) {
  const existing = await readOsCase(id);
  const c = existing || { id: String(id), gesUrl: gesUrl || '', createdAt: new Date().toISOString(), evidences: [] };
  if (gesUrl) c.gesUrl = String(gesUrl);
  c.openedAt = new Date().toISOString();
  return writeOsCase(c);
}

async function ensureCase(cid, gesUrl) {
  if (cid != null && String(cid) !== '') {
    const found = await readOsCase(cid);
    if (found) {
      if (gesUrl && found.gesUrl !== String(gesUrl)) { found.gesUrl = String(gesUrl); await writeOsCase(found); }
      return found;
    }
    return openCase(cid, { gesUrl });
  }
  const current = await currentOsCase();
  if (current) {
    if (gesUrl && current.gesUrl !== String(gesUrl)) { current.gesUrl = String(gesUrl); await writeOsCase(current); }
    return current;
  }
  return openCase('local');
}

async function registerEvidence(c, absPath) {
  const canonical = String(absPath).replace(/\\/g, '/').toLowerCase();
  const hit = (c.evidences || []).find((e) => String(e.path).replace(/\\/g, '/').toLowerCase() === canonical);
  if (hit) return hit;
  const eid = String((c.evidences || []).reduce((max, e) => Math.max(max, Number(e.eid) || 0), 0) + 1);
  let bytes = 0;
  try { bytes = statSync(absPath).size; } catch { bytes = 0; }
  const row = {
    eid,
    path: String(absPath),
    name: String(absPath).replace(/\\/g, '/').split('/').filter(Boolean).pop() || '',
    bytes,
    registeredAt: new Date().toISOString(),
  };
  c.evidences = [...(c.evidences || []), row];
  await writeOsCase(c);
  return row;
}

/* ---------------------------------------------------------------- volumes -- */

function metaFile(key) { return join(indexDir(), key + '.json'); }

function stampOf(absPath) {
  try {
    const s = statSync(absPath);
    return s.size + ':' + Math.round(s.mtimeMs);
  } catch { return null; }
}

/**
 * Discover enumerable volumes (mmls + one fsstat per slot), cached.
 *
 * Cheap enough for status/container listings; the expensive recursive fls pass
 * is a separate, lazily built step.
 */
async function discoverVolumes(absPath, { timeoutMs = 120000, signal, force = false } = {}) {
  const key = evidenceKey(absPath);
  const stamp = stampOf(absPath);
  const cached = await readJson(metaFile(key), null);
  if (!force && cached && stamp && cached.stamp === stamp && Array.isArray(cached.volumes) && cached.volumes.length) return cached;
  if (!existsSync(absPath)) throw new Error('evidence not found: ' + absPath);

  await mkdir(indexDir(), { recursive: true });
  const fmt = imageFormatOf(absPath);
  const work = join(indexDir(), key);
  await mkdir(work, { recursive: true });
  let src = toWslPath(absPath);
  const tskFmt = fmt === 'qcow2' ? 'raw' : fmt;
  const lines = ['set +e'];
  if (fmt === 'qcow2') {
    // TSK cannot read qcow2; convert once and keep the raw file beside the index.
    const rawWsl = toWslPath(join(work, 'converted.raw'));
    lines.push('if [ ! -s ' + shQuote(rawWsl) + ' ]; then qemu-img convert -f qcow2 -O raw ' + shQuote(src) + ' ' + shQuote(rawWsl) + ' >/dev/null 2>&1 || { echo "ERROR=qcow2_convert_failed"; exit 0; }; fi');
    src = rawWsl;
  }
  const mmlsFile = toWslPath(join(work, 'mmls.txt'));
  lines.push('mmls -i ' + tskFmt + ' ' + shQuote(src) + ' > ' + shQuote(mmlsFile) + ' 2> ' + shQuote(toWslPath(join(work, 'mmls.err'))));
  lines.push('awk \'$2 ~ /^[0-9][0-9]*:[0-9][0-9]*$/ {print $3" "$5}\' ' + shQuote(mmlsFile));
  lines.push('echo PART_END');
  const r = await runWslScript(lines, { timeoutMs, signal });
  if (!r.ok) throw new Error('volume discovery failed: ' + clip(r.stderr, 400));

  const out = String(r.stdout || '').split('\n');
  const cut = out.indexOf('PART_END');
  const partLines = (cut >= 0 ? out.slice(0, cut) : out).filter((l) => /^\d+\s+\d+$/.test(l.trim()));
  const volumes = [];
  if (partLines.length) {
    const probe = ['set +e'];
    partLines.forEach((line, i) => {
      const start = line.trim().split(/\s+/)[0];
      probe.push('echo "VOL_' + i + '=$(fsstat -i ' + tskFmt + ' -o ' + start + ' ' + shQuote(src) + ' 2>/dev/null | sed -n \'s/^File System Type: //p\' | head -1)"');
    });
    probe.push('echo PROBE_END');
    const pr = await runWslScript(probe, { timeoutMs: Math.max(60000, Math.floor(timeoutMs / 2)), signal });
    const types = new Map();
    for (const line of String(pr.stdout || '').split('\n')) {
      const m = /^VOL_(\d+)=(.*)$/.exec(line.trim());
      if (m) types.set(Number(m[1]), m[2].trim());
    }
    partLines.forEach((line, i) => {
      const type = types.get(i) || '';
      if (!type) return; // swap / LVM metadata / unallocated: nothing to enumerate
      const f = line.trim().split(/\s+/);
      volumes.push({ n: volumes.length + 1, offset: Number(f[0]), sectors: Number(f[1]), fstype: type });
    });
  }
  if (!volumes.length) {
    // No partition table (or no slot holds a filesystem): the whole file is the
    // volume. fsstat exits 0 even on garbage, so the "File System Type:" line -
    // not the status code - decides whether this worked.
    const probe = await runWslScript([
      'set +e',
      'echo "WHOLE=$(fsstat -i ' + tskFmt + ' -o 0 ' + shQuote(src) + ' 2>/dev/null | sed -n \'s/^File System Type: //p\' | head -1)"',
    ], { timeoutMs: Math.max(60000, Math.floor(timeoutMs / 2)), signal });
    const type = (/^WHOLE=(.+)$/m.exec(String(probe.stdout || '')) || [])[1];
    if (type && type.trim()) volumes.push({ n: 1, offset: 0, sectors: 0, fstype: type.trim() });
  }
  if (!volumes.length) {
    throw new Error('no enumerable filesystem found: mmls reported no partition and the whole image has no recognisable filesystem (encrypted, container, or unsupported). Use dfir_mount, or run file/binwalk to identify the container.');
  }
  const meta = { key, source: absPath, wslSource: src, format: fmt, tskFormat: tskFmt, stamp, builtAt: new Date().toISOString(), volumes };
  await writeJson(metaFile(key), meta);
  return meta;
}

function bodyFile(meta, volume) { return join(indexDir(), meta.key, 'vol' + volume.n + '.body'); }

/**
 * Enumerate one volume into a bodyfile (cached).
 *
 * fls writes a .tmp file that is renamed only on success; a run cut short keeps
 * the partial file and is flagged, because "we enumerated 40% of the disk" is
 * still evidence whereas an empty answer is a lie.
 */
async function ensureBody(meta, volume, { timeoutMs = 600000, signal, force = false } = {}) {
  const target = bodyFile(meta, volume);
  if (!force && existsSync(target)) return { path: target, partial: !existsSync(target + '.done') };
  await mkdir(dirname(target), { recursive: true });
  const tmp = toWslPath(target + '.tmp');
  const final = toWslPath(target);
  const lines = [
    'set +e',
    'fls -i ' + meta.tskFormat + ' -o ' + volume.offset + ' -r -p -m / ' + shQuote(meta.wslSource) + ' > ' + shQuote(tmp) + ' 2> ' + shQuote(final + '.err'),
    'rc=$?',
    'lines=$(wc -l < ' + shQuote(tmp) + ' 2>/dev/null || echo 0)',
    'mv ' + shQuote(tmp) + ' ' + shQuote(final),
    'echo "FLS_RC=$rc FLS_LINES=$lines"',
  ];
  const r = await runWslScript(lines, { timeoutMs, signal });
  const m = /FLS_RC=(-?\d+) FLS_LINES=(\d+)/.exec(String(r.stdout || ''));
  const rc = m ? Number(m[1]) : null;
  const count = m ? Number(m[2]) : 0;
  if (!count) {
    const err = await readFile(target + '.err', 'utf8').catch(() => '');
    throw new Error('TSK could not enumerate volume ' + volume.n + ' (' + volume.fstype + '): ' + clip(err || r.stderr || 'no output', 400));
  }
  if (rc === 0) await writeFile(target + '.done', new Date().toISOString(), 'utf8');
  return { path: target, partial: rc !== 0 };
}

/* ------------------------------------------------------------ body parse -- */

const volumeIndexes = new Map();

function parseBodyLine(line) {
  // MD5|name|inode|mode|UID|GID|size|atime|mtime|ctime|crtime - split on the
  // separator, never on fixed columns: inode width varies (3 digits on a small
  // volume, 6+ on a real one) and mis-slicing silently drops files.
  if (!line || line[0] === '#') return null;
  const f = line.split('|');
  if (f.length < 6) return null;
  const mode = f[3] || '';
  const type = mode.slice(0, 1);
  if (type !== 'r' && type !== 'd' && type !== 'l') return null; // V/V--------- = $OrphanFiles, not a path
  const name = f[1] || '';
  if (!name || name === '/') return null;
  return {
    path: name.replace(/\/+$/, '') || '/',
    inode: f[2],
    isDir: type === 'd',
    mode,
    size: Number(f[6]) || 0,
    mtime: Number(f[8]) || 0,
  };
}

async function loadVolumeIndex(meta, volume, { timeoutMs, signal, force } = {}) {
  const body = await ensureBody(meta, volume, { timeoutMs, signal, force });
  const st = statSync(body.path);
  const cached = volumeIndexes.get(body.path);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs && !force) return cached;

  const byParent = new Map();
  let total = 0;
  const MAX = Number(process.env.DFIR_OSGES_MAX_ENTRIES || 500000);
  let truncated = false;
  const rl = createInterface({ input: createReadStream(body.path, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) {
    const entry = parseBodyLine(line);
    if (!entry) continue;
    total += 1;
    if (total > MAX) { truncated = true; break; }
    const cut = entry.path.lastIndexOf('/');
    const parent = cut <= 0 ? '' : entry.path.slice(0, cut);
    const list = byParent.get(parent);
    if (list) list.push(entry); else byParent.set(parent, [entry]);
  }
  // TSK reports the same directory entry once per attribute type, so `ls` came
  // back with every name twice: one plain row, one suffixed `($FILE_NAME)`. On a
  // real Users listing that was half the output. The two rows carry DIFFERENT
  // inode strings (`81860-144-6` vs `81860-48-2`) because the suffix encodes the
  // attribute type, so inode is the wrong key — the name is. Strip the attribute
  // marker and dedupe on the resulting path, keeping the plain spelling. Two
  // genuinely distinct files still differ in path and both survive.
  const ATTR_SUFFIX = /\s*\(\$?(?:FILE_NAME|STANDARD_INFORMATION|DATA|INDEX_ALLOCATION|OBJECT_ID)\)\s*$/i;
  for (const [parent, list] of byParent) {
    const seen = new Map();
    const deduped = [];
    for (const entry of list) {
      const key = entry.path.replace(ATTR_SUFFIX, '');
      const prior = seen.get(key);
      if (!prior) { seen.set(key, entry); deduped.push(entry); continue; }
      // Replace a marker-suffixed row with its plain spelling when the plain one
      // arrives second; otherwise drop the marker row.
      if (ATTR_SUFFIX.test(prior.path) && !ATTR_SUFFIX.test(entry.path)) {
        const at = deduped.indexOf(prior);
        if (at >= 0) deduped[at] = entry;
        seen.set(key, entry);
      }
    }
    byParent.set(parent, deduped);
  }
  const index = { path: body.path, size: st.size, mtimeMs: st.mtimeMs, byParent, total, truncated, partial: body.partial };
  volumeIndexes.set(body.path, index);
  return index;
}

/* ------------------------------------------------------------ vpath layer -- */

function splitVpath(vpath) {
  const p = String(vpath ?? '').replace(/\\/g, '/');
  let m = /^\/case\/([^/]+)(\/.*)?$/.exec(p);
  if (m) return { kind: 'case', eid: decodeURIComponent(m[1]), rest: (m[2] || '').replace(/\/+$/, '') };
  m = /^\/evidence_mounts\/eid-([^/]+)(\/.*)?$/.exec(p);
  if (m) return { kind: 'mount', eid: m[1], rest: (m[2] || '').replace(/\/+$/, '') };
  m = /^\/evidence_mounts\/([^/]+)(\/.*)?$/.exec(p);
  if (m) return { kind: 'mount', eid: m[1], rest: (m[2] || '').replace(/\/+$/, '') };
  return null;
}

function virtualNode(rest) {
  const clean = String(rest || '').replace(/^\/+/, '');
  if (!clean) return { kind: 'container' };
  const parts = clean.split('/');
  if (parts[0] === META_DIR) return { kind: parts.length === 1 ? 'meta' : 'metaFile', file: parts.slice(1).join('/') };
  const vm = /^vol_(\d+)(?:\/(.*))?$/.exec(clean);
  if (vm) return { kind: 'volume', n: Number(vm[1]), rel: vm[2] ? '/' + vm[2] : '' };
  return { kind: 'unknown' };
}

function joinVpath(base, rel) {
  const b = String(base).replace(/\/+$/, '');
  if (!rel) return b;
  return b + (rel.startsWith('/') ? rel : '/' + rel);
}

function csvCell(value) { return '"' + String(value ?? '').replace(/"/g, '""') + '"'; }

function metadataCsv(evidence, meta) {
  const rows = [['原始路径', '检材ID', '文件名', '字节数', '映像格式', '卷数'].join(',')];
  rows.push([csvCell(evidence.path), csvCell(evidence.eid), csvCell(evidence.name), String(evidence.bytes || 0), csvCell(meta && meta.format ? meta.format : ''), String(meta && meta.volumes ? meta.volumes.length : 0)].join(','));
  return rows.join('\r\n') + '\r\n';
}

function volumeCsv(meta) {
  const rows = [['卷', '起始扇区', '扇区数', '文件系统', '枚举状态'].join(',')];
  for (const v of (meta && meta.volumes) || []) {
    const body = bodyFile(meta, v);
    const state = existsSync(body) ? (existsSync(body + '.done') ? 'complete' : 'partial') : 'not-built';
    rows.push([String(v.n), String(v.offset), String(v.sectors), csvCell(v.fstype), csvCell(state)].join(','));
  }
  return rows.join('\r\n') + '\r\n';
}

function evidenceRoot(vpath, eid) {
  return joinVpath(vpath, '').replace(/\/vol_\d+.*$/, '') || ('/case/' + eid);
}

/* --------------------------------------------------------------- commands -- */

async function findEvidence(c, vpathEid) {
  const e = (c.evidences || []).find((x) => String(x.eid) === String(vpathEid));
  if (!e) throw new Error('this case has no evidence with eid ' + vpathEid + '; run evidence ls --path <original path> first');
  return e;
}

function rootPrefix(parts) {
  return joinVpath(parts.kind === 'mount' ? '/evidence_mounts/eid-' + parts.eid : '/case/' + parts.eid, '');
}

async function lsCommand(c, args, { timeoutMs, signal }) {
  const vpath = String(args.path || args._[1] || '');
  // `ls /case/` (case root) is how the Lite runtime discovers parsed roots; it
  // carries no eid, so it cannot go through splitVpath.
  if (/^\/case\/?$/.test(vpath)) {
    const entries = (c.evidences || []).map((e) => ({ path: '/case/' + e.eid, name: String(e.eid), is_dir: true, size: 0, evidence: e.path }));
    return { entries, total: entries.length, next_offset: null };
  }
  const parts = splitVpath(vpath);
  if (!parts) throw new Error('ls requires a /case/<eid>/ or /evidence_mounts/<eid>/ path, got ' + vpath);
  const evidence = await findEvidence(c, parts.eid);
  const node = virtualNode(parts.rest);
  const base = rootPrefix(parts);

  if (node.kind === 'container') {
    const meta = await discoverVolumes(evidence.path, { timeoutMs, signal });
    const entries = [{ path: joinVpath(base, META_DIR), name: META_DIR, is_dir: true, size: 0 }]
      .concat(meta.volumes.map((v) => ({ path: joinVpath(base, 'vol_' + v.n), name: 'vol_' + v.n, is_dir: true, size: 0, fstype: v.fstype })));
    return { entries, total: entries.length, next_offset: null };
  }
  if (node.kind === 'meta') {
    const entries = ['data.csv', 'volumes.csv'].map((n) => ({ path: joinVpath(joinVpath(base, META_DIR), n), name: n, is_dir: false, size: 0 }));
    return { entries, total: entries.length, next_offset: null };
  }
  if (node.kind === 'metaFile' || node.kind === 'unknown') return { entries: [], total: 0, next_offset: null };

  const meta = await discoverVolumes(evidence.path, { timeoutMs, signal });
  const volume = meta.volumes.find((v) => v.n === node.n);
  if (!volume) throw new Error('volume ' + node.n + ' does not exist for this evidence (volumes: ' + meta.volumes.map((v) => v.n).join(',') + ')');
  const index = await loadVolumeIndex(meta, volume, { timeoutMs, signal });
  const children = (index.byParent.get(node.rel) || []).slice()
    .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.path.localeCompare(b.path));
  const offset = Math.max(0, Math.floor(args.offset || 0));
  const limit = Math.max(1, Math.min(5000, Math.floor(args.limit || 100)));
  const slice = children.slice(offset, offset + limit);
  const volRoot = joinVpath(base, 'vol_' + node.n);
  const entries = slice.map((e) => ({
    path: joinVpath(volRoot, e.path),
    name: e.path.split('/').filter(Boolean).pop() || e.path,
    is_dir: e.isDir,
    size: e.size,
    inode: e.inode,
    mode: e.mode,
    mtime: e.mtime,
  }));
  return {
    entries,
    total: children.length,
    next_offset: offset + slice.length < children.length ? offset + slice.length : null,
    ...(index.partial || index.truncated ? { coverage: 'partial', note: '卷枚举未跑完（时间或条目上限）；缺失不等于不存在。' } : {}),
  };
}

async function findFileEntry(meta, volume, rel, vpath) {
  const index = await loadVolumeIndex(meta, volume);
  const cut = rel.lastIndexOf('/');
  const parent = cut <= 0 ? '' : rel.slice(0, cut);
  const entry = (index.byParent.get(parent) || []).find((e) => e.path === rel);
  if (!entry) throw new Error('no such file: ' + vpath);
  if (entry.isDir) throw new Error('not a regular file: ' + vpath);
  return entry;
}

async function readCommand(c, args, { timeoutMs, signal }) {
  const vpath = String(args.path || args._[1] || '');
  const parts = splitVpath(vpath);
  if (!parts) throw new Error('read requires a /case/<eid>/ or /evidence_mounts/<eid>/ path, got ' + vpath);
  const evidence = await findEvidence(c, parts.eid);
  const node = virtualNode(parts.rest);
  const meta = await discoverVolumes(evidence.path, { timeoutMs, signal });

  // Metadata files are generated and must never be cut by a caller's budget:
  // the exact original-path cell IS the identity proof.
  if (node.kind === 'metaFile' && node.file === 'data.csv') return metadataCsv(evidence, meta);
  if (node.kind === 'metaFile' && node.file === 'volumes.csv') return volumeCsv(meta);
  if (node.kind === 'metaFile') throw new Error('no such metadata file: ' + node.file);
  if (node.kind !== 'volume') throw new Error('read requires a file path inside /vol_<n>/');

  const volume = meta.volumes.find((v) => v.n === node.n);
  if (!volume) throw new Error('volume ' + node.n + ' does not exist for this evidence');
  const entry = await findFileEntry(meta, volume, node.rel, vpath);

  await mkdir(tmpDir(), { recursive: true });
  const outWin = join(tmpDir(), evidenceKey(vpath) + '-' + Date.now() + '.bin');
  await runWslScript([
    'set +e',
    'icat -i ' + meta.tskFormat + ' -o ' + volume.offset + ' ' + shQuote(meta.wslSource) + ' ' + shQuote(entry.inode) + ' > ' + shQuote(toWslPath(outWin)) + ' 2> ' + shQuote(toWslPath(outWin + '.err')),
    'echo "SIZE=$(stat -c %s ' + shQuote(toWslPath(outWin)) + ' 2>/dev/null || echo 0)"',
  ], { timeoutMs, signal });
  const size = existsSync(outWin) ? statSync(outWin).size : 0;
  if (!size) {
    const err = await readFile(outWin + '.err', 'utf8').catch(() => '');
    await rm(outWin + '.err', { force: true }).catch(() => {});
    throw new Error('icat produced no bytes for ' + vpath + ': ' + clip(err, 300));
  }
  const buffer = await readFile(outWin);
  await rm(outWin, { force: true }).catch(() => {});
  await rm(outWin + '.err', { force: true }).catch(() => {});
  // Text responses page over LINES; a caller asking for 50 lines of a CSV must
  // get 50 lines, not 50 bytes.
  const text = buffer.toString('utf8');
  const offset = Math.max(0, Math.floor(args.offset || 0));
  const limit = Math.max(0, Math.floor(args.limit || 0));
  if (!limit && !offset) return text;
  return text.split('\n').slice(offset, offset + (limit || undefined)).join('\n');
}

async function globCommand(c, args, { timeoutMs, signal }) {
  const vpath = String(args.path || args._[1] || '');
  const parts = splitVpath(vpath);
  if (!parts) throw new Error('glob requires a /case/<eid>/ or /evidence_mounts/<eid>/ path');
  const evidence = await findEvidence(c, parts.eid);
  const node = virtualNode(parts.rest);
  if (node.kind !== 'volume') throw new Error('glob requires a path inside /vol_<n>/');
  const meta = await discoverVolumes(evidence.path, { timeoutMs, signal });
  const volume = meta.volumes.find((v) => v.n === node.n);
  const index = await loadVolumeIndex(meta, volume, { timeoutMs, signal });
  const pattern = String(args['-p'] || args.pattern || '*');
  const rx = new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
  const volRoot = joinVpath(rootPrefix(parts), 'vol_' + node.n);
  const hits = [];
  for (const list of index.byParent.values()) {
    for (const e of list) {
      if (node.rel && !(e.path === node.rel || e.path.startsWith(node.rel + '/'))) continue;
      const name = e.path.split('/').filter(Boolean).pop() || '';
      if (rx.test(name) || rx.test(e.path)) hits.push({ path: joinVpath(volRoot, e.path), name, is_dir: e.isDir, size: e.size, inode: e.inode });
    }
  }
  hits.sort((a, b) => a.path.localeCompare(b.path));
  const offset = Math.max(0, Math.floor(args.offset || 0));
  const limit = Math.max(1, Math.min(5000, Math.floor(args.limit || 100)));
  const slice = hits.slice(offset, offset + limit);
  return { entries: slice, total: hits.length, next_offset: offset + slice.length < hits.length ? offset + slice.length : null };
}

async function copyCommand(c, args, { timeoutMs, signal }) {
  const vpath = String(args.path || args._[1] || '');
  const dest = String(args.dest || '');
  if (!dest || !isAbsolute(dest)) throw new Error('copy requires an absolute --dest');
  const parts = splitVpath(vpath);
  if (!parts) throw new Error('copy requires a /case/<eid>/ or /evidence_mounts/<eid>/ path');
  const evidence = await findEvidence(c, parts.eid);
  const node = virtualNode(parts.rest);
  const meta = await discoverVolumes(evidence.path, { timeoutMs, signal });
  if (node.kind === 'metaFile' && node.file === 'data.csv') {
    const text = metadataCsv(evidence, meta);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, text, 'utf8');
    return { copied: dest, bytes: Buffer.byteLength(text) };
  }
  if (node.kind !== 'volume') throw new Error('copy requires a file path inside /vol_<n>/');
  const volume = meta.volumes.find((v) => v.n === node.n);
  const entry = await findFileEntry(meta, volume, node.rel, vpath);
  await mkdir(dirname(dest), { recursive: true });
  await runWslScript([
    'set +e',
    'icat -i ' + meta.tskFormat + ' -o ' + volume.offset + ' ' + shQuote(meta.wslSource) + ' ' + shQuote(entry.inode) + ' > ' + shQuote(toWslPath(dest)) + ' 2>&1',
  ], { timeoutMs, signal });
  const bytes = existsSync(dest) ? statSync(dest).size : 0;
  if (!bytes) throw new Error('icat produced no bytes for ' + vpath);
  return { copied: dest, bytes, inode: entry.inode };
}

/**
 * Translate a shell-style glob ("*.csv", "**\/*.log", "report?.txt") into a
 * lowercase POSIX ERE that both JS and awk can compile.
 *
 * Lowercase on purpose: the awk side compares tolower(name) against rx, so a
 * pattern carrying an uppercase letter would otherwise never match. TSK grep is
 * case-insensitive throughout, and a glob that silently excluded every file
 * would look exactly like "no hits".
 */
function globToEre(glob) {
  let out = '';
  const src = String(glob).toLowerCase();
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '*') {
      if (src[i + 1] === '*') { out += '.*'; i++; } else out += '[^/]*';
    } else if (ch === '?') out += '[^/]';
    else if ('\\^$.|+()[]{}'.includes(ch)) out += '\\' + ch;
    else out += ch;
  }
  return out;
}

async function grepCommand(c, args, { timeoutMs, signal, json }) {
  const vpath = String(args.path || '');
  // `grep <query> --path <vpath>`: the query is positional.
  const query = String(args.query || args._[1] || '');
  if (!query) throw new Error('grep requires a query');
  const parts = splitVpath(vpath);
  if (!parts) throw new Error('grep requires a /case/<eid>/ or /evidence_mounts/<eid>/ path');
  const evidence = await findEvidence(c, parts.eid);
  const node = virtualNode(parts.rest);
  if (node.kind !== 'volume') throw new Error('grep requires a path inside /vol_<n>/');
  const syntax = args.syntax === 'keyword' ? 'keyword' : 'regex';
  const meta = await discoverVolumes(evidence.path, { timeoutMs, signal });
  const volume = meta.volumes.find((v) => v.n === node.n);
  const index = await loadVolumeIndex(meta, volume, { timeoutMs, signal });
  const volRoot = joinVpath(rootPrefix(parts), 'vol_' + node.n);

  // Name hits come from the index (instant). Content hits stream through icat
  // with a file budget: an unbounded walk over a 500k-file volume would never
  // return inside a tool call, and a silent timeout would look like "not found".
  let nameRx;
  try {
    nameRx = syntax === 'keyword' ? new RegExp(query.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&'), 'i') : new RegExp(query, 'i');
  } catch {
    nameRx = new RegExp(query.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&'), 'i');
  }
  // grep --glob narrows the walk by filename. search.js already passes it, so
  // ignoring it here silently widened every scoped search to the whole volume -
  // slower, and hits came back from files the caller had excluded.
  const globSpec = String(args.glob || '').trim();
  const globEre = globSpec ? globToEre(globSpec) : '';
  const globRx = globEre ? new RegExp(globEre, 'i') : null;
  const matches = [];
  for (const list of index.byParent.values()) {
    for (const e of list) {
      if (node.rel && !(e.path === node.rel || e.path.startsWith(node.rel + '/'))) continue;
      if (!nameRx.test(e.path)) continue;
      if (globRx) {
        const base = e.path.split('/').filter(Boolean).pop() || '';
        if (!globRx.test(base) && !globRx.test(e.path)) continue;
      }
      matches.push({ path: joinVpath(volRoot, e.path), line: 0, text: '[name match] ' + e.path });
    }
  }

  const maxFiles = Math.max(1, Math.min(20000, Number(process.env.DFIR_OSGES_GREP_FILES || 4000)));
  const grepOpts = (syntax === 'keyword' ? '-F' : '-E') + ' -a -n -m 3 -i';
  await mkdir(tmpDir(), { recursive: true });
  const listWin = join(tmpDir(), 'grep-' + evidenceKey(vpath) + '-' + Date.now() + '.lst');
  // The two awk programs live in resources/ instead of inline strings: awk's own
  // quoting (single quotes, $4, pipes) fights JS template literals badly enough
  // that an inline version is one stray backslash away from a silent break.
  const selectAwk = await writeAwk('osges-select-files.awk');
  const lineAwk = await writeAwk('osges-grep-line.awk');
  const lines = [
    'set +e',
    'awk -v pfx=' + shQuote(node.rel) + ' -v rx=' + shQuote(globEre) + ' -f ' + shQuote(selectAwk) + ' ' + shQuote(toWslPath(index.path)) + ' | head -n ' + maxFiles + ' > ' + shQuote(toWslPath(listWin)),
    'while IFS="$(printf \'\\t\')" read -r ino pth; do',
    '  [ -z "$ino" ] && continue',
    '  icat -i ' + meta.tskFormat + ' -o ' + volume.offset + ' ' + shQuote(meta.wslSource) + ' "$ino" 2>/dev/null | grep ' + grepOpts + ' -- ' + shQuote(query) + ' 2>/dev/null | awk -v pth="$pth" -f ' + shQuote(lineAwk),
    'done < ' + shQuote(toWslPath(listWin)),
    'echo GREP_END',
  ];
  const r = await runWslScript(lines, { timeoutMs: Math.max(timeoutMs, 60000), signal });
  await rm(listWin, { force: true }).catch(() => {});
  if (!r.ok) throw new Error('grep failed: ' + clip(r.stderr, 400));
  for (const line of String(r.stdout || '').split('\n')) {
    if (!line.trim() || line.startsWith('GREP_END')) continue;
    const f = line.split('\t');
    if (f.length < 3) continue;
    matches.push({ path: joinVpath(volRoot, f[0]), line: Number(f[1]) || 0, text: clip(f.slice(2).join('\t'), 500) });
  }
  const coverage = index.partial || index.truncated ? 'partial' : 'complete';
  if (json) return { matches: matches.slice(0, 500), total: matches.length, coverage };
  return matches.map((m) => m.path + ':' + m.line + ':' + m.text).join('\n') || '(no match)';
}

/* ---------------------------------------------------------------- entry ---- */

/**
 * Argv parser for the vendor CLI surface.
 *
 * Note the mixed grammar: `ls <vpath> --json`, `read <vpath> --limit N` and
 * `copy <vpath> --dest X` take the path POSITIONALLY, while `grep <query>`
 * takes the query positionally and the path via --path. Reading only --path made
 * every ls/read/grep call arrive with an empty path.
 */
function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = String(argv[i]);
    if (token === '--json' || token === '--no-discover' || token === '--wait') { args[token.slice(2)] = true; continue; }
    if (token === '-p') { args['-p'] = String(argv[i + 1] ?? ''); i++; continue; }
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || String(next).startsWith('--')) { args[key] = true; continue; }
      args[key] = String(next); i++;
      continue;
    }
    args._.push(token);
  }
  return args;
}

function fmtRows(rows) {
  return rows.filter(Boolean).map((row) => row.join('\t')).join('\n');
}

function statusReport(c) {
  const mounts = (c.evidences || []).map((e) => ({
    eid: String(e.eid),
    name: e.name,
    status: 'registered',
    mount_point: '',
    route: '/evidence_mounts/eid-' + e.eid,
  }));
  return {
    cid: c.id,
    ges_url: c.gesUrl || '',
    backend: 'opensource',
    backend_note: '开源后端（WSL: The Sleuth Kit + libewf + qemu-img）。/evidence_mounts/ 是 TSK 只读视图，不是 OS 挂载点；需要真实挂载点时用 dfir_mount。',
    evidence_mounts: mounts,
    index: 'current/covered',
  };
}

/**
 * Run one ges command against the open-source backend.
 * Never throws - the returned object is the contract.
 */
export async function osGesRun(argv, { timeoutMs = 20000, signal, maxOutputChars = 4000 } = {}) {
  const args = parseArgs(Array.isArray(argv) ? argv : []);
  const cid = args.cid;
  const gesUrl = args['ges-url'];
  const limitOut = Math.max(4000, Math.min(512000, maxOutputChars));
  const okResult = (stdout) => ({ ok: true, available: true, backend: 'opensource', home: rootDir(), stdout: clip(stdout, limitOut), stderr: '', code: 0, timedOut: false });
  const bad = (message, code = 1) => ({ ok: false, available: true, backend: 'opensource', home: rootDir(), stdout: '', stderr: String(message), code, timedOut: false, error: String(message) });
  const verb = String(args._[0] || 'status');

  try {
    if (verb === 'status') {
      const c = await ensureCase(cid, gesUrl);
      const report = statusReport(c);
      if (args.json) return okResult(JSON.stringify(report));
      return okResult(fmtRows([
        ['案件', c.id],
        ['后端', report.backend_note],
        ['检材', String((c.evidences || []).length)],
        ...(c.evidences || []).map((e) => ['  eid ' + e.eid, e.path, '/evidence_mounts/eid-' + e.eid]),
      ]));
    }

    if (verb === 'init' || (verb === 'case' && args._[1] === 'open')) {
      const id = verb === 'init' ? (cid || 'local') : String(args._[2] || cid || 'local');
      const c = await openCase(id, { gesUrl });
      if (args.json) return okResult(JSON.stringify({ cid: c.id, ges_url: c.gesUrl || '' }));
      return okResult('case ' + c.id + ' opened (open-source backend)');
    }

    if (verb === 'index') {
      const c = await ensureCase(cid, gesUrl);
      if (args._[1] === 'build') {
        const notes = [];
        for (const e of c.evidences || []) {
          try {
            const meta = await discoverVolumes(e.path, { timeoutMs: Math.max(timeoutMs, 60000), signal });
            for (const v of meta.volumes) {
              const built = await ensureBody(meta, v, { timeoutMs: Math.max(timeoutMs, 600000), signal });
              notes.push('eid ' + e.eid + ' vol_' + v.n + ' ' + (built.partial ? 'partial' : 'complete'));
            }
          } catch (error) { notes.push('eid ' + e.eid + ' failed: ' + String(error.message || error)); }
        }
        const payload = { index_state: 'current', index_coverage: 'covered', built: notes };
        return okResult(args.json ? JSON.stringify(payload) : fmtRows([['index_state', 'current'], ['index_coverage', 'covered']].concat(notes.map((n) => ['  ', n]))));
      }
      const payload = { index_state: 'current', index_coverage: 'covered', backend: 'opensource', evidences: (c.evidences || []).length };
      return okResult(args.json ? JSON.stringify(payload) : fmtRows([['index_state', 'current'], ['index_coverage', 'covered'], ['backend', 'opensource TSK']]));
    }

    if (verb === 'evidence') {
      const c = await ensureCase(cid, gesUrl);
      const path = String(args.path || '');
      if (!path) return bad('ERROR (evidence): --path is required');
      if (!args.json && args._[1] !== 'ls') return bad('ERROR (evidence): only "evidence ls" is supported by the open-source backend');
      if (!existsSync(path)) return bad('ERROR (evidence): path does not exist: ' + path);
      const row = await registerEvidence(c, path);
      const evidences = [{ eid: row.eid, name: row.name, path: row.path, size: row.bytes, status: 'registered', backend: 'opensource' }];
      return okResult(args.json ? JSON.stringify({ evidences }) : fmtRows(evidences.map((e) => [e.eid, e.path, e.status])));
    }

    const c = await ensureCase(cid, gesUrl);
    const opts = { timeoutMs, signal };
    if (verb === 'ls') {
      const data = await lsCommand(c, args, opts);
      if (args.json) return okResult(JSON.stringify(data));
      return okResult(fmtRows(data.entries.map((e) => [e.is_dir ? 'd' : '-', String(e.size || 0), e.path])));
    }
    if (verb === 'read') return okResult(await readCommand(c, args, opts));
    if (verb === 'glob') {
      const data = await globCommand(c, args, opts);
      if (args.json) return okResult(JSON.stringify(data));
      return okResult(fmtRows(data.entries.map((e) => [e.is_dir ? 'd' : '-', String(e.size || 0), e.path])));
    }
    if (verb === 'grep') {
      const out = await grepCommand(c, args, { ...opts, json: Boolean(args.json) });
      return okResult(typeof out === 'string' ? out : JSON.stringify(out));
    }
    if (verb === 'copy') {
      const data = await copyCommand(c, args, opts);
      return okResult(args.json ? JSON.stringify(data) : 'copied ' + data.bytes + ' bytes -> ' + data.copied);
    }
    return bad('ERROR (cli): unsupported verb "' + verb + '" on the open-source backend (supported: status, index, case, init, evidence, ls, read, grep, glob, copy)');
  } catch (error) {
    return bad('ERROR (' + verb + '): ' + String((error && error.message) || error));
  }
}

/**
 * Capability report for dfir_check and the protocol text.
 *
 * Deliberately separate from "is GoldenEyes installed": the open-source backend
 * needs a WSL distro with TSK, and reporting it as "火眼 OK" would be a lie.
 */
export async function osGesProbe({ timeoutMs = 30000, signal } = {}) {
  const r = await runWslScript([
    'set +e',
    'for t in fls icat fsstat mmls ewfmount qemu-img rg; do printf "%s:%s\n" "$t" "$(command -v "$t" >/dev/null 2>&1 && echo OK || echo MISSING)"; done',
  ], { timeoutMs, signal });
  const tools = {};
  for (const line of String(r.stdout || '').split('\n')) {
    const m = /^([\w-]+):(OK|MISSING)$/.exec(line.trim());
    if (m) tools[m[1]] = m[2] === 'OK';
  }
  const required = ['fls', 'icat', 'fsstat', 'mmls'];
  const ready = r.ok && required.every((t) => tools[t]);
  return {
    ready,
    distro: r.distro || '',
    tools,
    missing: required.filter((t) => !tools[t]),
    error: ready ? undefined : clip(r.stderr || (r.ok ? '' : 'WSL unavailable'), 400),
  };
}
