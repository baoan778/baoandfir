// Regression guard for the two migration bugs found on 2026-11-16.
//
// Both were silent: the agent was told a working capability was missing, and
// nothing threw, so no other test noticed.
//
//   1. probeTools() read `probeTshark().path`, but probeTshark() reports the
//      resolved executable as `command` -- so tsharkPath was always null even
//      with Wireshark installed under Program Files.
//   2. findLocalTools() re-tested every catalog entry with existsSync(), which
//      is meaningless for surface='wsl' paths (/usr/bin/...) on Windows: all
//      34 WSL tools were flipped to present:false.
//
// Run: node test/migration-0151-test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { findLocalTools } from '../lib/lite-runtime.js';
import { probeTshark, probeCapinfos } from '../lib/pcap.js';
import { resolveJadx, resolveYara, resolveUpx, resolveRadare2, resolveBootmagix } from '../lib/tool-paths.js';

const CATALOG = new URL('../resources/local-tools.catalog.json', import.meta.url);
const catalog = JSON.parse(await readFile(CATALOG, 'utf8'));

// ── 1. probe shape contract ────────────────────────────────────────────────
// The field the rest of the code keys off must exist and be named `command`.
const ts = await probeTshark();
if (ts.available) {
  assert.equal(typeof ts.command, 'string', 'probeTshark().command must be the resolved executable');
  assert.ok(ts.command.length > 0, 'probeTshark().command must not be empty when available');
}
const ci = await probeCapinfos();
if (ci.available) {
  assert.equal(typeof ci.command, 'string', 'probeCapinfos().command must be the resolved executable');
}

// ── 2. WSL presence survives a Windows-side read ───────────────────────────
// The catalog is generated inside the distro, so its `present` is authoritative
// for surface='wsl'. Re-checking with existsSync() from Windows must not win.
const wslRows = catalog.tools.filter((t) => t.surface === 'wsl');
assert.ok(wslRows.length > 0, 'catalog must contain WSL capabilities');
const found = await findLocalTools('');
assert.equal(found.tools.length, catalog.tools.length, 'findLocalTools must return every catalog row for an empty query');
for (const row of wslRows) {
  const got = found.tools.find((t) => t.id === row.id);
  assert.ok(got, `catalog row missing from findLocalTools: ${row.id}`);
  assert.equal(
    got.present,
    Boolean(row.present),
    `${row.id}: WSL presence must come from the catalog, not existsSync() on Windows`,
  );
}

// At least one WSL capability must be present on any host that has a distro --
// otherwise the whole surface is invisible to the agent and this guard is moot.
const presentWsl = found.tools.filter((t) => t.surface === 'wsl' && t.present);
if (wslRows.some((t) => t.present)) {
  assert.ok(presentWsl.length > 0, 'at least one present WSL capability must stay visible');
}

// ── 3. Windows Wireshark rows exist and carry a real path ──────────────────
const tsRow = catalog.tools.find((t) => t.id === 'tshark');
const ciRow = catalog.tools.find((t) => t.id === 'capinfos');
assert.ok(tsRow, 'catalog must carry a Windows tshark row (it used to be WSL-only)');
assert.ok(ciRow, 'catalog must carry a Windows capinfos row');
if (ts.available) {
  assert.equal(tsRow.present, true, 'tshark row must be present when the probe found it');
  assert.ok(tsRow.path, 'tshark row must carry the resolved path, not an empty string');
}

// ── 4. Installed-but-invisible tooling stays registered ────────────────────
// This host had jadx, apktool, YARA, FLOSS, UPX, diec, radare2, PE-sieve and
// Ghidra under C:/Users/*/Tools, and none of them were in the catalog: `find`
// returned nothing and `run` rejected the toolId as unknown, so the agent could
// only reach them by hand-assembling a path -- the exact guessed-path behaviour
// the catalog exists to prevent. Same failure class as bug 2 above: a working
// capability reported as absent, with nothing throwing.
const RE_ROWS = ['jadx', 'apktool', 'yara', 'floss', 'upx', 'diec', 'radare2', 'pe-sieve', 'ghidra-headless'];
for (const id of RE_ROWS) {
  const row = catalog.tools.find((t) => t.id === id);
  assert.ok(row, `reverse-engineering tool must be registered in the catalog: ${id}`);
  assert.equal(row.surface, 'windows', `${id}: expected a Windows row`);
  assert.equal(row.mode, 'cli', `${id}: expected cli mode so dfir_tools run can reach it`);
  // The path is host-specific, so only assert it when the row claims presence.
  if (row.present) assert.ok(row.path, `${id}: present row must carry its resolved path`);
}

// Commercial suites with no open-source equivalent are reported through
// optionalToolReport()/resolvers, not advertised as permanently-false catalog
// rows -- a row that can never be present teaches the agent to distrust `find`.
for (const gone of ['bootmagix', 'thunder', 'sqlcipher']) {
  assert.equal(
    catalog.tools.find((t) => t.id === gone && t.surface === 'windows'),
    undefined,
    `${gone}: no Windows catalog row may advertise an unobtainable commercial CLI`,
  );
}
// ...but SQLCipher must remain reachable on the surface that actually has it.
assert.ok(
  catalog.tools.find((t) => t.id === 'wsl-sqlcipher'),
  'SQLCipher must stay registered on the WSL surface (the working build)',
);

// ── 5. Resolvers degrade to null instead of throwing ───────────────────────
// Dropping a catalog row must not break a licensed host: lib/emulate.js and
// lib/app.js call these resolvers at run time, and a machine without the
// suite has to get `null` (then the documented fallback), never an exception
// at import time.
const EMPTY = { env: {} };
for (const [name, fn] of [
  ['resolveJadx', resolveJadx],
  ['resolveYara', resolveYara],
  ['resolveUpx', resolveUpx],
  ['resolveRadare2', resolveRadare2],
]) {
  const got = fn(EMPTY);
  assert.ok(got === null || (typeof got === 'string' && got.length > 0), `${name}: must return a path or null, never undefined`);
}
// `null` (not '') is the documented absent shape here -- callers test falsiness.
assert.ok(!resolveBootmagix(EMPTY).cli, 'resolveBootmagix must report no CLI on a host without the commercial suite');
assert.ok(Array.isArray(resolveBootmagix(EMPTY).searched) && resolveBootmagix(EMPTY).searched.length > 0,
  'resolveBootmagix must still say which paths it searched, so dfir_check can explain the gap');

console.log(
  `ok: ${wslRows.length} WSL rows keep catalog presence; ` +
  `${RE_ROWS.length} RE rows registered; ` +
  `tshark=${ts.available ? ts.command : 'absent'}; capinfos=${ci.available ? ci.command : 'absent'}`,
);