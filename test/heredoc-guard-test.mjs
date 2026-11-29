// Heredoc / here-string script creation must not be swallowed by the Lite guard:
// the script BODY is file content to be written, not paths the current command
// executes. 2026-11-29 #10 — `cat > artifacts/tools/a21.py <<'PY' … PY` was
// rejected wholesale because a body path tripped the cross-case path scan, so
// the file was never created and the next `python a21.py` said "file not found".
//
// Run: node test/heredoc-guard-test.mjs
import assert from 'node:assert/strict';
import { stripScriptBodies, stripArgBodies, scanPaths } from '../lib/shell-scan.js';

// An absolute path OUTSIDE the case/evidence scope — if the body is scanned,
// the guard rejects the whole call.
const OOS = 'C:/Windows/System32/drivers/etc/hosts';

let failures = 0;
const check = (name, fn) => {
  try { fn(); console.log(`PASS  ${name}`); }
  catch (e) { failures += 1; console.log(`FAIL  ${name} -> ${e.message}`); }
};

check('POSIX heredoc body stripped; header/target/trailing kept', () => {
  const cmd = `cat > 'E:/case/artifacts/tools/a21.py' <<'PY'\nimport os\nopen(r'${OOS}')\nPY\necho done`;
  const out = stripScriptBodies(cmd);
  assert.ok(!out.includes('System32'), 'body path must be gone');
  assert.ok(out.includes("cat > 'E:/case/artifacts/tools/a21.py'"), 'header/target kept');
  assert.ok(out.includes('echo done'), 'trailing command kept');
});

check('POSIX heredoc with <<- and unquoted tag', () => {
  const cmd = 'cat <<-PY > out.txt\n\tfoo C:/Windows/x\n\tPY\nls';
  const out = stripScriptBodies(cmd);
  assert.ok(!out.includes('C:/Windows/x'), 'body stripped');
  assert.ok(out.includes('cat <<-PY > out.txt'), 'header kept');
  assert.ok(out.includes('ls'), 'trailing kept');
});

check('PowerShell here-string body stripped; Out-File target kept', () => {
  const cmd = `@'\nGet-Item '${OOS}'\n'@ | Out-File 'E:/case/artifacts/tools/a.ps1'`;
  const out = stripScriptBodies(cmd);
  assert.ok(!out.includes('System32'), 'body stripped');
  assert.ok(out.includes("Out-File 'E:/case/artifacts/tools/a.ps1'"), 'target kept');
});

check('non-heredoc command unchanged', () => {
  const cmd = 'tshark -r E:/case/x.pcap';
  assert.equal(stripScriptBodies(cmd), cmd);
});

check('stripArgBodies strips command only; keeps other args identical', () => {
  const a = { command: `cat > a.py <<'PY'\n${OOS}\nPY`, other: 'keep', path: 'p' };
  const b = stripArgBodies(a);
  assert.ok(!JSON.stringify(b).includes('System32'), 'command body stripped');
  assert.equal(b.other, 'keep');
  assert.equal(b.path, 'p');
});

check('scanPaths: heredoc-body path NOT scanned; command-line path IS scanned', () => {
  const bodyOnly = { command: `cat > 'E:/case/artifacts/tools/a.py' <<'PY'\nopen(r'${OOS}')\nPY` };
  assert.ok(!scanPaths(bodyOnly).absolute.some((p) => p.includes('System32')), 'body path must not be scanned');
  const cmdline = { command: `type ${OOS} > out.txt` };
  assert.ok(scanPaths(cmdline).absolute.some((p) => p.includes('System32')), 'command-line path must be scanned');
});

check('scanPaths: real out-of-scope path still surfaces when not in a heredoc', () => {
  // Guard still sees and can reject it — the fix must not open a hole for the
  // command line itself, only for authored script content.
  const a = scanPaths({ command: 'copy C:/Windows/x y' });
  assert.ok(a.absolute.some((p) => /Windows/.test(p)));
});

check('scanPaths: GES virtual path on command line preserved', () => {
  assert.ok(scanPaths({ command: 'dfir x /case/abc/data.csv' }).virtual.some((p) => p.startsWith('/case/')));
});

assert.equal(failures, 0, `${failures} heredoc-guard checks failed`);
console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
