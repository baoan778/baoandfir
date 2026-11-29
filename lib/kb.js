/**
 * Local WP knowledge base: load kb/index.json, tokenize, BM25 search.
 *
 * No embedding model, no network. Chinese is tokenized as character bigrams
 * (works without a dictionary); English/numbers/paths as words. A small
 * synonym table bridges Chinese questions to the English tool names that
 * writeups use.
 */

import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const INDEX_PATH = fileURLToPath(new URL('../kb/index.json', import.meta.url));

const SYNONYMS = new Map([
  ['内存', ['memory', 'volatility', 'volatility3', 'memprocfs', 'malfind', '内存镜像']],
  ['流量', ['pcap', 'tshark', 'wireshark', '抓包', '协议']],
  ['pcap', ['流量', 'tshark', 'wireshark']],
  ['注册表', ['registry', 'evtx', 'sam', 'system', 'software', 'prefetch', 'amcache']],
  ['注册', ['registry', 'evtx', 'sam', 'prefetch']],
  ['手机', ['ios', 'android', '手机', '备份', 'manifest', 'plist']],
  ['ios', ['手机', '备份', 'manifest', 'plist', 'idevice']],
  ['安卓', ['android', 'apk', '手机']],
  ['数据库', ['sqlite', 'mysql', 'ibd', 'binlog', '数据库']],
  ['时间线', ['timeline', 'plaso', '时间线', '超级时间线']],
  ['火眼', ['goldeneyes', 'ges', '火眼']],
  ['镜像', ['image', 'e01', 'raw', '镜像']],
  ['加密', ['decrypt', 'encrypt', 'aes', 'rsa', '哈希']],
  ['邮件', ['eml', 'pst', 'mail', '邮件']],
  ['浏览器', ['chrome', 'edge', 'firefox', 'history', 'cookie', '浏览器']],
  ['挖矿', ['miner', 'xmrig', '挖矿']],
  ['webshell', ['webshell', '木马', '一句话', '后门']],
  ['备份', ['backup', 'manifest', 'itunes', '备份']],
  ['密码', ['password', 'hash', 'hashcat', '密码', '口令']],
  ['题目', ['writeup', 'wp', '题解']],
  ['registry', ['注册表', 'registry', 'hive', 'evtx']],
  ['prefetch', ['预取', 'prefetch']],
  ['event log', ['事件日志', 'evtx', 'event log']],
  ['memory', ['内存', 'memory', 'volatility', 'memprocfs']],
  ['network', ['流量', 'network', 'pcap']],
  ['browser', ['浏览器', 'browser', 'chrome']],
  ['mobile', ['手机', 'mobile', 'ios', 'android']],
  ['hash', ['哈希', 'hash']],
]);

const CJK = /[\u4e00-\u9fff]+/g;
const WORD = /[a-z0-9_][a-z0-9_./-]{1,}/g;

// Interrogatives and filler that appear in almost every question; they add
// noise without discriminating between chunks.
const STOPWORDS = new Set(['什么', '如何', '多少', '以下', '哪个', '哪些', '怎么', '为什么', '是否', '请', '题目', '这道']);

export function tokenize(text) {
  const lower = String(text ?? '').toLowerCase();
  const tokens = [];
  for (const m of lower.matchAll(WORD)) tokens.push(m[0]);
  for (const run of lower.match(CJK) ?? []) {
    if (run.length === 1) tokens.push(run);
    else for (let i = 0; i + 2 <= run.length; i++) tokens.push(run.slice(i, i + 2));
  }
  return tokens;
}

function expand(query, tokens) {
  const out = new Set(tokens);
  for (const [key, values] of SYNONYMS) {
    if (!query.includes(key)) continue;
    for (const value of values) for (const token of tokenize(value)) out.add(token);
  }
  return [...out];
}

let cache = null;
let loadError = null;

function build(index) {
  const postings = new Map();
  const docLen = new Array(index.chunks.length).fill(0);
  let total = 0;
  index.chunks.forEach((chunk, i) => {
    // Title and section are repeated once so a heading match outweighs a
    // passing mention in the body (mixed Chinese/English corpus).
    const tokens = tokenize(
      `${chunk.title}\n${chunk.title}\n${chunk.section}\n${chunk.section}\n${chunk.text}\n${chunk.event}\n${(chunk.artifacts ?? []).join(' ')}\n${(chunk.tools ?? []).join(' ')}`,
    );
    docLen[i] = tokens.length;
    total += tokens.length;
    const local = new Map();
    for (const t of tokens) local.set(t, (local.get(t) ?? 0) + 1);
    for (const [t, tf] of local) {
      let row = postings.get(t);
      if (!row) {
        row = new Map();
        postings.set(t, row);
      }
      row.set(i, tf);
    }
  });
  return {
    index,
    postings,
    docLen,
    avgLen: index.chunks.length ? total / index.chunks.length : 1,
  };
}

/**
 * Load the index, re-reading it when the file changes. Rebuilding the KB no
 * longer needs a DSH restart: the next query checks the mtime and reloads.
 */
async function ensureLoaded() {
  let info;
  try {
    info = await stat(INDEX_PATH);
  } catch {
    loadError = new Error('kb/index.json not built');
    return null;
  }
  if (cache !== null && cache.mtimeMs === info.mtimeMs) return cache;
  try {
    const raw = await readFile(INDEX_PATH, 'utf8');
    const index = JSON.parse(raw);
    if (!Array.isArray(index.chunks) || index.chunks.length === 0) throw new Error('index has no chunks');
    cache = { ...build(index), mtimeMs: info.mtimeMs };
    loadError = null;
    return cache;
  } catch (error) {
    loadError = error;
    return null;
  }
}

export async function kbStatus() {
  const data = await ensureLoaded();
  if (!data) {
    return {
      available: false,
      error: loadError ? String(loadError.message) : 'kb/index.json not built',
      hint: '运行 node tools/kb-fetch.mjs && node tools/kb-build.mjs 生成本地索引',
    };
  }
  return {
    available: true,
    builtAt: data.index.builtAt,
    chunks: data.index.chunks.length,
    sources: data.index.sources ?? [],
  };
}

function summarize(text, max = 350) {
  const oneLine = String(text ?? '').replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

/**
 * @param {string} query
 * @param {{ topK?: number, artifact?: string, kind?: string }} [options]
 */
export async function searchKb(query, { topK = 3, artifact, kind = 'all' } = {}) {
  const data = await ensureLoaded();
  if (!data) {
    return {
      available: false,
      error: loadError ? String(loadError.message) : 'kb/index.json not built',
      hint: '运行 node tools/kb-fetch.mjs && node tools/kb-build.mjs 生成本地索引',
      items: [],
    };
  }
  const q = String(query ?? '').trim();
  if (q.length === 0) return { available: true, items: [], note: 'empty query' };

  const tokens = expand(q, tokenize(q)).filter((t) => !STOPWORDS.has(t));
  if (tokens.length === 0) return { available: true, items: [], note: 'query produced no tokens' };

  const N = data.index.chunks.length;
  const k1 = 1.5;
  const b = 0.75;
  const scores = new Map();
  for (const token of tokens) {
    const row = data.postings.get(token);
    if (!row) continue;
    // A Chinese bigram is a weaker signal than a Latin word: "时间" matches
    // half the writeups while "volatility" is specific.
    const weight = /^[\u4e00-\u9fff]{2}$/.test(token) ? 0.6 : 1;
    const idf = Math.log(1 + (N - row.size + 0.5) / (row.size + 0.5));
    for (const [docIdx, tf] of row) {
      const denom = tf + k1 * (1 - b + (b * data.docLen[docIdx]) / data.avgLen);
      const add = weight * idf * ((tf * (k1 + 1)) / denom);
      scores.set(docIdx, (scores.get(docIdx) ?? 0) + add);
    }
  }

  let ranked = [...scores.entries()]
    .map(([docIdx, score]) => ({ chunk: data.index.chunks[docIdx], score }))
    .sort((a, b2) => b2.score - a.score);

  if (artifact) {
    ranked = ranked.filter((r) => (r.chunk.artifacts ?? []).includes(artifact));
  }
  if (kind === 'tool') ranked = ranked.filter((r) => (r.chunk.tools ?? []).length > 0);
  if (kind === 'technique') ranked = ranked.filter((r) => (r.chunk.artifacts ?? []).length > 0);

  const items = ranked.slice(0, Math.max(1, Math.min(5, topK))).map(({ chunk, score }) => {
    const item = {
      title: chunk.title,
      event: chunk.event,
      artifact: (chunk.artifacts ?? []).join(','),
      tools: (chunk.tools ?? []).map(String),
      summary: summarize(chunk.text),
      file: chunk.file,
      source: chunk.file
        ? `https://forensics.xidian.edu.cn/git/XD-Forensics/Wiki/src/branch/master/docs/writeups/${encodeURIComponent(
            chunk.file.split('/').pop(),
          )}`
        : '',
      score: Number(score.toFixed(3)),
    };
    if (chunk.year != null) item.year = chunk.year;
    if (chunk.section) item.section = chunk.section;
    return item;
  });

  const note =
    kind !== 'all' && kind !== 'writeup'
      ? '当前索引只有 writeup 类型；kind 只做工具/技术标签过滤。'
      : undefined;
  return { available: true, builtAt: data.index.builtAt, total: N, items, ...(note ? { note } : {}) };
}
