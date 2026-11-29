// Question-sheet import test: the format the organiser actually ships.
//   node test/question-list-test.mjs
//
// Measured cost of not having this: ~40 steps / 80k tokens to read ONE 249-line
// sheet, because every route was refused by a different gate and each refusal
// pointed at another one. The parser itself has to be exact about two things that
// bit the first implementation:
//   - the FIRST section has no bare "手机取证" line, only "1. 手机取证问答题6 分未提交";
//   - numbering RESTARTS per section, so "Q1" alone is ambiguous.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseQuestionList, readQuestionList, topicForSection } from '../lib/question-list.js';

// The shipped layout: password line, first section ONLY via its progress header,
// then a second section with a bare line, and numbering restarting at 1.
const SHEET = [
  '密码：2026JuheCup@SZ86#Jie46',
  '',
  '1. 手机取证问答题6 分未提交',
  '1.请分析手机检材，该设备对应的Android ID是什么？【答案格式：abcd12345ssd55135】',
  '2. 手机取证问答题6 分未提交',
  '2.请分析手机检材，设备最后连接SSID的时间是什么？【答案格式：2000-01-01 01:01:01】',
  '',
  '计算机取证',
  '1. 计算机取证问答题8 分未提交',
  '1.请分析计算机检材，自启动清理脚本删除的临时文件完整路径是什么？【答案格式：C:\\Users\\Public\\Temp\\demo.txt】',
  '2. 计算机取证问答题10 分未提交',
  '2.请分析计算机检材，外层加密卷密码是什么？【答案格式：根据实际值填写】',
  '',
  '流量分析',
  '1. 流量分析问答题10 分未提交',
  '1.请分析流量包检材，发起攻击的外网主机 IP 是什么？【答案格式：192.168.0.1】',
  '',
].join('\n');

// ── full parse ───────────────────────────────────────────────────────────────
const all = parseQuestionList(SHEET);
assert.equal(all.total, 5, '应解析出 5 题，实际 ' + all.total);
assert.deepEqual(all.sections.map((s) => s.name), ['手机取证', '计算机取证', '流量分析']);
assert.deepEqual(all.sections.map((s) => s.count), [2, 2, 1]);
// The first section must NOT be filed under an empty name.
assert.equal(all.questions[0].section, '手机取证');
assert.equal(all.questions[0].topic, 'mobile');
assert.equal(all.questions[2].section, '计算机取证');
assert.equal(all.questions[2].topic, 'computer');
assert.equal(all.questions[4].topic, 'pcap', '流量分析 → pcap');
// Answer format is captured verbatim, backslashes intact (it is a Windows path).
assert.equal(all.questions[2].answerFormat, 'C:\\Users\\Public\\Temp\\demo.txt');
assert.equal(all.questions[0].answerFormat, 'abcd12345ssd55135');
assert.equal(all.questions[0].text, '请分析手机检材，该设备对应的Android ID是什么？');
assert.ok(all.numberingRestarts, '多板块且编号重启时必须标出歧义');
assert.equal(all.skipped.length, 0, '不应有被丢弃的行：' + JSON.stringify(all.skipped));

// ── section filter ───────────────────────────────────────────────────────────
const computer = parseQuestionList(SHEET, { section: '计算机取证' });
assert.equal(computer.matched, 2);
assert.deepEqual(computer.questions.map((q) => q.id), ['Q1', 'Q2']);
assert.ok(computer.questions.every((q) => q.topic === 'computer'));
// A substring ("计算机") must select "计算机取证" without the caller knowing the
// sheet's exact wording.
assert.equal(parseQuestionList(SHEET, { section: '计算机' }).matched, 2);
// An unknown section matches nothing but still reports the menu.
const none = parseQuestionList(SHEET, { section: '区块链取证' });
assert.equal(none.matched, 0);
assert.equal(none.sections.length, 3, '零命中时仍要回报可用板块，模型才能改参数');

// ── id schemes ───────────────────────────────────────────────────────────────
assert.deepEqual(parseQuestionList(SHEET, { section: '流量分析' }).questions.map((q) => q.id), ['Q1']);
assert.deepEqual(
  parseQuestionList(SHEET, { section: '流量分析', keepNumbers: false }).questions.map((q) => q.id),
  ['Q1'],
);
// A continuous counter over the kept list, for sheets handed out without numbers.
assert.deepEqual(
  parseQuestionList(SHEET, { section: '流量分析', keepNumbers: false, numberBase: 11 }).questions.map((q) => q.id),
  ['Q11'],
);

// ── tolerance ────────────────────────────────────────────────────────────────
// Header-only noise, password lines and blank lines must never become questions.
assert.equal(parseQuestionList('密码：x\n\n计算机取证\n').total, 0);
// Missing closing bracket still parses (sheets are hand-edited).
const loose = parseQuestionList('计算机取证\n1.请分析计算机检材，某值是什么？【答案格式：abc\n');
assert.equal(loose.total, 1);
assert.equal(loose.questions[0].answerFormat, 'abc');
// A truncated/garbage file yields zero questions and does NOT throw, so the caller
// can report "format unrecognised" instead of a stack trace.
assert.doesNotThrow(() => parseQuestionList('这不是题单\n随便什么内容\n'));
assert.equal(parseQuestionList('').total, 0);
assert.doesNotThrow(() => parseQuestionList(undefined));

// ── topics ───────────────────────────────────────────────────────────────────
assert.equal(topicForSection('服务器取证'), 'server');
assert.equal(topicForSection('二进制取证'), 'binary');
assert.equal(topicForSection('物联网取证'), 'iot');
assert.equal(topicForSection('手机取证'), 'mobile');
assert.equal(topicForSection('计算机网络取证'), 'computer', '复合板块名应按子串归类');
assert.equal(topicForSection('未知板块取证'), 'other');

// ── file read: bounds and errors ─────────────────────────────────────────────
const dir = await mkdtemp(join(tmpdir(), 'dfir-ql-'));
try {
  const file = join(dir, '题目.txt');
  await writeFile(file, SHEET, 'utf8');
  const read = await readQuestionList(file, { section: '计算机取证' });
  assert.equal(read.matched, 2);
  assert.equal(read.bytes > 0, true);
  assert.equal(read.path, file);

  await assert.rejects(() => readQuestionList(join(dir, 'missing.txt')), /ENOENT|no such file/i);
  const binary = join(dir, 'sheet.exe');
  await writeFile(binary, 'x');
  await assert.rejects(() => readQuestionList(binary), /txt\/md\/json\/csv|题单只接受/);
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log('question list test OK');
