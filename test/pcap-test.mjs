// PCAP tool smoke test against the real ir-competition capture.
//   $env:DFIR_PCAP = 'C:\...\capture.pcap'
//   node test/pcap-test.mjs
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { pcapDns, pcapExtract, pcapFlows, pcapHttp, pcapStream, pcapSummary, wslizeArgs } from '../lib/pcap.js';
import { skip } from './preconditions.mjs';

// WSL backend argument translation is pure, so it is asserted even when no
// capture is configured. The `--export-objects http,<dir>` case is the one that
// silently wrote into a directory literally named `C:\...`.
assert.deepEqual(
  wslizeArgs(['-r', 'E:\\dfir-work\\a.pcap', '--export-objects', 'http,E:\\cases\\out']),
  ['-r', '/mnt/e/dfir-work/a.pcap', '--export-objects', 'http,/mnt/e/cases/out'],
);
assert.deepEqual(wslizeArgs(['-Y', 'tcp.port==80', '-z', 'follow,tcp,ascii,0']), ['-Y', 'tcp.port==80', '-z', 'follow,tcp,ascii,0']);

// No baked-in path to *another machine's* capture: that file either is absent
// (it carries its own user's profile name) or is a different capture that
// silently changes what this test asserts. Require an explicit DFIR_PCAP for
// those. The capture bundled in test/fixtures/ is ours and is tracked in
// FULL-MANIFEST.json, so falling back to it is deterministic -- and it turns
// this file from a vacuous pass into a real 1203-packet run.
import { fileURLToPath } from 'node:url';
const BUNDLED = fileURLToPath(new URL('./fixtures/sample.pcap', import.meta.url));
const pcap = process.env.DFIR_PCAP || BUNDLED;
if (!existsSync(pcap)) {
  // skip(), not a lowercase console.log + exit 0: the runner only counts
  // /^SKIP / as skipped, so the old form was reported as a PASS that never ran.
  skip(`no capture configured (${pcap}); set DFIR_PCAP to a real .pcap`);
}

const summary = await pcapSummary(pcap, { timeoutMs: 120000 });
assert.equal(summary.ok, true, summary.error);
assert.ok(summary.facts['Number of packets'], 'capinfos packet count');
assert.ok(summary.packetCount > 1000, `packetCount=${summary.packetCount}`);
assert.ok(summary.protocols.length > 0, 'protocol hierarchy parsed');

const http = await pcapHttp(pcap, { limit: 5, timeoutMs: 120000 });
assert.equal(http.ok, true, http.error);
assert.ok(http.rows.length > 0, 'http requests found');

const dns = await pcapDns(pcap, { limit: 5, timeoutMs: 120000 });
assert.equal(dns.ok, true, dns.error);

const flows = await pcapFlows(pcap, { limit: 5, timeoutMs: 120000 });
assert.equal(flows.ok, true, flows.error);
assert.ok(flows.rows.length > 0, 'tcp conversations found');

const stream = await pcapStream(pcap, 0, { maxChars: 2000, timeoutMs: 120000 });
assert.equal(stream.ok, true, stream.error);
assert.ok(stream.text.length > 0 || stream.truncated);

const dir = await mkdtemp(join(tmpdir(), 'dfir-pcap-'));
try {
  const extract = await pcapExtract(pcap, join(dir, 'http'), { filter: 'http', timeoutMs: 180000 });
  assert.equal(extract.ok, true, extract.error);
  assert.equal(extract.filter, 'http', 'filter must reach the tshark argv');
  assert.ok(extract.totalFiles >= extract.files.length, 'totalFiles counts files beyond the capped list');
  console.log(
    `pcap: ${summary.facts['Number of packets']} packets, ${summary.protocols.length} protocols, ` +
      `${http.rows.length} http, ${flows.rows.length} flows, ${extract.files.length} exported objects`,
  );
} finally {
  await rm(dir, { recursive: true, force: true });
}
console.log('pcap test OK');
