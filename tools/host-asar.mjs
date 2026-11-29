/**
 * Read the running DSH installation (asar archive or extracted directory).
 *
 * Why this module exists: two maintenance tools need the same file. The
 * vendoring tool copies the host packages the plugin imports; the snapshot
 * tool extracts the host's `standard.patch.yml` that `build.mjs` derives
 * the preset from. Both used to carry their own reader, and after a DSH
 * upgrade the documented refresh path was a PowerShell one-liner that
 * required the Electron binary from one machine-specific install path
 * (`E:/AI/DeepseekHarness`, gone on this host). A plain-Node reader keeps the
 * refresh command identical everywhere and lets a test assert the pinned
 * snapshot still matches the host that is actually running.
 *
 * The asar format is simple: a 16-byte header, a JSON directory tree, then
 * file bytes at `16 + ceil(headerSize/4)*4 + offset`. Entries flagged
 * `unpacked` sit beside the archive in `<asar>.unpacked/`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Any host package proves the layout; dsh-tools is the one every caller needs. */
export const PROBE = '@deepseek-ai/dsh-tools';

/** Where an asar may nest the package root. */
const PREFIXES = [[], ['dsh'], ['resources'], ['dsh', 'resources'], ['resources', 'dsh']];

/** Candidate locations of the host package on this machine, best first. */
export function hostCandidates(explicit) {
  const home = os.homedir();
  const out = [];
  const push = (p) => {
    if (typeof p === 'string' && p.trim() !== '') out.push(path.resolve(p.trim()));
  };
  push(explicit);
  push(process.env.DSH_APP_ASAR);
  // dsh-tauri / dsh-desktop ship the harness as an asar under dependencies/dsh.
  for (const appDir of ['dsh-tauri', 'dsh-desktop']) {
    const base = path.join(home, 'AppData', 'Roaming', appDir);
    push(path.join(base, 'dependencies', 'dsh', 'deepseek-harness-pkg-windows.asar'));
    push(path.join(base, 'resources', 'app.asar'));
  }
  if (process.env.DSH_HOME) {
    const base = path.resolve(process.env.DSH_HOME);
    push(path.join(base, 'dependencies', 'dsh', 'deepseek-harness-pkg-windows.asar'));
    push(path.join(base, 'DSH Tauri', 'resources', 'app.asar'));
    push(path.join(base, 'DSH Tauri', 'resources', 'node_modules'));
  }
  push('E:/AI/DeepseekHarness/resources/app.asar');
  return out;
}

export function openAsar(file) {
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  const headerSize = head.readUInt32LE(12);
  if (headerSize <= 0 || headerSize > 64 * 1024 * 1024) {
    fs.closeSync(fd);
    throw new Error(`not an asar archive: ${file}`);
  }
  const raw = Buffer.alloc(headerSize);
  fs.readSync(fd, raw, 0, headerSize, 16);
  const tree = JSON.parse(raw.toString('utf8'));
  const base = 16 + Math.ceil(headerSize / 4) * 4;

  function entry(parts) {
    let n = tree;
    for (const part of parts) {
      if (!n.files || !n.files[part]) return null;
      n = n.files[part];
    }
    return n;
  }
  function read(parts) {
    const n = entry(parts);
    if (!n || n.size === undefined) return null;
    if (n.unpacked) return fs.readFileSync(path.join(file + '.unpacked', ...parts));
    const buf = Buffer.alloc(n.size);
    fs.readSync(fd, buf, 0, n.size, base + Number(n.offset));
    return buf;
  }
  function dir(parts) {
    const n = entry(parts);
    return n && n.files ? n.files : null;
  }
  return { read, dir, entry, close: () => fs.closeSync(fd) };
}

/** Normalize a plain directory into the same {read, dir} shape. */
export function openDir(root) {
  const read = (parts) => {
    const f = path.join(root, ...parts);
    return fs.existsSync(f) && fs.statSync(f).isFile() ? fs.readFileSync(f) : null;
  };
  const dir = (parts) => {
    const f = path.join(root, ...parts);
    if (!fs.existsSync(f) || !fs.statSync(f).isDirectory()) return null;
    const out = {};
    for (const name of fs.readdirSync(f)) out[name] = { isDir: fs.statSync(path.join(f, name)).isDirectory() };
    return out;
  };
  return { read, dir, close() {} };
}

/** Pick the host package root; an asar may nest the package one level down. */
export function locateHost(candidate) {
  const stat = fs.statSync(candidate);
  const reader = stat.isDirectory() ? openDir(candidate) : openAsar(candidate);
  for (const prefix of PREFIXES) {
    const pj = reader.read([...prefix, 'node_modules', ...PROBE.split('/'), 'package.json']);
    if (!pj) continue;
    return { reader, modules: [...prefix, 'node_modules'], manifest: JSON.parse(pj.toString('utf8')), root: candidate };
  }
  reader.close();
  return null;
}

/**
 * Find the host package, or report every candidate that failed.
 * Returns `{ host: null, tried }` instead of exiting, so callers can phrase
 * their own message (a test must SKIP, a tool must fail).
 */
export function findHost(explicit) {
  const tried = [];
  for (const candidate of hostCandidates(explicit)) {
    if (!fs.existsSync(candidate)) {
      tried.push(`  ${candidate} (missing)`);
      continue;
    }
    try {
      const host = locateHost(candidate);
      if (host) return { host, tried };
      tried.push(`  ${candidate} (no ${PROBE} inside)`);
    } catch (error) {
      tried.push(`  ${candidate} (${error.message})`);
    }
  }
  return { host: null, tried };
}