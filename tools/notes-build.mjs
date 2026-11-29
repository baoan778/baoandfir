#!/usr/bin/env node
// 把 docs/source/《电子取证比赛总结.md》编译成 kb/notes.json（比赛手册的只读索引）。
//
//   node tools/notes-build.mjs [--doc <path>]
//   node tools/notes-build.mjs --check
//
// 为什么不像 kb-build.mjs 那样按字数切块：手册的检索单元是"方向卡 / 题型卡 / 速查表"，
// 一块必须能自成语义塞进 prompt；按字数切会把一张事件 ID 表劈成两半，渲染出来就是半个答案。
// 所以这里按 ## / ### / #### / ##### 的层级精确取块，靠标题定位而不是靠行号硬编码。
//
// 三个约束解释了下文不少"多余"写法：
//   1. 同一份源文件必须产出完全相同的字节（--check 只认字节相等），所以 builtAt 取该文件
//      最后一次 git 提交时间（mtime 不行：git checkout 会把它刷成拷贝时间，别人 clone 出来的
//      字节就和我们不一样），拿不到 git 时才退回 mtime；不用 new Date()，也不用
//      Object.keys 排序——键序一律按契约显式构造；
//   2. 块里每个字符串都要能在原文里找到；解析不到就跳过该块并在 stderr 打一条 skip，
//      不拼半截内容（半截卡片比没有卡片更误导）；
//   3. 表格行原样保留：速查表的价值就在列对齐，重建一格就可能和原文对不上。

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);

const HERE = fileURLToPath(new URL('.', import.meta.url));
const DOC_NAME = '电子取证比赛总结.md';
const DEFAULT_DOC = join(HERE, '..', 'docs', 'source', DOC_NAME);
const DEFAULT_OUT = join(HERE, '..', 'kb', 'notes.json');

// 打标表照抄自 kb-build.mjs（读取端按这两张表过滤 artifact/tool），
// 顺序即输出顺序，改顺序会让 notes.json 的 diff 无意义地翻动。
const ARTIFACTS = [
  ['memory', /volatility|memprocfs|内存取证|内存镜像|malfind|\blsass\b|\.vmem|\.dmp\b/gi],
  ['pcap', /pcap|wireshark|tshark|流量|抓包|协议分析/gi],
  ['windows', /注册表|registry|\bevtx\b|prefetch|amcache|shimcache|\bmft\b|\busn\b|\blnk\b|windows/i],
  ['linux', /journal|auth\.log|linux|mysql|bash_history|webshell|nginx|挖矿/gi],
  ['mobile', /\bios\b|android|手机|apk|ipa|备份|imessage/gi],
  ['database', /sqlite|\bibd\b|mysql|数据库|\.db\b|binlog/gi],
  ['timeline', /时间线|timeline|plaso|log2timeline|超级时间线/gi],
];

const TOOLS = [
  ['volatility', /volatility3?|\bvol\b/i], ['memprocfs', /memprocfs/i], ['tshark', /tshark|wireshark/i],
  ['plaso', /plaso|log2timeline/i], ['db4s', /db browser|db4s/i], ['ileapp', /ileapp|aleapp/i],
  ['hashcat', /hashcat|hash crack/i], ['cyberchef', /cyberchef/i], ['passware', /passware/i],
  ['ftk', /\bftk\b/i], ['xways', /x-ways|xways/i], ['goldeneyes', /火眼|goldeneyes|\bges\b/i],
];

// 题型 id 是读取端的稳定契约（lib/notes.js 的 GUIDE_BY_ROUTE_TYPE 直接引用），
// 顺序也固定：qtypes[] 的先后会被直接拼进 prompt。
const QTYPE_IDS = [
  ['基础识别/属性确认类', 'identify'],
  ['数量统计/容量计算类', 'count'],
  ['路径定位/位置查找类', 'path'],
  ['时间定位/时间线还原类', 'time'],
  ['账号/身份标识提取类', 'account'],
  ['网络指示物定位类', 'network'],
  ['文件/数据恢复与提取类', 'recover'],
  ['密码/密钥/哈希处理类', 'crypto'],
  ['日志审计/行为复盘类', 'log'],
  ['综合研判/案情叙事类', 'narrative'],
  ['其他题型', 'other'],
];

const SKIPS = [];

// 模块级状态：这些表只服务一次构建，把 lines/heads 穿进每个切分函数会让签名全是
// 五个参数。加载完成后不再改写，等价于只读。
let lines = [];
let heads = [];
let lineToHead = new Map();

// ── 清洗与打标 ────────────────────────────────────────────────────────────

/**
 * 去掉行首 BOM 这件事必须做全文替换而不是只处理文件头：源文件第 1572 行中间
 * 混进了一个 U+FEFF（\uFEFF## 跨专题详细知识点补充），只剥文件头的 BOM 会让这行
 * 匹配不到标题正则，整章 26 个 ### 会被当成上一章的正文吞掉。
 */
function normalize(raw) {
  return Buffer.from(raw).toString('utf8').replace(/\uFEFF/g, '').replace(/\r\n/g, '\n');
}

function tag(title, section, text) {
  const hay = `${title}\n${section}\n${text}`;
  const artifacts = [];
  for (const [name, re] of ARTIFACTS) {
    re.lastIndex = 0; // 带 g 的正则有状态，复用前必须复位
    if (re.test(hay)) artifacts.push(name);
  }
  const tools = [];
  for (const [name, re] of TOOLS) {
    re.lastIndex = 0;
    if (re.test(hay)) tools.push(name);
  }
  return { artifacts: [...new Set(artifacts)], tools: [...new Set(tools)] };
}

/** text 只压空白，不碰标点与表格竖线——竖线是对齐的唯一依据。 */
function cleanText(parts) {
  return parts
    .join('\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ── 标题索引 ──────────────────────────────────────────────────────────────

function indexHeadings() {
  lineToHead = new Map();
  heads = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(#{2,6})\s+(.+?)\s*$/.exec(lines[i]);
    if (!m) continue;
    const head = { level: m[1].length, title: m[2], line: i + 1 };
    heads.push(head);
    lineToHead.set(head.line, head);
  }
}

/** 同级或更高级标题出现的位置就是本节的结束行；末尾的空白行也算在内（与源文件一致）。 */
function endOf(index, level) {
  for (let j = index + 1; j < heads.length; j += 1) {
    if (heads[j].level <= level) return heads[j].line - 1;
  }
  // split('\n') 在文件以换行结尾时会多出一个空元素，那个"行号"在原文里并不存在，
  // 所以末节收在最后一个真实行上。
  return lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
}

function indexOfHeading(level, title) {
  return heads.findIndex((h) => h.level === level && h.title === title);
}

function sectionIndex(title) {
  const i = indexOfHeading(2, title);
  if (i === -1) fatal(`源文件结构变了：找不到章节「## ${title}」`);
  return i;
}

/** 某标题下、指定层级的直接子标题索引（只在这个标题自己的范围内找）。 */
function children(index, level) {
  const end = endOf(index, heads[index].level);
  const out = [];
  for (let j = index + 1; j < heads.length && heads[j].line <= end; j += 1) {
    if (heads[j].level === level) out.push(j);
  }
  return out;
}

/**
 * 取某标题的正文（不含标题行本身）。子标题默认降级为一行纯文本：
 * 契约要求 text 里不能出现 # 标题行，但"年份分布 / 子技术展开 / Nginx 方案"这类
 * 小标题是块的骨架，删掉它们表格就分不清哪张是哪张。
 */
function spanBody(index, { labels = true } = {}) {
  const head = heads[index];
  const end = endOf(index, head.level);
  const out = [];
  for (let n = head.line + 1; n <= end; n += 1) {
    const h = lineToHead.get(n);
    if (h) {
      if (labels && h.level > head.level) out.push(h.title);
      continue;
    }
    out.push(lines[n - 1]);
  }
  return out;
}

const TOP_BULLET = /^-\s+(.+?)\s*$/;
const NESTED_BULLET = /^\s+-\s+(.+?)\s*$/;

/** 只取顶层项目符号：缩进的那层在 spec 里另有含义（关键理解/常见误区的子项）。 */
function bulletsOf(index) {
  return spanBody(index, { labels: false })
    .map((line) => TOP_BULLET.exec(line))
    .filter(Boolean)
    .map((m) => m[1]);
}

/** 读 "- 标签：值" 这种单行字段，返回值部分（保留原句，不做二次改写）。 */
function fieldLine(bodyLines, label) {
  const re = new RegExp(`^- ${label}：(.+?)\\s*$`);
  for (const line of bodyLines) {
    const m = re.exec(line);
    if (m) return m[1];
  }
  return null;
}

/** "关键理解：" / "常见误区：" 后面那组缩进子项。 */
function labeledList(bodyLines, label) {
  const out = [];
  let active = false;
  for (const line of bodyLines) {
    const top = TOP_BULLET.exec(line);
    if (top) {
      active = top[1].startsWith(label);
      continue;
    }
    if (!active) continue;
    const nested = NESTED_BULLET.exec(line);
    if (nested) out.push(nested[1]);
    else if (line.trim() !== '') active = false;
  }
  return out;
}

// ── 表格 ──────────────────────────────────────────────────────────────────

const TABLE_SEPARATOR = /^\|[\s:|-]+\|$/;

/**
 * 表格只解析不重排：返回表头与数据行，供 evidence[] 这种结构化字段使用；
 * text 里仍然用原文行，避免重建后空格和原文不一致。
 */
function parseTable(tableLines) {
  const rows = [];
  for (const raw of tableLines) {
    const line = raw.trim();
    if (!line.startsWith('|')) continue;
    if (TABLE_SEPARATOR.test(line)) continue;
    rows.push(line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim()));
  }
  if (rows.length === 0) return null;
  return { header: rows[0], rows: rows.slice(1) };
}

function tableLinesIn(index) {
  return spanBody(index, { labels: false }).filter((line) => line.trim().startsWith('|'));
}

// ── 各部分构建 ────────────────────────────────────────────────────────────

/** meta：概览（年份表 + 大类表 + 方法论观察）与高频工具表合成一块，读的时候不用跳两次。 */
function buildMeta() {
  const overview = sectionIndex('概览');
  const tools = sectionIndex('高频工具与方法线索');
  const end = endOf(tools, 2);
  const text = cleanText([
    heads[overview].title,
    ...spanBody(overview),
    heads[tools].title,
    ...spanBody(tools),
  ]);
  const section = '概览';
  const title = '比赛概览与高频工具';
  const { artifacts, tools: toolTags } = tag(title, section, text);
  return {
    id: '',
    kind: 'meta',
    title,
    section,
    text,
    artifacts,
    tools: toolTags,
    lines: [heads[overview].line, end],
  };
}

/**
 * direction 卡：### 下的 通用解题流程/必备知识点/高频题型/关键检材与落点/易错点与复核建议。
 * 顶层那两行（WP 覆盖、技术定位）是方向的身份信息，缺一条就说明这一节不是正规方向卡，
 * 直接跳过比产出半张卡好。
 */
function buildDirection(dirIndex) {
  const head = heads[dirIndex];
  const end = endOf(dirIndex, 3);
  const kids = children(dirIndex, 4);
  const firstKidLine = kids.length > 0 ? heads[kids[0]].line : end + 1;
  const headLines = lines.slice(head.line, firstKidLine - 1);
  // 契约给的示例是整句（"WP 覆盖：…。"、"技术定位：…"），标签本身是字段语义的一部分，
  // 读取端直接拼进 prompt 就能自解释；只取值会让字段脱离上下文变成半句话。
  const coverageRaw = fieldLine(headLines, 'WP 覆盖');
  const positioningRaw = fieldLine(headLines, '技术定位');
  const coverage = coverageRaw === null ? null : `WP 覆盖：${coverageRaw}`;
  const positioning = positioningRaw === null ? null : `技术定位：${positioningRaw}`;
  if (!coverage || !positioning) {
    SKIPS.push(`方向「${head.title}」缺 WP 覆盖或技术定位，整块跳过`);
    return [];
  }

  const kid = (title) => kids.find((i) => heads[i].title === title);
  const flowIdx = kid('通用解题流程');
  const knowIdx = kid('必备知识点');
  const hotIdx = kid('高频题型');
  const evidenceIdx = kid('关键检材与落点');
  const pitfallIdx = kid('易错点与复核建议');
  if (flowIdx === undefined || knowIdx === undefined || hotIdx === undefined || pitfallIdx === undefined) {
    SKIPS.push(`方向「${head.title}」缺少通用解题流程/必备知识点/高频题型/易错点，整块跳过`);
    return [];
  }

  const process = bulletsOf(flowIdx);
  const knowledge = bulletsOf(knowIdx);
  const hotTypes = bulletsOf(hotIdx);
  const pitfalls = bulletsOf(pitfallIdx);

  const evidence = [];
  if (evidenceIdx !== undefined) {
    const table = parseTable(tableLinesIn(evidenceIdx));
    if (!table) {
      SKIPS.push(`方向「${head.title}」的关键检材与落点没有表格，evidence 置空`);
    } else {
      for (const row of table.rows) {
        if (row.length !== 4) {
          SKIPS.push(`方向「${head.title}」的检材表出现 ${row.length} 列的行，该行跳过`);
          continue;
        }
        evidence.push({ object: row[0], location: row[1], answers: row[2], pitfalls: row[3] });
      }
    }
  } else {
    SKIPS.push(`方向「${head.title}」没有关键检材与落点小节，evidence 置空`);
  }

  // text 用各组原文拼，表格走原始行（不重建），保证每个字符串都能在源文件里 grep 到。
  const textParts = [];
  if (process.length) textParts.push(process.join('\n'));
  if (knowledge.length) textParts.push(knowledge.join('\n'));
  if (hotTypes.length) textParts.push(hotTypes.join('\n'));
  if (evidenceIdx !== undefined) textParts.push(tableLinesIn(evidenceIdx).join('\n'));
  if (pitfalls.length) textParts.push(pitfalls.join('\n'));
  const text = cleanText(textParts);

  const section = `技术知识详解 / ${head.title}`;
  const { artifacts, tools } = tag(head.title, section, text);
  return [{
    id: '',
    kind: 'direction',
    title: head.title,
    section,
    text,
    artifacts,
    tools,
    lines: [head.line, end],
    direction: head.title,
    coverage,
    positioning,
    process,
    knowledge,
    hotTypes,
    evidence,
    pitfalls,
  }];
}

/** subtopic：#### 子技术展开 下的 #####，字段固定（命中题数/技术边界/核心检材/关键理解/快速流程/常见误区）。 */
function buildSubtopics(dirIndex, directionTitle) {
  const subIdx = children(dirIndex, 4).find((i) => heads[i].title === '子技术展开');
  if (subIdx === undefined) return [];
  const out = [];
  for (const si of children(subIdx, 5)) {
    const head = heads[si];
    const end = endOf(si, 5);
    const body = spanBody(si, { labels: false });
    const hitsRaw = fieldLine(body, '命中题数');
    const boundary = fieldLine(body, '技术边界');
    const coreRaw = fieldLine(body, '核心检材');
    const flow = fieldLine(body, '快速流程');
    const understanding = labeledList(body, '关键理解');
    const pitfalls = labeledList(body, '常见误区');
    const hits = hitsRaw !== null ? Number(hitsRaw) : NaN;
    if (!Number.isInteger(hits) || !boundary || !coreRaw || !flow || understanding.length === 0) {
      SKIPS.push(`子技术「${head.title}」字段不全（命中题数/技术边界/核心检材/快速流程/关键理解），整块跳过`);
      continue;
    }
    const core = coreRaw.split('；').map((s) => s.trim()).filter(Boolean);
    const section = `技术知识详解 / ${directionTitle} / 子技术展开`;
    const text = cleanText(body);
    const { artifacts, tools } = tag(head.title, section, text);
    out.push({
      id: '',
      kind: 'subtopic',
      title: head.title,
      section,
      text,
      artifacts,
      tools,
      lines: [head.line, end],
      direction: directionTitle,
      hits,
      // 与 direction 同理：boundary/flow 在契约里是带标签的整句。
      boundary: `技术边界：${boundary}`,
      core,
      understanding,
      flow: `快速流程：${flow}`,
      pitfalls,
    });
  }
  return out;
}

/**
 * ref：速查类小节。详细技术点速查 与 跨专题详细知识点补充 的写法完全一样
 * （### 主题 → #### 编号条目），所以共用一套解析；后者含 ##### 子节（Nginx 方案、
 * 微信 Android …），子节上下文由父条目的标题提供（"站点配置到底去哪里找"），
 * 单独成块反而丢语义，因此并入父块 text，标题降级为一行纯文本。
 */
/** startIndex 是这一串行在 lines[] 里的 0-based 下标，返回第一个非空行的 1-based 行号。 */
function firstLineOf(startIndex, extra) {
  for (const [k, line] of extra.entries()) {
    if (line.trim() !== '') return startIndex + k + 1;
  }
  return null;
}

function buildRefs() {
  const out = [];
  const sections = [
    sectionIndex('详细技术点速查'),
    sectionIndex('跨专题详细知识点补充'),
  ];
  for (const secIdx of sections) {
    const secTitle = heads[secIdx].title;
    const h3s = children(secIdx, 3);
    // ## 与第一个 ### 之间还有一句"这一部分是…/下面这部分是…"，它交代了整章的读法
    // （速查还是细节版），不属于任何 ###，所以挂到本章第一块的开头。
    let pendingIntro = lines.slice(heads[secIdx].line, heads[h3s[0]].line - 1);
    for (const h3 of h3s) {
      const h3Head = heads[h3];
      // 这一节的正文已经并进 template 块，避免同一段文字在手册里出现两次。
      if (h3Head.title === '通用比赛复盘模板') continue;
      const h4s = children(h3, 4);
      if (h4s.length === 0) {
        // ### 自己没有 #### 子条目（"最后给你的比赛建议"）：整节当一块，不然 4 条
        // 实战建议就凭空消失。
        const end = endOf(h3, 3);
        const text = cleanText([...pendingIntro, ...spanBody(h3, { labels: false })]);
        const introStart = firstLineOf(heads[secIdx].line, pendingIntro);
        pendingIntro = [];
        if (text === '') {
          SKIPS.push(`${secTitle} / ${h3Head.title} 没有正文，跳过`);
          continue;
        }
        const section = `${secTitle} / ${h3Head.title}`;
        const { artifacts, tools } = tag(h3Head.title, section, text);
        out.push({
          id: '',
          kind: 'ref',
          title: h3Head.title,
          section,
          text,
          artifacts,
          tools,
          lines: [introStart ?? h3Head.line, end],
        });
        continue;
      }
      // ### 与第一个 #### 之间那段导语（"这一节专门解决…"/"先说一个前提…"）不属于
      // 任何 #### ，但它规定了整节该怎么读（版本会变、先列数据库再看 WAL）。丢掉的话
      // 这一节 14 个条目就变成没有前提的速查表，所以并进第一条的 text 开头。
      const secIntro = pendingIntro;
      const h3Intro = lines.slice(h3Head.line, heads[h4s[0]].line - 1);
      const introLines = [...secIntro, ...h3Intro];
      // lines[0] 要指向这块内容真正开始的那一行，否则导语挂在这一块、行号却从 #### 起，
      // 用行号回原文核对的人会看不到导语。
      const introStart = introLines.length === 0
        ? null
        : (firstLineOf(heads[secIdx].line, secIntro)
          ?? firstLineOf(h3Head.line, h3Intro));
      for (const [index, h4] of h4s.entries()) {
        const head = heads[h4];
        const end = endOf(h4, 4);
        const body = spanBody(h4, { labels: true });
        const text = cleanText(index === 0 ? [...introLines, ...body] : body);
        if (index === 0) pendingIntro = [];
        if (text === '') {
          SKIPS.push(`${secTitle} / ${h3Head.title} / ${head.title} 没有正文，跳过`);
          continue;
        }
        const section = `${secTitle} / ${h3Head.title}`;
        const { artifacts, tools } = tag(head.title, section, text);
        out.push({
          id: '',
          kind: 'ref',
          title: head.title,
          section,
          text,
          artifacts,
          tools,
          lines: [index === 0 && introStart !== null ? introStart : head.line, end],
        });
      }
    }
  }
  return out;
}

/**
 * template：赛中通用解题模板全文 + 旁边那节"复盘四问"。
 * 后者的 ### 在 跨专题 里，行号远小于模板本身，所以 lines 记模板主体的范围
 * （[3858, 末尾]），四问的出处写在 text 里，避免 lines 变成一个横跨 1600 行的假区间。
 */
function buildTemplate() {
  const main = sectionIndex('赛中通用解题模板');
  const extra = indexOfHeading(3, '通用比赛复盘模板');
  const parts = [heads[main].title, ...spanBody(main)];
  if (extra !== -1) {
    parts.push(heads[extra].title, ...spanBody(extra, { labels: false }));
  }
  const text = cleanText(parts);
  const section = '赛中通用解题模板';
  const title = '赛中通用解题模板与复盘四问';
  const { artifacts, tools } = tag(title, section, text);
  return {
    id: '',
    kind: 'template',
    title,
    section,
    text,
    artifacts,
    tools,
    lines: [heads[main].line, endOf(main, 2)],
  };
}

/**
 * qtypes：汇总表给 命中题数/覆盖文件数，正文 ### 给 目标/标准解法/必懂知识/常见踩坑。
 * "其他题型"只有汇总表那一行，没有正文小节——契约要求保留它但三段为空。
 */
function buildQtypes() {
  const secIdx = sectionIndex('题型解法总表');
  const secEnd = endOf(secIdx, 2);
  const h3s = children(secIdx, 3);
  const firstBody = h3s.length > 0 ? heads[h3s[0]].line : secEnd + 1;
  const table = parseTable(lines.slice(heads[secIdx].line, firstBody - 1));
  if (!table) fatal('题型解法总表里找不到汇总表');

  const byLabel = new Map(table.rows.map((row) => [row[0], row]));
  const out = [];
  for (const [label, id] of QTYPE_IDS) {
    const row = byLabel.get(label);
    if (!row || row.length < 3) {
      SKIPS.push(`题型「${label}」不在汇总表里，跳过`);
      continue;
    }
    const hits = Number(row[1]);
    const files = Number(row[2]);
    if (!Number.isInteger(hits) || !Number.isInteger(files)) {
      SKIPS.push(`题型「${label}」的命中题数/覆盖文件数不是整数，跳过`);
      continue;
    }
    const bodyIdx = h3s.find((i) => heads[i].title === label);
    let goal = '';
    let standard = [];
    let mustKnow = [];
    let pitfalls = [];
    if (bodyIdx !== undefined) {
      const body = spanBody(bodyIdx, { labels: false });
      const goalRaw = fieldLine(body, '题型目标');
      // 只存句子本身：读取端渲染时会自己加"目标："，带前缀会变成"目标：题型目标：…"。
      goal = goalRaw ?? '';
      const kid = (title) => children(bodyIdx, 4).find((i) => heads[i].title === title);
      const stdIdx = kid('标准解法');
      const knowIdx = kid('必懂知识');
      const pitIdx = kid('常见踩坑');
      standard = stdIdx !== undefined ? bulletsOf(stdIdx) : [];
      mustKnow = knowIdx !== undefined ? bulletsOf(knowIdx) : [];
      pitfalls = pitIdx !== undefined ? bulletsOf(pitIdx) : [];
      if (!goal || standard.length === 0 || mustKnow.length === 0 || pitfalls.length === 0) {
        SKIPS.push(`题型「${label}」正文缺目标/标准解法/必懂知识/常见踩坑其中之一`);
      }
    } else {
      SKIPS.push(`题型「${label}」只有汇总表数字，正文小节不存在（三段置空）`);
    }
    out.push({ id, label, hits, files, goal, standard, mustKnow, pitfalls });
  }
  return out;
}

// ── 主流程 ────────────────────────────────────────────────────────────────

function fatal(message) {
  console.error(message);
  process.exit(1);
}

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  if (i === -1) return null;
  const value = process.argv[i + 1];
  return value && !value.startsWith('--') ? value : null;
}

const docArg = argValue('--doc');
if (process.argv.includes('--doc') && docArg === null) fatal('--doc 需要一个源文件路径');
const docPath = docArg ? resolve(process.cwd(), docArg) : DEFAULT_DOC;
const checkOnly = process.argv.includes('--check');

let raw;
try {
  raw = await readFile(docPath);
} catch (error) {
  fatal(
    `找不到源文件：${docPath}\n` +
    `  默认从 docs/source 读取 ${DOC_NAME}，也可以用 --doc <path> 指定。\n` +
    `  （${error.code ?? error.message}）`,
  );
}
const docStat = await stat(docPath).catch(() => null);
if (!docStat) fatal(`读不到源文件的 mtime：${docPath}`);

// builtAt 必须跨机器可复现：同一份源文件在任何机器上都要编出相同字节，`--check` 才成立。
// mtime 不满足这一点——git checkout 把文件时间刷成拷贝时间，别人 clone 下来重新编译就
// 对不上（本仓库踩过：主 checkout 与 worktree 编出的 notes.json 差第 34 字节）。
// 所以取该文件最后一次 git 提交时间；无 git、未入库（未跟踪/未提交）时退回 mtime，
// 此时只在本机可复现，--check 仍按字节把关。
async function builtAtFor(target) {
  try {
    const { stdout } = await run('git', ['log', '-1', '--format=%cI', '--', target], {
      cwd: dirname(target),
      windowsHide: true,
    });
    const raw = stdout.trim();
    if (raw) {
      const when = new Date(raw);
      if (!Number.isNaN(when.getTime())) return when.toISOString();
    }
  } catch {
    // 不是 git 仓库 / 没装 git：退回 mtime
  }
  return docStat.mtime.toISOString();
}
const builtAt = await builtAtFor(docPath);

const text = normalize(raw);
lines = text.split('\n');
indexHeadings();

const qtypes = buildQtypes();
const chunks = [];
chunks.push(buildMeta());
const knowledge = sectionIndex('电子取证技术知识详解');
for (const dirIdx of children(knowledge, 3)) {
  chunks.push(...buildDirection(dirIdx));
  chunks.push(...buildSubtopics(dirIdx, heads[dirIdx].title));
}
chunks.push(...buildRefs());
chunks.push(buildTemplate());

// id 按文档出现顺序编号，同时顺手校验块确实是按行号递增产出的（防止将来改解析
// 顺序后 id 与阅读顺序脱节，那种错很难在测试里发现）。
for (let i = 1; i < chunks.length; i += 1) {
  if (chunks[i].lines[0] < chunks[i - 1].lines[0]) {
    fatal(`内部错误：chunk 顺序与原文行号不一致（#${i - 1} ${chunks[i - 1].lines[0]} > #${i} ${chunks[i].lines[0]}）`);
  }
}
chunks.forEach((chunk, i) => { chunk.id = `notes-${i + 1}`; });

const byKind = { meta: 0, direction: 0, subtopic: 0, ref: 0, template: 0 };
for (const chunk of chunks) byKind[chunk.kind] += 1;

const notes = {
  version: 1,
  builtAt,
  source: {
    file: basename(docPath),
    sha256: createHash('sha256').update(raw).digest('hex'),
    lines: lines.length,
    bytes: raw.length,
  },
  stats: { chunks: chunks.length, byKind, qtypes: qtypes.length },
  qtypes,
  chunks,
};

// 契约要求结尾换行：diff 工具与 --check 都按字节比，少了这个 \n 会一直"不一致"。
const payload = `${JSON.stringify(notes)}\n`;

for (const skip of SKIPS) console.error(`skip: ${skip}`);

if (checkOnly) {
  let existing;
  try {
    existing = await readFile(DEFAULT_OUT);
  } catch {
    fatal(`--check 失败：${DEFAULT_OUT} 不存在，先跑一次 node tools/notes-build.mjs`);
  }
  const wanted = Buffer.from(payload, 'utf8');
  if (Buffer.compare(existing, wanted) === 0) {
    console.log(`check: ok（${DEFAULT_OUT} 与源文件一致，${chunks.length} 块）`);
    process.exit(0);
  }
  const limit = Math.min(existing.length, wanted.length);
  let at = -1;
  for (let i = 0; i < limit; i += 1) {
    if (existing[i] !== wanted[i]) { at = i; break; }
  }
  if (at === -1) at = limit;
  fatal(
    `--check 失败：${DEFAULT_OUT} 与按 ${basename(docPath)} 重新编译的结果不一致\n` +
    `  现有 ${existing.length} 字节 / 期望 ${wanted.length} 字节，首个差异在第 ${at + 1} 字节\n` +
    `  源文件改过或手册过期，重跑 node tools/notes-build.mjs`,
  );
}

await mkdir(dirname(DEFAULT_OUT), { recursive: true });
await writeFile(DEFAULT_OUT, payload, 'utf8');
console.log(`built ${chunks.length} chunks from ${basename(docPath)}（${lines.length} 行，${raw.length} 字节，builtAt ${builtAt}）`);
console.log(`  byKind: meta ${byKind.meta} / direction ${byKind.direction} / subtopic ${byKind.subtopic} / ref ${byKind.ref} / template ${byKind.template}`);
console.log(`  qtypes: ${qtypes.length}`);
console.log(`out: ${DEFAULT_OUT}（${(payload.length / 1024).toFixed(0)} KiB）`);
