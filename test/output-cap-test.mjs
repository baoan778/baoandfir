// Output shaping test: pure functions, no host dependency.
//   node test/output-cap-test.mjs
import assert from 'node:assert/strict';

import {
  NOISE_PATTERNS,
  MAGIC_PROBE_BYTES,
  capText,
  detectMagic,
  extractOutputOptions,
  filterNoise,
  hexPreview,
  planOutput,
  shouldSniffBinary,
  sniffExtension,
} from '../lib/output-cap.js';

const buf = (...bytes) => Buffer.from(bytes.flatMap((b) => (Array.isArray(b) ? b : [b])));

// ── detectMagic ──────────────────────────────────────────────────────────────
assert.equal(detectMagic(Buffer.from('SQLite format 3\u0000rest of it')).kind, 'sqlite');
assert.equal(detectMagic(Buffer.from('SQLite format 3\u0000x')).ext, 'db');
assert.ok(detectMagic(Buffer.from('SQLite format 3\u0000x')).hint.includes('dfir_sqlite'));
assert.equal(detectMagic(buf([0x72, 0x65, 0x67, 0x66], [0, 1, 2])).kind, 'regf');
assert.equal(detectMagic(Buffer.from('ElfFile\u0000\u0001\u0002')).kind, 'evtx');
assert.equal(detectMagic(buf([0x50, 0x4b, 0x03, 0x04], [1, 2, 3])).kind, 'zip');
assert.equal(detectMagic(buf([0x89, 0x50, 0x4e, 0x47], [0x0d, 0x0a])).kind, 'png');
assert.equal(detectMagic(Buffer.from('MZ\u0090\u0000\u0003')).kind, 'pe');
assert.equal(detectMagic(Buffer.from('%PDF-1.7')).kind, 'pdf');
// Plain listings must stay text: a wrong 'binary' verdict would replace every
// `fls` result with a hex dump.
assert.equal(detectMagic(Buffer.from('r/r 4-128-1\tUsers\nr/r 3-128-2\tWindows\n')).kind, 'text');
// Chinese text is UTF-8 continuation bytes, not binary.
assert.equal(detectMagic(Buffer.from('检材目录：Users/Administrator\n')).kind, 'text');
// Real binary garbage with NULs is detected.
const garbage = Buffer.alloc(256);
for (let i = 0; i < garbage.length; i++) garbage[i] = i % 7 === 0 ? 0 : 0xfe;
assert.equal(detectMagic(garbage).kind, 'binary');

// ── shouldSniffBinary ────────────────────────────────────────────────────────
assert.equal(shouldSniffBinary('wsl-icat', ['-o', '1187840', 'PC.E01', '109044']), true);
assert.equal(shouldSniffBinary('wsl', ['icat', '-o', '1', 'x.E01', '5']), true);
assert.equal(shouldSniffBinary('/usr/bin/icat', []), true);
for (const id of ['wsl-fls', 'wsl-mmls', 'wsl-fsstat', 'wsl-sqlite3', 'wsl-strings']) {
  assert.equal(shouldSniffBinary(id, ['-r', 'x.E01']), false, id + ' 不应被嗅探');
}
assert.equal(shouldSniffBinary('wsl', ['fls', '-r', 'x.E01']), false);
assert.equal(shouldSniffBinary('sevenzip', ['l', 'a.7z']), false);

// ── filterNoise ──────────────────────────────────────────────────────────────
const flsSample = [
  'r/r 4-128-1\tUsers',
  'r/r 4-128-1 (FILE_NAME)\tUsers',
  'd/d 5-144-1\tUsers/Administrator',
  'r/r 6-128-2\tUsers/Administrator/.trae-cn/builtin/skills/x/SKILL.md',
  'r/r 7-128-2\tUsers/Administrator/.ai_completion/a.json',
  'r/r 8-128-2\tUsers/Administrator/AppData/Local/Microsoft/Windows/Explorer/x.db',
  'r/r 9-128-2\tUsers/Administrator/AppData/Local/Temp/kept.txt',
  'r/r 10-128-2\tUsers/Administrator/.cache/Cache/y',
  'r/r 11-128-2\tUsers/Administrator/project/node_modules/z.js',
  'r/r 12-128-2\tUsers/Administrator/.vscode/extensions/e/x',
  'r/r 13-128-2\tUsers/Administrator/.config/clash/config.yaml',
].join('\n');
const filtered = filterNoise(flsSample);
assert.ok(filtered.dropped >= 6, '应滤掉至少 6 行噪音，实际 ' + filtered.dropped);
assert.ok(!filtered.lines.some((l) => /\.trae-cn|\.ai_completion|node_modules|\.vscode\/extensions|Microsoft\/Windows/.test(l)), '噪音必须全部消失');
assert.ok(filtered.lines.some((l) => l.includes('.config/clash/config.yaml')), '有效行必须保留');
assert.ok(filtered.lines.some((l) => l.includes('AppData/Local/Temp/kept.txt')), 'Temp 下非噪音行必须保留');
assert.ok(filtered.patternsHit.length >= 5, '应报告命中的噪音模式');
// The paired $FILE_NAME row is a duplicate of the same entry, not new evidence.
assert.equal(filtered.lines.filter((l) => l.startsWith('r/r 4-128-1')).length, 1, 'FILE_NAME 重复行应去重');
// A genuinely different inode must survive.
const distinct = filterNoise('r/r 4-128-1 (FILE_NAME)\tA\nr/r 9-128-1 (FILE_NAME)\tB');
assert.equal(distinct.lines.length, 2, '不同 inode 不得被合并');

// ── capText ──────────────────────────────────────────────────────────────────
const many = Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n');
const capped = capText(many, { head: 50, maxBytes: 8192 });
assert.equal(capped.lines, 50);
assert.equal(capped.totalLines, 300);
assert.equal(capped.truncated, true);
assert.ok(capped.text.includes('line 0') && capped.text.includes('line 49'));
assert.ok(!capped.text.includes('line 50\n'));
const small = capText('a\nb\nc', { head: 50 });
assert.equal(small.truncated, false);
assert.equal(small.lines, 3);
// Byte cap must not split a multi-byte character.
const chinese = '检材目录' + '文'.repeat(4000);
const byteCapped = capText(chinese, { head: 2000, maxBytes: 900 });
assert.ok(Buffer.byteLength(byteCapped.text, 'utf8') <= 900, '字节上限必须生效');
assert.ok(!byteCapped.text.includes('\ufffd'), '不得切坏 UTF-8 序列');
assert.equal(byteCapped.truncated, true);
assert.equal(capText('', { head: 5 }).lines, 0);

// ── sniffExtension: the extension lie ────────────────────────────────────────
// Measured on the real image: four files under Program Files named .xlsx/.jpg/
// .docx/.rar were ALL PNGs. Discovering that one failed read at a time cost 8
// steps; one --magic listing has to say it.
const PNG = buf([0x89, 0x50, 0x4e, 0x47], [0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = buf([0xff, 0xd8, 0xff], [0xe0]);
const ZIP = buf([0x50, 0x4b, 0x03, 0x04], [0x14, 0x00]);
const RAR = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]);
{
  for (const name of ['价格表.xlsx', 'photo.jpg', '合同.docx', 'backup.rar']) {
    const s = sniffExtension(name, PNG);
    assert.equal(s.claimed, name.split('.').pop(), name + ' 声明的扩展名应被读出来');
    assert.equal(s.actual, 'png', name + ' 真实类型应为 png');
    assert.equal(s.mismatch, true, name + ' 必须被判为扩展名不符');
  }
  // Honest files stay clean. A zip that claims .xlsx/.docx/.apk is NOT a lie —
  // those formats ARE zip containers, and flagging them would cry wolf.
  assert.equal(sniffExtension('real.jpg', JPEG).mismatch, false);
  assert.equal(sniffExtension('book.xlsx', ZIP).mismatch, false);
  assert.equal(sniffExtension('合同.docx', ZIP).mismatch, false);
  assert.equal(sniffExtension('app.apk', ZIP).mismatch, false);
  assert.equal(sniffExtension('arch.rar', RAR).mismatch, false);
  assert.equal(sniffExtension('NTUSER.DAT', Buffer.from('regf')).mismatch, false);
  assert.equal(sniffExtension('notes.txt', Buffer.from('hello world')).mismatch, false);
  assert.equal(sniffExtension('a.exe', Buffer.from('MZ\u0090\u0000')).mismatch, false);
  // No extension at all is not a mismatch, and neither is an unknown blob.
  assert.equal(sniffExtension('noext', PNG).claimed, '');
  assert.equal(sniffExtension('noext', PNG).mismatch, false);
  assert.equal(sniffExtension('x.bin', Buffer.from([0x00, 0x01, 0x02, 0xfe])).actual, 'binary');
  assert.equal(MAGIC_PROBE_BYTES >= 8, true, '魔数探测至少需要 8 字节（rar5/OLE2）');
}

// ── hexPreview ───────────────────────────────────────────────────────────────
const hexed = hexPreview(Buffer.from('ABCDEFGHIJKLMNOPQRST'), 16);
assert.ok(hexed.includes('41 42 43'), 'hex 应含 ASCII 编码');
assert.ok(hexed.includes('|ABCDEFGHIJKLMNOP|'), 'ascii 列应对齐');
assert.equal(hexed.split('\n').length, 1, '16 字节只应一行');
assert.ok(hexPreview(Buffer.alloc(4096), 99999).split('\n').length <= 256);

// ── planOutput: binary must never reach the context ──────────────────────────
const sqliteBytes = Buffer.concat([Buffer.from('SQLite format 3\u0000'), Buffer.alloc(4096, 0x41)]);
const binaryRun = planOutput({
  toolId: 'wsl-icat',
  argv: ['-o', '1187840', 'PC.E01', '109044'],
  stdout: sqliteBytes,
  artifactPath: 'artifacts/exec/1.json',
  savedPath: 'artifacts/exec/1.db',
});
assert.equal(binaryRun.detected.kind, 'sqlite');
assert.ok(!binaryRun.output.includes('AAAA'), '二进制正文绝不能出现在输出里');
assert.ok(binaryRun.output.includes('dfir_sqlite'), '必须给出下一步专用工具');
assert.equal(binaryRun.savedPath, 'artifacts/exec/1.db');
assert.ok(binaryRun.hexPreview.length > 0, '应给出 hex 摘要');
assert.ok(binaryRun.output.length < 1000, '摘要必须短，实际 ' + binaryRun.output.length);

// ── planOutput: noisy text listing is filtered and capped ────────────────────
const noisy300 = Array.from({ length: 300 }, (_, i) =>
  i % 3 === 0
    ? `r/r ${i}-128-2\tUsers/Administrator/.trae-cn/builtin/skills/s${i}/SKILL.md`
    : `r/r ${i}-128-2\tUsers/Administrator/file${i}.txt`,
).join('\n');
const textRun = planOutput({ toolId: 'wsl-fls', argv: ['-o', '1187840', '-r', 'PC.E01'], stdout: noisy300, artifactPath: 'artifacts/exec/2.json' });
assert.equal(textRun.detected, null, '文本工具不应被嗅探');
assert.ok(textRun.shownLines <= 50, '行数必须 ≤ 50，实际 ' + textRun.shownLines);
assert.ok(textRun.truncated);
assert.ok(!textRun.output.includes('.trae-cn'), '噪音必须消失');
assert.ok(textRun.filtered.dropped > 0);
assert.ok(textRun.notes.some((n) => n.includes('截断')), '截断必须显式告知');
// Single-step budget: the whole object must stay far below the 4000-token target.
assert.ok(Buffer.byteLength(JSON.stringify(textRun), 'utf8') < 12000, '单步输出必须受控');

// --no-filter keeps the noise but still caps the bytes.
const unfiltered = planOutput({ toolId: 'wsl-fls', argv: ['-r', 'x'], stdout: noisy300, filter: false, head: 200 });
assert.ok(unfiltered.output.includes('.trae-cn'), '--no-filter 必须保留噪音');
assert.ok(unfiltered.totalLines > 0);

// icat on a TEXT file stays text.
const textIcat = planOutput({ toolId: 'wsl-icat', argv: ['-o', '1', 'x.E01', '9'], stdout: Buffer.from('handler:\n  - name: a\n') });
assert.equal(textIcat.detected.kind, 'text');
assert.ok(textIcat.output.includes('handler:'));

// ── extractOutputOptions ─────────────────────────────────────────────────────
const opts = extractOutputOptions(['-o', '1187840', '-r', 'PC.E01', '--head', '20', '--max-bytes=4096', '--no-filter']);
assert.deepEqual(opts.outputOptions, { head: 20, maxBytes: 4096, filter: false });
assert.deepEqual(opts.argv, ['-o', '1187840', '-r', 'PC.E01'], '标志必须从真实 argv 中剥离');
assert.deepEqual(extractOutputOptions(['-r', 'x']).outputOptions, { head: 50, maxBytes: 8192, filter: true });
assert.deepEqual(extractOutputOptions(['-r', 'x']).argv, ['-r', 'x']);
assert.throws(() => extractOutputOptions(['--head', '0']), /--head/);
assert.throws(() => extractOutputOptions(['--head', 'abc']), /--head/);
assert.throws(() => extractOutputOptions(['--max-bytes', '1']), /--max-bytes/);

// ── totality: nothing throws on hostile input ────────────────────────────────
for (const value of [undefined, null, '', 0, false, Buffer.alloc(0)]) {
  assert.doesNotThrow(() => planOutput({ toolId: 'wsl-fls', stdout: value }));
  assert.doesNotThrow(() => detectMagic(value ?? ''));
}
assert.doesNotThrow(() => capText(undefined));
assert.doesNotThrow(() => filterNoise(undefined));
assert.equal(NOISE_PATTERNS.length, 6);

// ── UTF-16 (Task Scheduler XML / .reg) must decode, not hex-dump ─────────────
{
  const xml = '<?xml version="1.0" encoding="UTF-16"?><Task><Actions><Exec>'
    + '<Command>powershell.exe</Command><Arguments>-File "D:\\PJ\\DeleteEnclog.ps1"</Arguments>'
    + '</Exec></Actions></Task>';
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]);
  const detected = detectMagic(le);
  assert.equal(detected.kind, 'text');
  assert.equal(detected.encoding, 'utf-16le');
  const planned = planOutput({ toolId: 'wsl-icat', argv: ['-o', '1187840', 'PC.E01', '94460'], stdout: le });
  assert.match(planned.output, /DeleteEnclog\.ps1/, 'UTF-16LE task XML must be readable text');
  assert.equal(planned.savedPath, '', 'decoded text must not be forced to a .bin artifact');
}

console.log('output cap test OK');
