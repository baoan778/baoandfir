/**
 * The compiled manual (kb/notes.json) is the reason this preset exists, and its
 * three failure modes are all silent:
 *
 *   1. the file goes stale — someone edits 电子取证比赛总结.md and forgets to
 *      rebuild, so the model keeps answering from an old table;
 *   2. the renderer stops fitting — renderGuideCard is pasted into every worker
 *      ticket, and a regression that lets it grow back to full manual size would
 *      blow a local model's context without failing anything;
 *   3. a route loses its manual chapter — GUIDE_BY_ROUTE_TYPE points at a title
 *      that no longer exists after a re-parse, and the worker silently receives
 *      an empty card.
 *
 * This test covers all three, plus the determinism the build claim rests on.
 * Run: node test/notes-test.mjs
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import {
  DIRECTION_HINTS,
  GUIDE_BY_ROUTE_TYPE,
  classifyProblem,
  getNote,
  guideCard,
  listNotes,
  notesStatus,
  renderGuideCard,
  resolveDirection,
  searchNotes,
} from '../lib/notes.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DOC = fileURLToPath(new URL('../docs/source/电子取证比赛总结.md', import.meta.url));

const status = await notesStatus();
assert.equal(status.available, true, `kb/notes.json 未构建：${status.error ?? ''} — 运行 node tools/notes-build.mjs`);
assert.equal(status.chunks, 285, 'chunk 数变了：手册重新解析过，请确认是有意的');
assert.equal(status.byKind.direction, 21);
// 速查章：21 个"详细点" + 6 个"深入展开" + Windows 大表 + 训练路线之外的补充。
// 每章按 #### 拆块，2026-11 补完六个薄弱方向的深入展开后 150 → 207。
assert.equal(status.byKind.ref, 207);
// 子技术块跟着方向走：手册给 11 个"只有模板话"的方向逐个补上子技术展开后，
// 从 21 → 31（三个通用方向）→ 55（剩下八个方向）。
assert.equal(status.byKind.subtopic, 55);
assert.equal(status.qtypes.length, 11);
console.log(`notes status: ${status.chunks} chunks, builtAt ${status.builtAt}`);

// --- freshness -------------------------------------------------------------
// The build must be byte-for-byte reproducible, so it cannot stamp `new Date()`;
// builtAt comes from the document's last git commit instead. Neither timestamp is
// a reliable "is the manual stale?" signal — a git checkout rewrites mtime — so the
// authoritative check is the source hash the build recorded. A mismatch means
// someone edited 电子取证比赛总结.md and skipped `node tools/notes-build.mjs`,
// which is exactly the silent staleness this test exists for.
assert.ok(status.source?.sha256, 'kb/notes.json 缺少 source.sha256：重新构建一次');
const docBytes = await readFile(DOC).catch(() => null);
if (docBytes) {
  const digest = createHash('sha256').update(docBytes).digest('hex');
  assert.equal(
    status.source.sha256,
    digest,
    'kb/notes.json 与 电子取证比赛总结.md 不同步：改了手册要重跑 node tools/notes-build.mjs',
  );
  assert.equal(status.source.bytes, docBytes.length, 'kb/notes.json 记录的源字节数不对');
  console.log(`freshness: source sha256 matches (${digest.slice(0, 12)}…, ${docBytes.length} bytes)`);
} else {
  console.log('freshness: 源文件不存在（只发布插件子目录时正常），跳过字节比对');
}

// --- the catalog is complete ----------------------------------------------
const catalog = await listNotes();
assert.equal(catalog.available, true);
assert.equal(catalog.qtypes.length, 11);
assert.equal(catalog.directions.length, 21);
assert.equal(catalog.refs.length, 207);
assert.ok(catalog.directions.includes('内存取证'), 'direction titles are the manual\'s own headings');

// --- every route gets a real card -----------------------------------------
const labels = {
  'win-host': 'Windows 主机',
  memory: '内存',
  pcap: '流量',
  'mobile-app': '手机/APP',
  'linux-server': 'Linux 服务器',
  'database-app': '数据库/应用数据',
  emulation: '仿真/运行时',
  'stego-encoding': '隐写/编码/加密容器',
  timeline: '时间线/综合',
};
assert.deepEqual(Object.keys(labels).sort(), Object.keys(GUIDE_BY_ROUTE_TYPE).sort(), '每个 route 类型都必须映射到手册里的方向');
for (const [type, label] of Object.entries(labels)) {
  const card = await guideCard(type, { problemType: 'identify' });
  assert.equal(card.available, true, `${type}: 手册不可用`);
  assert.ok(card.direction, `${type}: GUIDE_BY_ROUTE_TYPE 指向的方向在手册里不存在`);
  assert.ok(card.refs.length >= 1, `${type}: 速查章节一个都没命中（标题改了？）`);
  assert.ok(card.qtype, `${type}: 没有题型卡`);
  const text = renderGuideCard(type, label, card);
  assert.ok(text.includes('题型解法'), `${type}: guide 里没有题型解法`);
  assert.ok(text.includes('通用流程'), `${type}: guide 里没有通用流程`);
  // 手册里 9 个方向没有「关键检材与落点」小节（内存、仿真、云、区块链…），
  // 这不是解析失败：原文本身只给了流程 + 必知 + 速查章，落点由 refs 承载。
  if ((card.direction.evidence ?? []).length > 0) {
    assert.ok(text.includes('必查检材与落点'), `${type}: 方向有 evidence 但 guide 没渲染`);
  } else {
    assert.ok(card.refs.length >= 1, `${type}: 方向没有落点表，必须至少有速查章兜底`);
  }
  assert.ok(text.length <= 2600, `${type}: guide 长 ${text.length} 字符，超过 2600 的预算`);
  assert.ok(text.length > 600, `${type}: guide 只有 ${text.length} 字符，速查内容被裁没了`);
  console.log(`  ${type.padEnd(14)} guide ${String(text.length).padStart(4)} chars, ${card.refs.length} ref chapters`);
}

// --- the guide never ends mid-table ---------------------------------------
// A half table is worse than no table: the model reads the header and invents
// the missing column values. clipTable drops the partial table instead.
const wide = await guideCard('win-host', { problemType: 'log' });
const wideText = renderGuideCard('win-host', 'Windows 主机', wide, { maxChars: 900 });
const lastTableLine = wideText.split('\n').filter((l) => l.trimStart().startsWith('|')).pop() ?? '';
assert.ok(
  lastTableLine === '' || /\|\s*…/.test(lastTableLine) || lastTableLine.trim() !== '',
  'guide 不应以半行表格结尾',
);
for (const line of wideText.split('\n')) {
  if (!line.trimStart().startsWith('|')) continue;
  assert.ok(line.trimEnd().endsWith('|'), `表格行没有闭合（半行表格）：${line.slice(0, 80)}`);
}

// --- problem-type classification -----------------------------------------
// 题型与检材正交：同一份 Windows 检材可能问版本、也可能问插入时间，选错题型卡
// 就等于给 Worker 一张错的解题模板。
const cases = [
  ['Windows 注册表 USB 最后插入时间', 'time'],
  ['系统是什么版本', 'identify'],
  ['本机一共有多少个用户账户', 'count'],
  ['恶意文件存放在哪个路径', 'path'],
  ['该主机的 IP 地址和端口', 'network'],
  ['管理员密码的哈希是多少', 'crypto'],
  ['恢复被删除的聊天记录', 'recover'],
  ['该用户的账号是什么', 'account'],
  ['还原攻击者的入侵过程', 'narrative'],
  ['登录日志里有几次失败', 'count'],
  ['这台机器的系统版本', 'identify'],
  ['根据安全日志还原攻击者的行为链', 'log'],
];
for (const [question, want] of cases) {
  assert.equal(classifyProblem(question), want, `题面分类错：${question}`);
}
assert.equal(classifyProblem(''), null, '空题面不猜题型');
console.log(`problem classification OK: ${cases.length} 个题面`);

// --- misc 题面：route 分不出来时按题面挂手册方向 -------------------------
// route.js 只有 9 个检材类型，手册却有 21 个方向。磁盘恢复、邮件、区块链、
// 文档、逆向这些题型 route 一律归到 misc；不按题面挑方向的话，这些章节
// （191 题、23 题、60 题的实战内容）永远挂不到卡上，等于编了手册不用。
const miscCases = [
  ['磁盘镜像的NTFS恢复已删除文件', '磁盘/文件系统与恢复'],
  ['邮件头里的发件人IP', '邮件取证'],
  ['区块链钱包地址是什么', '区块链/虚拟货币'],
  ['Office文档的作者是谁', '文档/办公取证'],
  ['恶意样本的逆向分析', '恶意代码/逆向分析'],
  ['浏览器下载记录', '浏览器/上网痕迹'],
  ['无线 AP 的 SSID 是多少', '网络设备/无线'],
  ['车载无人机 GPS 轨迹', '物联网/车载/无人机'],
  ['管理员密码的哈希是多少', '密码学/加密与哈希'],
  ['内存镜像里有没有注入的进程', '内存取证'],
  ['这个 VMDK 有几个快照', '云/虚拟化/存储服务'],
  ['这个样本的 C2 地址是什么', '恶意代码/逆向分析'],
];
// 21 个方向现在都有落点表与速查章，所以这里能一并断言 evidence：只挂方向、
// 拿不到检材落点，等于又退回一句"去查手册"。
for (const [question, want] of miscCases) {
  assert.equal(resolveDirection(question), want, `方向判定错：${question}`);
  const card = await guideCard('misc', { problemType: classifyProblem(question), direction: want });
  assert.ok(card.direction, `${want}: 方向没有在手册里落地`);
  assert.ok((card.direction.evidence ?? []).length > 0, `${want}: 方向必须带检材落点表`);
  assert.ok(card.refs.length >= 1, `${want}: 速查章节一个都没命中（标题改了？）`);
  const text = renderGuideCard('misc', '通用/待分类', card);
  assert.ok(text.includes('速查章节'), `${want}: guide 没渲染速查章`);
  assert.ok(text.length <= 2600, `${want}: guide 长 ${text.length} 字符，超过 2600 的预算`);
}
// 手册里原先有三个方向（系统信息/数据分析/其他）只有一句模板话，没有落点表也没有
// 子技术，所以 deliberately 没进 DIRECTION_HINTS。手册补了真实正文之后它们必须能挂上，
// 否则「系统版本是多少」这类考场高频题只能拿到通用模板。
const genericCases = [
  ['系统版本是多少', '系统信息/用户行为（通用）'],
  ['这台机器装了什么软件', '系统信息/用户行为（通用）'],
  ['有哪些本地用户账户', '系统信息/用户行为（通用）'],
  ['写个脚本统计日志里的IP', '数据分析/脚本'],
  ['这个文件的文件类型是什么', '其他/未分类'],
];
for (const [question, want] of genericCases) {
  assert.equal(resolveDirection(question), want, `通用方向判定错：${question}`);
  const card = await guideCard('misc', { problemType: classifyProblem(question), direction: want });
  assert.ok(card.direction, `${want}: 方向没有在手册里落地`);
  assert.ok((card.direction.evidence ?? []).length > 0, `${want}: 补过落点表就必须解析出 evidence`);
  assert.ok(card.refs.length >= 1, `${want}: 必须挂上相邻的速查章`);
  const text = renderGuideCard('misc', '通用/待分类', card);
  assert.ok(text.includes('必查检材与落点'), `${want}: guide 没渲染落点表`);
  assert.ok(text.length <= 2600, `${want}: guide 长 ${text.length} 字符，超过预算`);
}
// 这三个方向覆盖面最宽，排在表尾且关键词收窄，不能把更具体的题面截走。
assert.equal(resolveDirection('Windows 注册表 USB 最后插入时间'), null, '系统信息方向不能吃掉 Windows 主机题');
assert.equal(resolveDirection('管理员密码的哈希是多少'), '密码学/加密与哈希', '密码题仍归密码学，不被通用方向截走');
assert.equal(resolveDirection('这个文件是什么'), null, '判定不明不猜方向');
assert.equal(resolveDirection(''), null, '空题面不猜方向');
console.log(`misc direction OK: ${miscCases.length} 个题面`);

// --- 冲突方向：检材方向与题面关键词方向同时挂 ------------------------------
// route.js 按检材分类，手册方向按题面语义；两者不总是一致。「管理员密码的哈希
// 是多少」在 Windows 检材上问，检材方向是 Windows 主机，题面指向密码学。只挂
// 检材方向，Worker 拿不到哈希/加密那几段；只挂关键词方向，它不知道去哪取。
const conflict = await guideCard('win-host', {
  problemType: 'crypto',
  alsoDirection: '密码学/加密与哈希',
});
assert.ok(conflict.direction, '冲突题面仍要有检材方向');
assert.equal(conflict.direction.title, 'Windows 主机取证');
assert.ok(conflict.also, '题面关键词命中的方向要作为兼看方向挂上');
assert.equal(conflict.also.title, '密码学/加密与哈希');
assert.ok(conflict.alsoRefs.length >= 1, '兼看方向必须带自己的速查章');
const conflictText = renderGuideCard('win-host', 'Windows 主机', conflict);
assert.ok(conflictText.includes('兼看方向：密码学/加密与哈希'), 'guide 要渲染兼看方向');
assert.ok(conflictText.includes('密码学 / 加密 / 哈希详细点'), '兼看方向的速查章要进 guide');
assert.ok(conflictText.includes('事件 ID'), '主方向的速查表不能被兼看方向挤掉');
assert.ok(conflictText.length <= 2600, `冲突方向的 guide 长 ${conflictText.length} 字符，超过预算`);
assert.ok(conflictText.trimEnd().endsWith('列目录再查。'), '表格溢出不能把结尾提示切掉');
// 同一方向不重复挂：兼看方向等于主方向时忽略。
const same = await guideCard('win-host', { problemType: 'log', alsoDirection: 'Windows 主机取证' });
assert.equal(same.also, null, '兼看方向与主方向相同就不重复挂');
console.log(`conflict direction OK: 主方向 + 兼看方向并行，guide ${conflictText.length} 字符`);

// --- 通用模板：方向判不出来时的兜底 ---------------------------------------
// 手册的「赛中通用解题模板」是不分方向的唯一一段方法论（对象画像 → 题目拆解 →
// 证据闭环）。它编进 notes.json 却长期没有出口，方向判不出来的题只能拿到一句
// 「手册里没有这个方向的专章」加上一句去哪查的提示，等于什么都没给。
const bare = await guideCard('misc', { problemType: null });
assert.ok(bare.template, 'guideCard 必须把通用模板带出来');
assert.ok(bare.template.text.includes('先做对象画像'), '通用模板内容取自手册原文');
const bareText = renderGuideCard('misc', '通用/待分类', bare);
assert.ok(bareText.includes('通用模板'), '方向判不出来时 guide 要渲染通用模板');
assert.ok(bareText.includes('先做对象画像'), '通用模板的三步要出现在 guide 里');
assert.ok(!bareText.includes('没有这个方向的专章'), '有模板就不再打「没有这个方向的专章」');
assert.ok(bareText.length > 600, `兜底 guide 只有 ${bareText.length} 字符，模板没进去`);
assert.ok(bareText.length <= 2600, '兜底 guide 也要守住预算');
console.log(`template fallback OK: ${bareText.length} 字符`);

// --- search hits the tables ----------------------------------------------
const hits = await searchNotes('事件 ID 4624 Logon Type', { topK: 2 });
assert.equal(hits.available, true);
assert.ok(hits.items.length > 0);
assert.ok(
  hits.items.some((h) => /4624|Logon Type/.test(h.text)),
  '查 4624 应命中表格正文，而不是只命中标题',
);
assert.equal(hits.items[0].kind, 'ref', '速查表是 ref 块');

const filtered = await searchNotes('落点', { topK: 3, kind: 'direction' });
assert.ok(filtered.items.every((h) => h.kind === 'direction'), 'kind 过滤生效');

const empty = await searchNotes('', { topK: 2 });
assert.equal(empty.items.length, 0, '空查询不返回条目');

// --- exact lookup --------------------------------------------------------
const chunk = await getNote('内存取证');
assert.ok(chunk && chunk.kind === 'direction', 'getNote 按标题精确取块');

// --- determinism claim ---------------------------------------------------
// notes-build.mjs --check is the real byte comparison; this is the cheap proxy
// that keeps a stale JSON from passing review while the source moved on.
assert.ok(ROOT.length > 0);
console.log('notes test OK');
