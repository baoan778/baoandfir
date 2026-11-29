#!/usr/bin/env node
// Build the local WP index from markdown under kb/corpus/**.
//
//   node tools/kb-build.mjs [--corpus <dir>] [--out <file>]
//
// The corpus is NOT shipped in the package: this machine keeps its own copy
// under kb/corpus/ (git-ignored in spirit), and index.json is regenerated
// locally. Chunks keep a source path so dfir_kb can cite the origin.
//
// The output shape is deliberately small: one JSON file, no embedding model,
// no network. A local model gets 2–3 short cards per query, never a whole WP.

import { writeFile, mkdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCorpus } from './kb-pack.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const DEFAULT_CORPUS = join(HERE, '..', 'kb', 'corpus');
const DEFAULT_OUT = join(HERE, '..', 'kb', 'index.json');

// ── corpus-derived labels ──────────────────────────────────────────────────

const EVENTS = [
  [/meiyacup/i, '美亚杯'],
  [/pgs/i, '盘古石杯'],
  [/changan/i, '长安杯'],
  [/longxin/i, '龙信杯'],
  [/\bfic\b|fic20/i, 'FIC 网络空间取证'],
  [/shuzheng/i, '数证杯'],
  [/pinghang/i, '平航杯'],
  [/xiezhi/i, '獬豸杯'],
  [/\bzk(cup|ss)\b|zk20/i, '中科实数杯'],
  [/edu20/i, '高校网安运维赛'],
  [/meiya/i, '美亚杯'],
];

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
  ['volatility', /volatility3?|\bvol\b/i],
  ['memprocfs', /memprocfs/i],
  ['tshark', /tshark|wireshark/i],
  ['plaso', /plaso|log2timeline/i],
  ['db4s', /db browser|db4s/i],
  ['ileapp', /ileapp|aleapp/i],
  ['hashcat', /hashcat|hash crack/i],
  ['cyberchef', /cyberchef/i],
  ['passware', /passware/i],
  ['ftk', /\bftk\b/i],
  ['xways', /x-ways|xways/i],
  ['goldeneyes', /火眼|goldeneyes|\bges\b/i],
];

// ── cleaning and chunking ──────────────────────────────────────────────────

function clean(markdown) {
  let s = String(markdown).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  s = s.replace(/^---\n[\s\S]*?\n---\n/, '');
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
  s = s.replace(/<img[^>]*>/gi, '');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

function splitLong(chunk, maxChars) {
  if (chunk.text.length <= maxChars) return [chunk];
  const paragraphs = chunk.text.split(/\n{2,}/);
  const out = [];
  let buf = '';
  for (const p of paragraphs) {
    if (buf && buf.length + p.length + 2 > maxChars) {
      out.push({ ...chunk, text: buf.trim() });
      buf = '';
    }
    buf += (buf ? '\n\n' : '') + p;
  }
  if (buf.trim().length >= 40) out.push({ ...chunk, text: buf.trim() });
  return out;
}

function chunkMarkdown(markdown, maxChars = 900) {
  const lines = markdown.split('\n');
  const chunks = [];
  let h2 = '';
  let h3 = '';
  let buf = [];
  const flush = () => {
    const text = buf.join('\n').trim();
    buf = [];
    if (text.length >= 40) chunks.push({ h2, h3, text });
  };
  for (const line of lines) {
    const m2 = /^##\s+(.+)/.exec(line);
    const m3 = /^###\s+(.+)/.exec(line);
    if (m2) {
      flush();
      h2 = m2[1].trim();
      h3 = '';
      continue;
    }
    if (m3) {
      flush();
      h3 = m3[1].trim();
      continue;
    }
    if (/^#\s+/.test(line)) continue; // document title is carried by the file
    buf.push(line);
  }
  flush();
  return chunks.flatMap((c) => splitLong(c, maxChars));
}

// ── labels ─────────────────────────────────────────────────────────────────

function detectEvent(rel, file) {
  const p = String(rel ?? '').toLowerCase();
  if (p.includes('htb-sherlocks')) return 'HTB Sherlocks';
  if (p.includes('htb-misc')) return 'HTB/CTF';
  if (p.includes('xidian-articles')) return '西电文章';
  if (p.includes('xidian-tutorials')) return '西电教程';
  if (p.includes('cyberdefenders')) return 'CyberDefenders';
  if (p.includes('soc-lab')) return 'SOC/DFIR';
  for (const [re, name] of EVENTS) if (re.test(file)) return name;
  return '其他赛事';
}

function detectYear(file, text) {
  const m = /(20\d{2})/.exec(file);
  if (m) return Number(m[1]);
  const m2 = /(20\d{2})\s*年/.exec(text);
  return m2 ? Number(m2[1]) : null;
}

function detectTags(text) {
  const artifacts = [];
  for (const [name, re] of ARTIFACTS) {
    re.lastIndex = 0;
    if (re.test(text)) artifacts.push(name);
  }
  const tools = [];
  for (const [name, re] of TOOLS) {
    re.lastIndex = 0;
    if (re.test(text)) tools.push(name);
  }
  return { artifacts, tools };
}

// ── main ───────────────────────────────────────────────────────────────────

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const CORPUS = arg('--corpus', DEFAULT_CORPUS);
const OUT = arg('--out', DEFAULT_OUT);

// Two sources, one shape. A loose kb/corpus/ directory is the friendly case;
// when it is absent or unreadable (Windows Defender quarantines the HTB
// reverse-shell cheat sheet as Backdoor:JS/WebShellz.E!MTB, and on some
// machines leaves it in place while failing every read) we rebuild from
// kb/corpus.json.gz instead. `loadCorpus` keeps both paths byte-identical.
const loaded = await loadCorpus(CORPUS, join(HERE, '..', 'kb', 'corpus.json.gz'));
const sources = Object.keys(loaded.files).sort();
if (sources.length === 0) {
  console.error(`no markdown under ${CORPUS} and no usable kb/corpus.json.gz; fetch the corpus first (see README)`);
  process.exit(1);
}
if (loaded.from === 'archive') {
  console.error(`note: kb/corpus/ unreadable or empty; reading kb/corpus.json.gz (${sources.length} files)`);
}

const chunks = [];
let skipped = 0;
for (const rel of sources) {
  const raw = loaded.files[rel];
  const text = clean(raw);
  if (text.length < 200) {
    skipped += 1;
    continue;
  }
  const file = rel;
  const event = detectEvent(rel, basename(file));
  const year = detectYear(basename(file), text);
  const docTags = detectTags(text);
  for (const c of chunkMarkdown(text)) {
    const local = detectTags(`${c.h2}\n${c.h3}\n${c.text}`);
    const artifacts = [...new Set([...docTags.artifacts, ...local.artifacts])];
    const tools = [...new Set([...docTags.tools, ...local.tools])];
    const title = c.h3 || c.h2 || basename(file, '.md');
    chunks.push({
      id: `xidian-${chunks.length + 1}`,
      source: 'xidian',
      event,
      year,
      file: rel,
      section: [c.h2, c.h3].filter(Boolean).join(' / '),
      title,
      text: c.text,
      artifacts,
      tools,
    });
  }
}

const now = new Date().toISOString();
const index = {
  version: 1,
  builtAt: now,
  sources: [
    { id: 'xidian', title: 'XD-Forensics Wiki（西电电子取证 Wiki，34 篇题解）', url: 'https://forensics.xidian.edu.cn/git/XD-Forensics/Wiki' },
    { id: 'xidian-articles', title: 'XD-Forensics Wiki articles（Linux/Windows/macOS/移动端/PAC 专题）', url: 'https://forensics.xidian.edu.cn/git/XD-Forensics/Wiki/src/branch/master/docs/articles' },
    { id: 'xidian-tutorials', title: 'XD-Forensics Wiki tutorials（取证入门/法律/准备）', url: 'https://forensics.xidian.edu.cn/git/XD-Forensics/Wiki/src/branch/master/docs/tutorials' },
    { id: 'htb-sherlocks', title: 'HTB Sherlocks Writeups（abubakar-shahid）', url: 'https://github.com/abubakar-shahid/HackTheBox-Sherlocks-Writeups' },
    { id: 'htb-misc', title: 'momenbasel/htb-writeups（sherlocks/challenges/resources）', url: 'https://github.com/momenbasel/htb-writeups' },
    { id: 'cyberdefenders', title: 'CyberDefenders writeups（ManhVD2004/SOC-BlueTeam-WriteUp）', url: 'https://github.com/ManhVD2004/SOC-BlueTeam-WriteUp' },
    { id: 'soc-lab', title: 'Sweatzer/Lab-WriteUps（SOC/DFIR）', url: 'https://github.com/Sweatzer/Lab-WriteUps' },
  ],
  stats: { files: sources.length, chunks: chunks.length, skipped },
  chunks,
};

await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, `${JSON.stringify(index)}\n`, 'utf8');
console.log(`built ${chunks.length} chunks from ${sources.length} files (${skipped} skipped)`);
console.log(`out: ${OUT} (${(JSON.stringify(index).length / 1024).toFixed(0)} KiB)`);
const byEvent = {};
for (const c of chunks) byEvent[c.event] = (byEvent[c.event] ?? 0) + 1;
for (const [event, count] of Object.entries(byEvent).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${event}: ${count}`);
}
