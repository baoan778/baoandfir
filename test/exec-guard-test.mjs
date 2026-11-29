// Vetting policy for `dfir_tools run`.
//   node test/exec-guard-test.mjs
//
// The tool sits in the ADMIN set that skips the generic path whitelist, so this
// policy is the only thing between a model-supplied argv and a host process.
import assert from 'node:assert/strict';

import { binName, parseWslArgv, pathsIn, vetRun } from '../lib/exec-guard.js';

const CATALOG = [
  { id: 'wsl-tshark', surface: 'wsl', path: '/usr/bin/tshark', present: true, mode: 'cli' },
  { id: 'wsl-7z', surface: 'wsl', path: '/usr/bin/7z', present: true, mode: 'cli' },
  { id: 'sevenzip', surface: 'windows', path: 'C:/Program Files/7-Zip/7z.exe', present: true, mode: 'cli' },
  { id: 'memprocfs', surface: 'windows', path: '', present: false, mode: 'gui' },
];
const IN_CASE = (p) => /^\/mnt\/e\/case(\/|$)/.test(p) || /^E:[/\\]case([/\\]|$)/i.test(p);
const base = { catalog: CATALOG, isAllowedPath: IN_CASE };

const allows = (label, input, check = () => true) => {
  const r = vetRun({ ...base, ...input });
  check(r);
  return r;
};
const denies = (label, input, pattern) => {
  assert.throws(() => vetRun({ ...base, ...input }), pattern, `must refuse: ${label}`);
};

assert.equal(binName('/usr/bin/7z'), '7z');
assert.equal(binName('C:/Program Files/7-Zip/7z.exe'), '7z');
assert.deepEqual(pathsIn(['x', '--out=/mnt/e/case/a', 'E:\\case\\b']), ['/mnt/e/case/a', 'E:\\case\\b']);

// --- wsl.exe shapes -------------------------------------------------------
assert.deepEqual(parseWslArgv(['tshark', '-r', '/mnt/e/case/x.pcap']), { opts: [], commandIndex: 0 });
assert.equal(parseWslArgv(['--cd', '/mnt/e/case', '--', 'tshark']).commandIndex, 3);
for (const shape of [['-u', 'root', '--', 'bash'], ['-uroot', 'id'], ['--user=root', 'id'], ['--system', 'id']]) {
  assert.match(String(parseWslArgv(shape).denied), /绕过|提权|主机状态/, `must deny ${shape.join(' ')}`);
}
assert.equal(parseWslArgv(['--mount', '--vhd', 'x']).commandIndex, -1);
assert.equal(parseWslArgv(['--']).commandIndex, 1);

// --- legitimate runs ------------------------------------------------------
allows('wsl tshark inside case', {
  toolId: 'wsl',
  argv: ['tshark', '-r', '/mnt/e/case/x.pcap', '-Y', 'http'],
}, (r) => {
  assert.equal(r.surface, 'wsl');
  assert.equal(r.program, '/usr/bin/tshark');
  assert.deepEqual(r.args, ['-r', '/mnt/e/case/x.pcap', '-Y', 'http']);
});
allows('catalog wsl tool', { toolId: 'wsl-tshark', argv: ['-r', '/mnt/e/case/x.pcap'] }, (r) => {
  assert.equal(r.program, '/usr/bin/tshark');
  assert.equal(r.surface, 'wsl');
});
allows('windows CLI', { toolId: 'sevenzip', argv: ['x', 'E:/case/a.7z'] }, (r) => {
  assert.equal(r.surface, 'windows');
  assert.match(r.program, /7z\.exe$/);
});

// --- privilege escalation ------------------------------------------------
denies('wsl -u root', { toolId: 'wsl', argv: ['-u', 'root', '--', 'bash', '-c', 'id'] }, /wsl 参数被拒绝/);
denies('wsl -uroot', { toolId: 'wsl', argv: ['-uroot', '--', 'id'] }, /wsl 参数被拒绝/);
denies('wsl --user=root', { toolId: 'wsl', argv: ['--user=root', 'id'] }, /wsl 参数被拒绝/);
denies('wsl --system', { toolId: 'wsl', argv: ['--system', 'id'] }, /wsl 参数被拒绝/);
denies('wsl --mount', { toolId: 'wsl', argv: ['--mount', '--vhd', 'E:/case/a.vhdx'] }, /wsl 参数被拒绝/);
denies('wsl --import', { toolId: 'wsl', argv: ['--import', 'x', 'y', 'z'] }, /wsl 参数被拒绝/);
denies('wsl -d switch', { toolId: 'wsl', argv: ['-d', 'docker-desktop', '--', 'tshark'] }, /wsl 参数被拒绝/);
denies('wsl --distribution switch', { toolId: 'wsl', argv: ['--distribution', 'other', 'tshark'] }, /wsl 参数被拒绝/);

// --- arbitrary code ------------------------------------------------------
denies('wsl bash -c', { toolId: 'wsl', argv: ['bash', '-c', 'id'] }, /解释器\/shell/);
denies('wsl sh', { toolId: 'wsl', argv: ['sh', '-c', 'id'] }, /解释器\/shell/);
denies('wsl python3 -c', { toolId: 'wsl', argv: ['python3', '-c', 'print(1)'] }, /解释器\/shell/);
denies('wsl node -e', { toolId: 'wsl', argv: ['node', '-e', '1'] }, /解释器\/shell/);
denies('wsl env launcher', { toolId: 'wsl', argv: ['env', 'bash', '-c', 'id'] }, /解释器\/shell/);
denies('wsl sudo', { toolId: 'wsl', argv: ['sudo', 'id'] }, /解释器\/shell/);
denies('wsl nested wsl', { toolId: 'wsl', argv: ['wsl.exe', 'id'] }, /解释器\/shell/);
denies('wsl interactive shell', { toolId: 'wsl', argv: [] }, /wsl 必须显式给出/);
denies('wsl bare --', { toolId: 'wsl', argv: ['--'] }, /wsl 必须显式给出/);
denies('script extension', { toolId: 'wsl', argv: ['x.py', 'a'] }, /WSL 程序未登记/);

// --- scope ---------------------------------------------------------------
denies('path outside case', { toolId: 'wsl', argv: ['tshark', '-r', '/mnt/d/secret.pcap'] }, /检材范围外路径已拒绝/);
denies('windows path outside case', { toolId: 'sevenzip', argv: ['x', 'D:/secret.7z'] }, /检材范围外路径已拒绝/);
denies('unregistered wsl program', { toolId: 'wsl', argv: ['nc', '-l', '1234'] }, /WSL 程序未登记/);

// --- catalog hygiene -----------------------------------------------------
denies('unknown tool', { toolId: 'nope', argv: [] }, /Unknown catalog toolId/);
denies('gui tool', { toolId: 'memprocfs', argv: [] }, /not installed|gui/);
denies('non-array argv', { toolId: 'wsl', argv: 'tshark' }, /must be an array/);
denies('nul byte', { toolId: 'wsl', argv: ['tshark', 'a\u0000b'] }, /NUL/);
denies('oversized argv', { toolId: 'wsl', argv: Array.from({ length: 129 }, () => 'x') }, /Too many argv/);

console.log('exec guard OK');
