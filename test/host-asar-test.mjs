/**
 * The pinned host preset snapshot must match the DSH build that is running.
 *
 * The bug this pins down: `.standard.patch.yml` was refreshed by a PowerShell
 * one-liner that pointed at an Electron install path. When that install moved,
 * nothing failed — the snapshot stayed at rc.3 while the host ran rc.5, and the
 * next `build.mjs` produced a preset that lost the host's new rows (and gained a
 * duplicated `config:` key on skill-filesystem). `build.mjs` refuses to
 * overwrite until someone forces it, but only if someone remembers to run it.
 *
 * This test turns "the snapshot is stale" into a red gate on the machine that
 * actually runs the host, and SKIPs on a machine without a DSH installation.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { PROBE, findHost } from '../tools/host-asar.mjs';
import { skip } from './preconditions.mjs';

const { host, tried } = findHost();
if (!host) {
  skip(`本机没有可读取的 DSH 安装（试过 ${tried.length} 个位置）：host-asar / 快照同步无法验证`);
}

try {
  // 1. The reader located a real host and can read the package every caller needs.
  assert.match(String(host.manifest.version), /^\d+\.\d+\.\d+/,
    `host ${PROBE} version is not a version string: ${JSON.stringify(host.manifest.version)}`);

  const toolsPkg = JSON.parse(
    host.reader.read([...host.modules, ...PROBE.split('/'), 'package.json']).toString('utf8'),
  );
  assert.equal(toolsPkg.version, host.manifest.version,
    'the located @deepseek-ai/dsh-tools manifest changed between two reads');

  // 2. The host's standard preset is extractable and looks like a preset.
  const raw = host.reader.read([...host.modules, '@deepseek-ai', 'dsh-web-app', 'presets', 'standard.patch.yml']);
  assert.ok(raw, `host package carries no dsh-web-app/presets/standard.patch.yml (${host.root})`);
  const fromHost = raw.toString('utf8').replace(/\r\n/g, '\n');
  assert.ok(fromHost.includes('- id: preset-standard'), 'extracted file has no preset-standard row');
  const rows = fromHost.split('\n').filter((line) => /^\s*-\s+id:/.test(line)).length;
  assert.ok(rows >= 25, `extracted preset has only ${rows} rows; the reader probably read the wrong file`);

  // 3. The pinned snapshot is that exact text. A host upgrade that is not
  //    followed by `node tools/extract-standard.mjs` must fail loudly here,
  //    instead of silently deriving a preset from an older harness.
  const snapshot = readFileSync(fileURLToPath(new URL('../.standard.patch.yml', import.meta.url)), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.equal(snapshot, fromHost,
    'the pinned .standard.patch.yml no longer matches the running DSH host; ' +
    'run `node tools/extract-standard.mjs` and `node build.mjs`, then review the diff');
} finally {
  host.reader.close();
}

console.log('host preset snapshot matches the running DSH host');