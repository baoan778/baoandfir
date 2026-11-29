#!/usr/bin/env node
/**
 * Regenerate FULL-MANIFEST.json from the files on disk.
 *
 * verify-full.py checks the manifest against the tree; tools/manage-update.py
 * uses the same list as its install payload and drift baseline. Neither script
 * *writes* the manifest, so before this existed the list could only be produced
 * by hand, and any legitimate change (a new lib module, an edited persona)
 * silently left the bundle unverifiable.
 *
 * Membership is explicit: the same file families release/0.15.0 shipped, plus
 * whatever the tree carries now. Credentials, case evidence, model weights and
 * commercial binaries stay excluded. The release history itself (900K of frozen
 * per-version logs) left the tree in 0.15.2+; see release/README.md for the
 * reproducible archive command. Only release/README.md and the benchmark
 * fixture remain, and both are hashed.
 *
 * Usage: node tools/build-manifest.mjs [--check]
 *   --check  exit 1 when the manifest is stale instead of rewriting it
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MANIFEST = join(ROOT, 'FULL-MANIFEST.json');

/** Directories whose contents are hashed file-by-file. */
const INCLUDED_DIRS = ['docs', 'kb', 'lib', 'node_modules', 'release', 'resources', 'skills', 'test', 'tools'];

/** Top-level files that belong to the bundle. */
const INCLUDED_FILES = [
  'LICENSE', 'README.md', 'README.en.md', 'AGENTS.md', 'CONTRIBUTING.md', 'CHANGELOG.md',
  'SECURITY.md', 'NOTICE.md', 'build.mjs', 'cordis.patch.yml', 'dsh-plugin.json', 'package.json',
  'validate.cjs', 'verify-full.py',
];

/**
 * Never part of the bundle: local backups, caches, and anything that is not the
 * shipped artifact. A backup of the patch file must not be hashed, because
 * restoring it would make the manifest describe a file that is not shipped.
 */
const EXCLUDE = [
  /^FULL-MANIFEST\.json$/,
  /\.pristine-[^/]*$/,                       // manual backups
  // Loose corpus markdown stays out of the manifest; kb/corpus.json.gz carries
  // the same bytes and IS hashed. Reason: Windows Defender flags
  // kb/corpus/htb-misc/resources/cheatsheets/reverse-shells.md as
  // Backdoor:JS/WebShellz.E!MTB (ThreatID 2147943404) and deletes it, or leaves
  // it in place while failing every read with Errno 22 — either way a hashed
  // loose corpus makes verify-full.py fail on a clean clone. `tools/kb-pack.mjs`
  // packs/unpacks the identical tree, so nothing is lost.
  /^kb\/corpus\//,
  // Local-only assets: never shipped, so never hashed. A manifest entry for
  // them would make `verify-full.py` report "missing" on every clean clone.
  //   - kb/corpus.json.gz, kb/index.json: third-party writeups, no
  //     redistribution grant (docs/OPEN-SOURCE.md); built locally by
  //     tools/kb-fetch.mjs + tools/kb-build.mjs.
  //   - skills/thunder-*/: commercial APPAnalysis skill text; loaded from the
  //     product install at runtime by lib/skills.js.
  /^kb\/corpus\.json\.gz$/,
  /^kb\/index\.json$/,
  /^skills\/thunder-/i,
  /^skills\/THUNDER-SKILL-SOURCE\.md$/i,
  /(^|\/)node_modules\/\.cache\//,
  /(^|\/)\.DS_Store$/,
  /(^|\/)Thumbs\.db$/,
  /(^|\/)tmp-[^/]*$/,                        // scratch scripts
  /(^|\/)\.[^/]*$/,                          // dotfiles and dot-dirs
];

function skip(relPath) {
  return EXCLUDE.some((re) => re.test(relPath));
}

function walk(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    const rel = relative(ROOT, abs).split(sep).join('/');
    if (skip(rel)) continue;
    if (entry.isDirectory()) walk(abs, out);
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

function collect() {
  const files = [];
  for (const dir of INCLUDED_DIRS) {
    const abs = join(ROOT, dir);
    if (existsSync(abs)) walk(abs, files);
  }
  for (const name of INCLUDED_FILES) {
    if (existsSync(join(ROOT, name))) files.push(name);
  }
  return files.sort();
}

function entry(relPath) {
  const abs = join(ROOT, ...relPath.split('/'));
  const buf = readFileSync(abs);
  return {
    path: relPath,
    bytes: statSync(abs).size,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const plugin = JSON.parse(readFileSync(join(ROOT, 'dsh-plugin.json'), 'utf8'));
const previous = existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, 'utf8')) : null;

const files = collect().map(entry);

/**
 * The timestamp must describe the FILE SET, not the moment of the run: if it
 * moved on every invocation, --check would report a stale manifest forever and
 * the CI gate would be noise. Reuse the previous stamp while the file list and
 * hashes are unchanged.
 */
const sameAsPrevious = previous
  && Array.isArray(previous.files)
  && previous.files.length === files.length
  && previous.files.every((f, i) => f.path === files[i].path && f.sha256 === files[i].sha256);

const manifest = {
  package: pkg.name,
  version: plugin.version ?? pkg.version,
  edition: previous?.edition ?? 'Lite v4.2 FULL',
  host: previous?.host ?? 'bundled DSH ToolRuntime/AgentLoop; Windows Node 24',
  at: (sameAsPrevious && previous.at) || new Date().toISOString(),
  files,
};

const serialized = JSON.stringify(manifest, null, 2) + '\n';
const check = process.argv.includes('--check');

if (check) {
  const current = existsSync(MANIFEST) ? readFileSync(MANIFEST, 'utf8') : '';
  if (current !== serialized) {
    console.error('FULL-MANIFEST.json is stale. Run: node tools/build-manifest.mjs');
    process.exit(1);
  }
  console.log(`FULL-MANIFEST.json is current (${manifest.files.length} files)`);
  process.exit(0);
}

writeFileSync(MANIFEST, serialized, 'utf8');
console.log(`wrote FULL-MANIFEST.json: ${manifest.files.length} files, version ${manifest.version}`);
