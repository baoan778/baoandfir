process.env.DFIR_AUTO_EVOLVE ||= '0';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { routeQuestion } from '../lib/route.js';
import { createCase, appendAnswer, readLatestVerifications } from '../lib/case-store.js';
import { verifyAnswer, verificationSummary } from '../lib/verify.js';
import { inspectCase } from '../lib/check.js';
import { renderReport } from '../lib/report.js';

const cases = [
  ['Windows 注册表 USB 最后插入时间', 'win-host', 'dfir-windows-host'],
  ['内存里 lsass 注入与网络连接', 'memory', 'dfir-memory-volatility3'],
  ['pcap 里 HTTP 下载了哪些文件', 'pcap', 'dfir-pcap-tshark'],
  ['Linux auth.log 登录失败与 sudo 命令', 'linux-server', 'dfir-linux-server'],
  ['SQLCipher 业务库取件码统计', 'database-app', 'dfir-database-app'],
  ['用 BootMagix 仿真启动 E01 并拿运行时密钥', 'emulation', 'dfir-emulation-boot'],
  ['图片 LSB 隐写怎么解', 'stego-encoding', 'dfir-encryption-stego'],
  ['跨检材时间线：谁先登录', 'timeline', 'dfir-timeline'],
];
for (const [q, type, skill] of cases) {
  const r = routeQuestion({ question: q, evidenceKinds: ['disk'] });
  assert.equal(r.type, type, q);
  assert.equal(r.techSkill, skill, q);
  assert.ok(r.prompt.includes('dfir-role-worker'), q);
}

// 2026-11-22 实战回归：六板块的真题题干 + 真实 section。
// 改前 server→mobile-app、binary→emulation、iot→database-app 三条错路由，
// 根因是 routeQuestion 不看 section、且 TYPES 缺 binary/iot 两类。
const sectionCases = [
  ['mobile', '手机检材 userdata.tar：Android ID、SSID 连接时间、AI APP 生成视频、加密工具、剪辑软件、聊天记录', 'mobile-app', 'dfir-mobile'],
  ['windows', 'Windows 计算机检材 PC.E01：自启动清理脚本、VeraCrypt 隐藏卷、BitLocker 恢复密钥藏在图片、财务 Excel 密码', 'win-host', 'dfir-windows-host'],
  ['server', 'Linux 服务器三节点 E01：nginx 站点、MySQL 商城数据库、Docker、匿名聊天室、备份脚本加密', 'linux-server', 'dfir-linux-server'],
  ['binary', '恶意程序 exe 逆向：反调试 API、勒索扩展名、日志路径、密钥生成、Feistel/RC4、解密 Encrypted.enc.exe', 'binary-reverse', 'dfir-binary-reverse'],
  ['pcap', '流量包 chip.pcap：攻击者 IP、辅助密钥、归档密码、隐写信道会话号', 'pcap', 'dfir-pcap-tshark'],
  ['iot', '物联网固件 小爱音箱.bin：binwalk 拆包、squashfs、XOR 侧车、.so 符号表、log 数据库、ARP 缓存', 'iot-firmware', 'dfir-iot-firmware'],
];
for (const [section, q, type, skill] of sectionCases) {
  const r = routeQuestion({ question: q, section, evidenceKinds: ['disk', 'image'] });
  assert.equal(r.type, type, `section=${section}: ${q}`);
  assert.equal(r.techSkill, skill, `section=${section}`);
  assert.equal(r.section, section);
}

// 无 section 时仍按题面打分：固件/逆向两类不能只靠 section 才认得出来。
assert.equal(routeQuestion({ question: '固件 binwalk 拆出 squashfs，XOR 侧车怎么还原' }).type, 'iot-firmware');
assert.equal(routeQuestion({ question: '样本有反调试，Feistel 加密，要求静态分析' }).type, 'binary-reverse');

const dir = await mkdtemp(join(tmpdir(), 'dfir-route-'));
const original = process.cwd();
process.chdir(dir);
try {
  await writeFile('disk.raw', 'forensic data');
  const c = await createCase({
    baseDir: dir,
    caseName: 'route-test',
    evidence: [{ path: 'disk.raw' }],
    questions: [
      { id: 'Q1', text: '答案？' },
      { id: 'Q2', text: '答案？' },
    ],
  });
  await appendAnswer(c.caseDir, {
    questionId: 'Q1',
    answer: 'A',
    basis: 'disk.raw offset 0 command head output',
    evidenceRefs: ['ev-1'],
    confidence: 'high',
    status: 'answered',
    method: 'ges',
  });
  // 委托方给定哈希时不重算，且必须标明来源（2026-11-22：44 GB 全量重算耗 142 秒）。
  const given = 'a'.repeat(64);
  const c2 = await createCase({
    baseDir: dir,
    caseName: 'hash-source-test',
    evidence: [{ path: 'disk.raw', sha256: given }],
  });
  assert.equal(c2.evidence[0].sha256, given);
  assert.equal(c2.evidence[0].sha256Source, 'provided');
  const c3 = await createCase({ baseDir: dir, caseName: 'hash-computed-test', evidence: [{ path: 'disk.raw' }] });
  assert.equal(c3.evidence[0].sha256Source, 'computed');
  assert.notEqual(c3.evidence[0].sha256, given);
  await assert.rejects(
    () => createCase({ baseDir: dir, caseName: 'hash-bad', evidence: [{ path: 'disk.raw', sha256: 'not-a-hash' }] }),
    /64 位十六进制/,
  );

  const v = await verifyAnswer(c.caseDir, {
    questionId: 'Q1',
    verdict: 'pass',
    basis: 'independent wsl read of disk.raw offset 0',
    method: 'wsl-mount',
    crossChecks: ['offset 0', 'sha256'],
  });
  assert.equal(v.verdict, 'pass');
  assert.equal(v.independent, true);
  assert.equal(v.verified, 1);
  const latest = await readLatestVerifications(c.caseDir);
  assert.equal(latest.get('Q1').verdict, 'pass');

  let pro = await inspectCase(c.caseDir, { modelClass: 'unknown' });
  assert.equal(pro.counts.verified, 1);
  assert.equal(pro.issues.filter((i) => i.code === 'unverified').length, 0);

  // Change the answer: the old verdict must become stale.
  await appendAnswer(c.caseDir, {
    questionId: 'Q1',
    answer: 'B',
    basis: 'disk.raw offset 0 command head output',
    evidenceRefs: ['ev-1'],
    confidence: 'medium',
    status: 'answered',
    method: 'ges',
  });
  const summary = await verificationSummary(c.caseDir);
  assert.equal(summary.stale, 1);
  pro = await inspectCase(c.caseDir, { modelClass: 'unknown' });
  assert.ok(pro.issues.some((i) => i.code === 'verification-stale'));

  // Lite must not demand a verdict.
  const lite = await inspectCase(c.caseDir, { modelClass: 'unknown' });
  assert.equal(lite.issues.filter((i) => i.code === 'unverified').length, 0);
  const report = renderReport({
    caseObj: c,
    answers: new Map([['Q1', { questionId: 'Q1', answer: 'B', basis: 'disk.raw offset 0', confidence: 'medium', status: 'answered' }]]),
    notes: [],
    mode: 'lite',
  });
  assert.ok(report.includes('| 题号 | 答案 | 依据（证据） | 置信度 | 状态 |'));
  assert.ok(!report.includes('## 5. 时间线'));
  assert.ok(!report.includes('## 7. 附录'));

  console.log('route/verify/report-lite tests OK');
} finally {
  process.chdir(original);
  await rm(dir, { recursive: true, force: true });
}
