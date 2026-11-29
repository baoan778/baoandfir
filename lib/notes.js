/**
 * 比赛手册（kb/notes.json）读取层。
 *
 * 与 kb.js 分开是有意的：kb.js 索引的是**别人的 WP**（历史经验，写的是"某届某题怎么解"），
 * notes.json 是本仓库自带的**比赛手册**（速查表、题型解法、检材落点）。两者对模型的用法
 * 完全不同——WP 要"先验证适用性再参考"，手册是"题型卡 + 速查表，直接照着查当前检材"。
 * 混在一个索引里会让 topK 互相挤占，也会让模型的引用纪律含混。
 *
 * 没有向量、没有网络：与 kb.js 共用 tokenize（中文双字 + 英文词）。
 */

import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { tokenize } from './kb.js';

const NOTES_PATH = fileURLToPath(new URL('../kb/notes.json', import.meta.url));

/** route.js 的题型 → 手册里的技术方向 + 速查章节。 */
export const GUIDE_BY_ROUTE_TYPE = {
  'win-host': {
    direction: 'Windows 主机取证',
    refs: ['Windows 取证速查', 'Windows 深度表格化：Sysmon / 注册表 / SRUM / USBSTOR / UserAssist'],
    qtypes: ['identify', 'time', 'log'],
  },
  memory: {
    direction: '内存取证',
    refs: ['内存取证详细点', 'Volatility / 内存插件深入展开'],
    qtypes: ['identify', 'network', 'narrative'],
  },
  pcap: {
    direction: '网络流量/协议取证',
    refs: ['网络流量速查', '网络流量与协议详细点'],
    qtypes: ['network', 'identify', 'count'],
  },
  'mobile-app': {
    direction: '移动取证（Android/iOS/APP）',
    refs: ['移动取证速查', 'Android 详细点', 'iOS 详细点', '即时通讯 / 社交应用取证深入展开'],
    qtypes: ['account', 'identify', 'path'],
  },
  'linux-server': {
    direction: 'Linux/服务器与Web取证',
    refs: ['Linux / 服务器速查', 'Linux / Web / 服务器详细点', 'Web 取证深入展开：宝塔面板与常见站点栈'],
    qtypes: ['log', 'path', 'narrative'],
  },
  'database-app': {
    direction: '数据库/结构化数据',
    refs: ['SQLite / 数据库速查', 'SQLite / 结构化数据详细点'],
    qtypes: ['count', 'identify', 'recover'],
  },
  emulation: {
    direction: '云/虚拟化/存储服务',
    refs: ['云 / 虚拟化 / NAS / 同步服务详细点'],
    qtypes: ['narrative', 'identify'],
  },
  'stego-encoding': {
    direction: '多媒体/隐写/OCR',
    refs: ['多媒体 / EXIF / OCR / 隐写详细点', '密码学 / 加密 / 哈希详细点'],
    qtypes: ['crypto', 'recover'],
  },
  timeline: {
    direction: '综合分析/时间线',
    refs: ['时间戳速查', '时间戳补充细节'],
    qtypes: ['time', 'narrative'],
  },
};

/**
 * 手册里没有 route 类型的那些方向。
 *
 * route.js 只分 9 类检材（win-host / memory / pcap / ...），另有 `misc` 兜底；
 * 手册却有 21 个方向。剩下的 12 个方向里有 9 个是**实打实有大纲和速查章**的
 * （磁盘恢复 191 题、密码 107 题、区块链 60 题、恶意代码 49 题、无线 35 题…），
 * 只在 `misc` 时按关键词把它们捞回来，否则这些题型派工只能拿到一句
 * 「手册里没有这个方向的专章」——手册编了却用不上。
 *
 * 顺序按区分度从高到低排：越具体的题面越先匹配，同分时先出现的胜出。
 * 最后三个方向（系统信息 / 数据分析 / 其他）原先在原文里只有一句模板话、
 * 没有落点表也没有子技术，所以一直没进这张表；手册补了它们的检材落点与
 * 子技术展开之后才收进来。关键词刻意写得窄：这三个方向覆盖面最宽，
 * 正则放宽会把「Windows 主机」这类题面截走，所以放最后、且只认身份/脚本/对象
 * 识别这类高区分度词。
 */
export const DIRECTION_HINTS = [
  ['区块链/虚拟货币', /区块链|虚拟货币|钱包|比特币|btc\b|以太坊|\beth\b|erc20|助记词|metamask|交易哈希|链上/i],
  ['物联网/车载/无人机', /无人机|车载|物联网|\biot\b|车机|行车记录|智能家居|固件/i],
  ['邮件取证', /邮件|\bemail\b|outlook|thunderbird|\bpst\b|\bost\b|\beml\b|\bmsg\b|smtp|\bimap\b|pop3|收件人|发件人/i],
  ['文档/办公取证', /office|ooxml|\bdocx?\b|\bxlsx?\b|\bpptx?\b|\bpdf\b|文档|宏|word|excel|ppt/i],
  ['网络设备/无线', /无线|wi-?fi|路由器|交换机|防火墙|\bssid\b|\bap\b|网络设备|认证日志/i],
  ['内存取证', /内存(?:镜像|取证|转储|dump)?|\bmem\b|volatility|pagefile|hiberfil/i],
  ['云/虚拟化/存储服务', /虚拟机|虚拟磁盘|\bvmdk\b|\bvhdx?\b|\bvdi\b|\bqcow2\b|快照|云盘|云存储|\bnas\b|onedrive|dropbox|坚果云|同步盘|网盘/i],
  ['恶意代码/逆向分析', /恶意|木马|病毒|后门|webshell|逆向|反编译|脱壳|\bida\b|ghidra|yara|加壳|\bc2\b|(?:病毒|样本)文件/i],
  ['浏览器/上网痕迹', /浏览器|chrome|edge|firefox|上网|历史记录|下载记录|cookie|书签/i],
  ['密码学/加密与哈希', /加密|解密|哈希|\bhash\b|密码|口令|密钥|md5|sha-?1|sha-?256|bcrypt|彩虹表|bitlocker|veracrypt|truecrypt/i],
  ['磁盘/文件系统与恢复', /磁盘|镜像|分区|文件系统|\bntfs\b|\bfat\b|exfat|\bext[234]\b|\bxfs\b|lvm|raid|扇区|簇\b|删除恢复|数据恢复|carving|\be01\b|\braw\b|\bvmdk\b|\bqcow2\b/i],
  // 下面三个是"通用"方向，区分度最低，必须排在最后：放前面会把更具体的题面截走。
  ['系统信息/用户行为（通用）', /系统版本|系统信息|主机名|计算机名|用户账户|账户列表|用户目录|\bsid\b|装了什么|安装了什么|装过什么|安装时间|开机时间|系统时区|谁登录过/i],
  ['数据分析/脚本', /写(?:个|一个)?(?:脚本|代码)|脚本(?:统计|分析|处理)|批量(?:处理|统计|筛选)|数据清洗|数据分析|\bsql\b|sqlite\s*查询|用\s*python|python\s*(?:脚本|分析)/i],
  ['其他/未分类', /是什么格式|文件类型|文件头|魔数|扩展名|十六进制|\bbase64\b|什么编码/i],
];

/** 方向 → 该方向的速查章（章名要能被 section 的结尾匹配上）。 */
export const REFS_BY_DIRECTION = {
  '磁盘/文件系统与恢复': ['磁盘 / 文件系统 / 镜像取证详细点'],
  '浏览器/上网痕迹': ['浏览器详细点', '浏览器 / 上网痕迹深入展开'],
  '邮件取证': ['邮件取证详细点', '邮件取证深入展开'],
  '密码学/加密与哈希': ['密码学 / 加密 / 哈希详细点', '密码学 / 加密 / 哈希深入展开'],
  '恶意代码/逆向分析': ['恶意代码 / WebShell / 逆向详细点', '恶意代码 / WebShell / 逆向深入展开'],
  '区块链/虚拟货币': ['区块链 / 虚拟货币详细点', '区块链 / 钱包取证深入展开'],
  '物联网/车载/无人机': ['物联网 / 无人机 / 车载详细点', '物联网 / 无人机 / 车载取证深入展开'],
  '文档/办公取证': ['文档 / Office / PDF 详细点', 'Office / PDF 取证深入展开'],
  '网络设备/无线': ['网络设备 / 无线详细点', '网络设备 / 无线取证深入展开'],
  '内存取证': ['内存取证详细点', 'Volatility / 内存插件深入展开'],
  '云/虚拟化/存储服务': ['云 / 虚拟化 / NAS / 同步服务详细点', '云 / 虚拟化 / 存储服务取证深入展开'],
  // 这三个方向自己没有速查章，挂的是能直接查检材的相邻章：
  // 系统信息题去 Sysmon/注册表/SRUM/USBSTOR/UserAssist 那张大表里对键位；
  // 脚本/数据分析题去 SQLite 与时间戳两章；兜底方向去时间题那两节。
  '系统信息/用户行为（通用）': ['Windows 深度表格化：Sysmon / 注册表 / SRUM / USBSTOR / UserAssist'],
  '数据分析/脚本': ['SQLite / 结构化数据详细点', '时间戳速查'],
  '其他/未分类': ['时间戳补充细节'],
};

/**
 * 手册里唯一一段不分方向的通用流程（notes-build 的 buildTemplate 产出）。
 *
 * 它讲的是"任何题都先做对象画像、再拆题目、最后闭环证据"，与 21 个技术方向
 * 正交；方向判定不出来时（misc 且没有关键词命中），这段就是卡上唯一能给的方法。
 */
export const TEMPLATE_TITLE = '赛中通用解题模板与复盘四问';

/**
 * 题面 → 手册方向，只对 route.js 分不出来的题用（routeTypeId === 'misc'）。
 * 判定不明返回 null：宁可退到通用流程，也不挂错方向的卡。
 * @param {string} question
 * @returns {string|null}
 */
export function resolveDirection(question) {
  const text = String(question ?? '');
  if (text.trim().length === 0) return null;
  let best = null;
  let bestHits = 0;
  for (const [title, re] of DIRECTION_HINTS) {
    const hits = (text.match(re) ?? []).length;
    if (hits > bestHits) {
      best = title;
      bestHits = hits;
    }
  }
  return best;
}

/**
 * 题面 → 手册的 11 个题型之一。
 *
 * 手册的题型卡是按"题目在问什么"组织的（基础识别 / 数量统计 / 路径定位 /
 * 时间定位 / 账号 / 网络指示物 / 文件恢复 / 密码密钥 / 日志审计 / 综合研判），
 * 与 route.js 的检材分类正交：同一份 Windows 检材可能问"装了什么版本"也可能问
 * "什么时候插的 U 盘"。只按检材选卡会让 Worker 永远拿到同一个题型解法，
 * 所以这里再按题面选一次。
 *
 * 纯规则、可复现：命中词可数，不需要模型。判定不明时返回 null，由调用方
 * 回退到该检材方向的默认题型——宁可不给题型卡，也不给错的题型卡。
 */
const PROBLEM_RULES = [
  ['crypto', /哈希|hash|密码|口令|密钥|key|加密|解密|解密后|校验和|签名|证书|破解|彩虹表|salt|bcrypt|md5|sha1|sha256/i],
  ['recover', /恢复|找回|删除(?:的|了)?文件|已删除|隐藏文件|提取出|还原出|carving|残留|空闲页|未分配|recycle/i],
  ['count', /多少(?:个|条|次|份|台|张|人|位)?|数量|总数|共计|几个|几次|条目数|统计|计数|容量|大小是多少|占用/i],
  ['time', /什么时间|什么时候|何时|首次|第一次|最后一次|最后(?:访问|写入|插入|登录)|先后|时间顺序|时间线|日期|时刻|持续多久|间隔/i],
  ['account', /账号|账户|用户名|用户(?:名|id)|uid|sid|身份|邮箱|手机号|msisdn|sim卡|昵称|登录名|owner/i],
  ['network', /\bip\b|ip地址|端口|域名|url|网址|host|五元组|连接|外联|c2|dns|代理|vpn|上网记录/i],
  ['path', /路径|在哪(?:个|里)?|位置|目录|存放|保存(?:在|到)|落在哪|哪个文件|文件位置/i],
  ['log', /日志|事件(?:id|日志)|登录(?:记录|次数|时间)|审计|操作记录|行为|evtx|syslog|auth\.log/i],
  ['narrative', /分析(?:该|这|本)|研判|复盘|经过|过程|描述(?:一下)?(?:攻击|入侵|事件)|说明(?:原因|理由)|综合|案情|还原(?:攻击|入侵)/i],
  ['identify', /是什么|什么版本|版本|型号|名称|叫什么|类型|厂商|品牌|识别|确认(?:是|该)|哪一款|操作系统|系统信息/i],
];

/**
 * @param {string} question 题目原文或一句话描述
 * @returns {string|null} 手册 qtype id，判定不明时 null
 */
export function classifyProblem(question) {
  const text = String(question ?? '');
  if (text.trim().length === 0) return null;
  let best = null;
  let bestHits = 0;
  for (const [id, re] of PROBLEM_RULES) {
    const hits = (text.match(re) ?? []).length;
    // 同分时先出现的规则优先（规则表按"信号强度"从窄到宽排列）。
    if (hits > bestHits) {
      best = id;
      bestHits = hits;
    }
  }
  return best;
}

let cache = null;
let loadError = null;

async function ensureLoaded() {
  let info;
  try {
    info = await stat(NOTES_PATH);
  } catch {
    loadError = new Error('kb/notes.json not built');
    return null;
  }
  if (cache !== null && cache.mtimeMs === info.mtimeMs) return cache;
  try {
    const index = JSON.parse(await readFile(NOTES_PATH, 'utf8'));
    if (!Array.isArray(index.chunks) || index.chunks.length === 0) throw new Error('notes index has no chunks');
    const byTitle = new Map();
    const bySection = new Map();
    const postings = new Map();
    const docLen = new Array(index.chunks.length).fill(0);
    let total = 0;
    index.chunks.forEach((chunk, i) => {
      byTitle.set(chunk.title, chunk);
      if (chunk.kind === 'ref' && chunk.section) bySection.set(chunk.section, chunk);
      // 标题重复一次：手册里"事件 ID""Logon Type"这类关键词只在标题出现，
      // 正文全是表格行，标题不加权就会漏掉整张表。
      const tokens = tokenize(`${chunk.title}\n${chunk.title}\n${chunk.section ?? ''}\n${chunk.text ?? ''}`);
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
    cache = {
      index,
      byTitle,
      bySection,
      postings,
      docLen,
      avgLen: index.chunks.length ? total / index.chunks.length : 1,
      mtimeMs: info.mtimeMs,
    };
    loadError = null;
    return cache;
  } catch (error) {
    loadError = error;
    return null;
  }
}

export async function notesStatus() {
  const data = await ensureLoaded();
  if (!data) {
    return {
      available: false,
      error: loadError ? String(loadError.message) : 'kb/notes.json not built',
      hint: '运行 node tools/notes-build.mjs 生成（源文件是本仓库根的 电子取证比赛总结.md）',
    };
  }
  return {
    available: true,
    builtAt: data.index.builtAt,
    source: data.index.source ?? null,
    chunks: data.index.chunks.length,
    byKind: data.index.stats?.byKind ?? {},
    qtypes: (data.index.qtypes ?? []).map((q) => q.id),
  };
}

/** 单块 → 工具返回卡片。text 截断在这里做，调用方不用再操心长度。 */
function card(chunk, { maxChars = 900 } = {}) {
  const text = String(chunk.text ?? '');
  return {
    id: chunk.id,
    kind: chunk.kind,
    title: chunk.title,
    section: chunk.section ?? '',
    text: text.length > maxChars ? `${text.slice(0, maxChars)}…` : text,
    artifacts: chunk.artifacts ?? [],
    tools: chunk.tools ?? [],
    ...(chunk.lines ? { lines: chunk.lines } : {}),
  };
}

/**
 * @param {string} query
 * @param {{topK?: number, kind?: string, direction?: string, artifact?: string, maxChars?: number}} [options]
 */
export async function searchNotes(query, { topK = 2, kind, direction, artifact, maxChars = 900 } = {}) {
  const data = await ensureLoaded();
  if (!data) {
    return {
      available: false,
      error: loadError ? String(loadError.message) : 'kb/notes.json not built',
      hint: '运行 node tools/notes-build.mjs 生成',
      items: [],
    };
  }
  const q = String(query ?? '').trim();
  if (q.length === 0) return { available: true, items: [], note: 'empty query' };

  const N = data.index.chunks.length;
  const k1 = 1.5;
  const b = 0.75;
  const scores = new Map();
  for (const token of tokenize(q)) {
    const row = data.postings.get(token);
    if (!row) continue;
    const weight = /^[\u4e00-\u9fff]{2}$/.test(token) ? 0.7 : 1;
    const idf = Math.log(1 + (N - row.size + 0.5) / (row.size + 0.5));
    for (const [docIdx, tf] of row) {
      const denom = tf + k1 * (1 - b + (b * data.docLen[docIdx]) / data.avgLen);
      scores.set(docIdx, (scores.get(docIdx) ?? 0) + weight * idf * ((tf * (k1 + 1)) / denom));
    }
  }

  let ranked = [...scores.entries()]
    .map(([docIdx, score]) => ({ chunk: data.index.chunks[docIdx], score }))
    .sort((a, b2) => b2.score - a.score);

  if (kind) ranked = ranked.filter((r) => r.chunk.kind === kind);
  if (direction) ranked = ranked.filter((r) => (r.chunk.direction ?? r.chunk.section ?? '').includes(direction));
  if (artifact) ranked = ranked.filter((r) => (r.chunk.artifacts ?? []).includes(artifact));

  const items = ranked.slice(0, Math.max(1, Math.min(5, topK))).map(({ chunk, score }) => ({
    ...card(chunk, { maxChars }),
    score: Number(score.toFixed(3)),
  }));
  return { available: true, builtAt: data.index.builtAt, total: N, items };
}

/** 按标题精确取一块（手册的章节名是稳定的，模型可以直接点名要）。 */
export async function getNote(title) {
  const data = await ensureLoaded();
  if (!data) return null;
  return data.byTitle.get(String(title ?? '')) ?? null;
}

/**
 * 给 route.js / Worker 工单用的题型卡：方向卡 + 对应速查表 + 题型解法。
 *
 * 返回的每一项都是**清单式**的短文本，直接拼进 prompt；手册全文不进去
 * （本地 64K 模型塞不下，也没必要）。
 */
export async function guideCard(routeTypeId, { problemType, direction, alsoDirection } = {}) {
  const data = await ensureLoaded();
  if (!data) {
    return {
      available: false,
      error: loadError ? String(loadError.message) : 'kb/notes.json not built',
      hint: '运行 node tools/notes-build.mjs 生成',
    };
  }
  const guide = GUIDE_BY_ROUTE_TYPE[routeTypeId] ?? null;
  const out = { available: true, direction: null, also: null, refs: [], alsoRefs: [], qtypes: [], template: null };
  // misc（route.js 分不出检材类型）时，允许调用方按题面直接指定手册方向——
  // 手册的 9 个"磁盘/邮件/区块链…"方向没有对应 route 类型，不这样挂就永远用不上。
  const dirTitle = direction ?? guide?.direction ?? null;
  // 方向没在 GUIDE_BY_ROUTE_TYPE 里映射过速查章时，退回 REFS_BY_DIRECTION。
  const refTitles = guide?.refs ?? REFS_BY_DIRECTION[dirTitle] ?? [];
  // 一个速查章（#### 级）由多块 ref 组成，section 是完整的 h2/h3 路径
  // （"详细技术点速查 / Windows 取证速查"），章名可能自带 " / "，
  // 所以只能按后缀匹配整段 section，不能取 split(' / ') 的最后一段。
  const collectRefs = (titles) => {
    const refs = [];
    for (const title of titles) {
      const rows = data.index.chunks.filter(
        (c) => c.kind === 'ref' && (String(c.section ?? '').endsWith(title) || c.section === title),
      );
      if (rows.length === 0) continue;
      refs.push({
        title,
        section: rows[0].section,
        items: rows.map((c) => ({ title: c.title, text: String(c.text ?? '') })),
        text: rows.map((c) => `#### ${c.title}\n${String(c.text ?? '')}`).join('\n\n').slice(0, 1800),
      });
    }
    return refs;
  };
  if (guide || direction) {
    const dir = dirTitle ? data.byTitle.get(dirTitle) : null;
    if (dir) {
      out.direction = {
        title: dir.title,
        coverage: dir.coverage ?? '',
        positioning: dir.positioning ?? '',
        process: dir.process ?? [],
        knowledge: dir.knowledge ?? [],
        hotTypes: dir.hotTypes ?? [],
        evidence: dir.evidence ?? [],
        pitfalls: dir.pitfalls ?? [],
      };
    }
    out.refs = collectRefs(refTitles);
    out.qtypes = guide?.qtypes ?? [];
  }
  // 冲突方向：route.js 按检材分出的方向（如 win-host）与题面关键词指向的方向
  // （如"密码学"）不是一回事。「管理员密码的哈希是多少」在 Windows 检材上问，
  // route 判 win-host、关键词判密码学，两个方向都要给——只挂一个，
  // Worker 要么只看到事件 ID 表、要么只看到哈希三段话，都得靠猜。
  if (alsoDirection && alsoDirection !== dirTitle) {
    const also = data.byTitle.get(alsoDirection);
    if (also) {
      out.also = {
        title: also.title,
        coverage: also.coverage ?? '',
        positioning: also.positioning ?? '',
        process: also.process ?? [],
        knowledge: also.knowledge ?? [],
        hotTypes: also.hotTypes ?? [],
        evidence: also.evidence ?? [],
        pitfalls: also.pitfalls ?? [],
      };
      out.alsoRefs = collectRefs(REFS_BY_DIRECTION[alsoDirection] ?? []);
    }
  }
  // 手册的「赛中通用解题模板」是唯一一段不分方向的通用流程（对象画像 →
  // 题目拆解 → 证据闭环）。它被编进了 notes.json，却一直没有出口；方向判定
  // 不出来时（misc + 无关键词命中）这一段就是唯一能给的方法论。
  const tpl = data.byTitle.get(TEMPLATE_TITLE);
  if (tpl) out.template = { title: tpl.title, text: String(tpl.text ?? '') };
  const qid = problemType ?? (guide?.qtypes?.[0] ?? null);
  if (qid) {
    const q = (data.index.qtypes ?? []).find((x) => x.id === qid);
    if (q) out.qtype = { id: q.id, label: q.label, goal: q.goal ?? '', standard: q.standard ?? [], mustKnow: q.mustKnow ?? [], pitfalls: q.pitfalls ?? [] };
  }
  return out;
}

/**
 * 把 guideCard() 的结构压成一段可以直接塞进 Worker 工单的纯文本。
 *
 * 手册全文不能进 prompt（本地 64K 模型塞不下，Lead 也用不上），所以这里只留
 * "流程 + 检材落点 + 速查表 + 题型解法"四样，且整体截断。
 *
 * 三种非主方向的补充内容各有位置：
 * - `card.also`：题面关键词指向的方向与检材方向冲突时，作为"兼看方向"压成
 *   10 行以内（定位 + 流程 + 必知 + 易错），速查表跟在主速查表后面。
 * - `card.template`：方向完全判不出来时的通用模板（对象画像 → 题目拆解 →
 *   证据闭环），替掉原来那句"没有这个方向的专章"。
 *
 * @param {string} routeTypeId
 * @param {string} label routeQuestion 给出的中文题型名
 * @param {any} card guideCard() 的返回值
 * @param {{maxChars?: number}} [options]
 * @returns {string}
 */
export function renderGuideCard(routeTypeId, label, card, { maxChars = 2600 } = {}) {
  if (!card || card.available === false) {
    return `手册未构建（${card?.error ?? 'kb/notes.json missing'}）：先按技术卡执行，运行 node tools/notes-build.mjs 后重试。`;
  }
  // 分节给预算，不是"拼完再裁"。早先的写法把 2600 字符整体裁掉，速查表一大就把
  // 后面的题型解法整段推出预算——而题型解法恰恰是"这题该怎么答"的部分。
  const dir = card.direction;
  const head = [];
  head.push(`## 手册速查（route=${routeTypeId}，题型=${label}）`);
  if (dir) {
    head.push(`### ${dir.title}${dir.coverage ? `｜${String(dir.coverage).replace(/^[-\s]*WP 覆盖：/, '').split(/[。\n]/)[0]}` : ''}`);
    if (dir.positioning) head.push(`技术定位：${clip1(stripPrefix(dir.positioning, ['技术定位：', '技术定位:', '- ']), 220)}`);
  }

  const body = [];
  if (!dir && card.template) {
    // 方向判定不出来：手册里唯一不分方向的通用流程就是这段。它比
    // 「没有这个方向的专章」有用得多——三步画像/拆解/闭环，任何题都适用。
    body.push(`通用模板（${card.template.title}，手册原文）：`);
    body.push(clipBlock(String(card.template.text).replace(/^[^\n]*\n+/, ''), 900));
  } else if (dir) {
    if (Array.isArray(dir.process) && dir.process.length) {
      body.push('通用流程：');
      for (const s of dir.process.slice(0, 6)) body.push(`- ${clipLine(s, 160)}`);
    }
    if (Array.isArray(dir.evidence) && dir.evidence.length) {
      body.push('必查检材与落点：');
      for (const e of dir.evidence.slice(0, 6)) {
        const object = clipLine(e?.object ?? e?.name ?? '', 40);
        const location = clipLine(e?.location ?? '', 140);
        const answers = clipLine(e?.answers ?? '', 100);
        body.push(`- ${object} → ${location}${answers ? `｜能回答：${answers}` : ''}`);
      }
    }
    if (Array.isArray(dir.knowledge) && dir.knowledge.length) {
      body.push(`必知知识点：${dir.knowledge.slice(0, 4).map((s) => clipBare(s, 50)).join('；')}`);
    }
    if (Array.isArray(dir.pitfalls) && dir.pitfalls.length) {
      body.push('方向级易错点：');
      for (const s of dir.pitfalls.slice(0, 3)) body.push(`- ${clipLine(s, 120)}`);
    }
  } else if (!card.template) {
    body.push('（手册里没有这个方向的专章，按下面的速查表与题型解法执行）');
  }
  // 冲突方向：题面关键词指向的方向（密码学 / 浏览器 / 恶意代码…）与检材方向
  // 不是一回事。整章塞进来会挤掉主方向的速查表，所以只留"定位 + 流程 + 必知 +
  // 易错"四行，够 Worker 知道该往哪查；完整章节让它自己 dfir_kb source=notes。
  const also = card.also;
  if (also) {
    body.push('');
    body.push(`兼看方向：${also.title}（题面关键词命中，与上面的检材方向并行执行）`);
    if (also.positioning) {
      body.push(`- 定位：${clip1(stripPrefix(also.positioning, ['技术定位：', '技术定位:', '- ']), 160)}`);
    }
    if (Array.isArray(also.process) && also.process.length) {
      body.push(`- 流程：${also.process.slice(0, 4).map((s) => clipBare(s, 30)).join('／')}`);
    }
    if (Array.isArray(also.knowledge) && also.knowledge.length) {
      body.push(`- 必知：${also.knowledge.slice(0, 3).map((s) => clipBare(s, 40)).join('；')}`);
    }
    if (Array.isArray(also.pitfalls) && also.pitfalls.length) {
      body.push(`- 易错：${also.pitfalls.slice(0, 2).map((s) => clipBare(s, 50)).join('；')}`);
    }
  }

  // 速查表：优先给表格，其次才给散段文字。手册里一章往往前半是解释性段落、
  // 后半才是真正能对照检材的表；按顺序截断会让整张表被前两段话挤掉。
  const tables = [];
  const primary = Array.isArray(card.refs) ? card.refs : [];
  if (primary.length) {
    for (const ref of primary.slice(0, 3)) {
      const picked = pickTableBlocks(ref.text);
      if (picked.length) {
        tables.push(`#### ${ref.title}`);
        for (const block of picked.slice(0, 2)) tables.push(block);
      }
    }
    // 这几章本来就是清单式短段（流量/移动/数据库），没有表格可挑：
    // 退回整段文字，仍然全部给出去，只是按预算裁。
    if (tables.length === 0) {
      for (const ref of primary.slice(0, 3)) {
        tables.push(`#### ${ref.title}`, clipBlock(ref.text, 640));
      }
    }
  }
  // 兼看方向的速查章单独收集：它和主方向抢同一份预算，排在一个数组里被
  // clipTable 顺序裁掉就等于没挂（主方向的 Windows 两张表就吃满了 2600）。
  const alsoTables = [];
  const extra = Array.isArray(card.alsoRefs) ? card.alsoRefs : [];
  for (const ref of extra.slice(0, 2)) {
    const picked = pickTableBlocks(ref.text);
    if (picked.length) {
      alsoTables.push(`#### ${ref.title}`);
      for (const block of picked.slice(0, 1)) alsoTables.push(block);
    } else {
      alsoTables.push(`#### ${ref.title}`, clipBlock(ref.text, 420));
    }
  }

  const qa = [];
  const q = card.qtype;
  if (q) {
    qa.push(`### 题型解法：${q.label}`);
    if (q.goal) qa.push(`目标：${clip1(q.goal, 160)}`);
    if (Array.isArray(q.standard) && q.standard.length) {
      q.standard.slice(0, 5).forEach((s, i) => qa.push(`${i + 1}. ${clipLine(s, 140)}`));
    }
    if (Array.isArray(q.pitfalls) && q.pitfalls.length) {
      qa.push(`易错：${q.pitfalls.slice(0, 3).map((s) => clipBare(s, 70)).join('；')}`);
    }
  }

  const tail = '提示：手册给的是方法与落点，不是本题答案；不确定章节时用 dfir_kb {source:"notes", list:true} 列目录再查。';

  // 先放"每节都必须出现"的三块，再按剩余预算补速查表，最后兜底裁剪。
  const fixed = [...head, ...body, ...qa].join('\n');
  const mainText = tables.length ? ['速查章节（原文照录，表格保留原样，可直接对照当前检材）：', ...tables].join('\n') : '';
  const alsoText = alsoTables.length ? ['兼看方向的速查章节（与主方向并行对照）：', ...alsoTables].join('\n') : '';
  const budget = Math.max(0, maxChars - fixed.length - tail.length - 2);
  // 兼看方向先保底：它的章排在主方向后面，一起 clipTable 会被主方向的表整段
  // 吃掉（Windows 两张表就顶满 2600 的预算），挂了等于没挂。主方向用不满时
  // 剩余预算再回补给兼看方向。
  const reserved = alsoText ? Math.min(alsoText.length, Math.max(260, Math.floor(budget * 0.4))) : 0;
  let keptMain = mainText ? clipTable(mainText, Math.max(0, budget - reserved)) : '';
  let keptAlso = alsoText ? clipTable(alsoText, Math.max(0, budget - keptMain.length)) : '';
  let out = [fixed, keptMain, keptAlso, tail].filter(Boolean).join('\n');
  // clipTable 在裁到表格中途时会补一行 `| … |`，加上分隔换行会略微超出预算；
  // 那样最后的整体裁剪就会把 tail 切掉——而 tail 是"手册没写全时去哪查"的
  // 唯一出口，不能被一张表挤掉。溢出多少就从速查表里再退多少。
  if (out.length > maxChars && (keptMain || keptAlso)) {
    const overflow = out.length - maxChars;
    keptMain = mainText ? clipTable(mainText, Math.max(0, budget - reserved - overflow - 1)) : '';
    keptAlso = alsoText ? clipTable(alsoText, Math.max(0, budget - keptMain.length - overflow - 1)) : '';
    out = [fixed, keptMain, keptAlso, tail].filter(Boolean).join('\n');
  }
  return out.length > maxChars ? `${out.slice(0, maxChars - 1)}…` : out;
}

function clip1(text, max) {
  const s = String(text ?? '').replace(/\r\n/g, '\n').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** 去掉原文自带的小节前缀，渲染层已经用中文标签重新标注过。 */
function stripPrefix(text, prefixes) {
  let s = String(text ?? '').trim();
  for (const p of prefixes) {
    while (s.startsWith(p)) s = s.slice(p.length).trim();
  }
  return s;
}

/**
 * 从一章正文里挑出 Markdown 表格块（表头 + 分隔行 + 数据行），最多保留 maxRows
 * 行数据。手册的速查价值集中在表格：一张事件 ID 表比十段解释更能直接比对检材。
 */
function pickTableBlocks(text, { maxRows = 12 } = {}) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].trimStart().startsWith('|')) { i += 1; continue; }
    const start = i;
    while (i < lines.length && lines[i].trimStart().startsWith('|')) i += 1;
    const rows = lines.slice(start, i);
    // 第二行必须是分隔行，否则这不是表格而是被竖线打断的正文。
    if (rows.length < 3 || !/^\s*\|[\s:|-]+\|\s*$/.test(rows[1])) continue;
    const body = rows.slice(0, 2 + maxRows);
    if (rows.length > 2 + maxRows) body.push(`| …（共 ${rows.length - 2} 行，完整表用 dfir_kb source=notes 查）| … |`);
    blocks.push(body.join('\n'));
  }
  return blocks;
}

/**
 * 保留换行的块裁剪：清单和嵌套标题必须留在各自的行上，压成一行会变成
 * 「- a - b - c」这种既不像列表也不像段落的文本。
 */
function clipBlock(text, max) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const kept = [];
  let used = 0;
  for (const line of lines) {
    const next = used + line.length + 1;
    if (next > max) break;
    kept.push(line);
    used = next;
  }
  if (kept.length === 0) return clip1(lines[0] ?? '', max);
  return kept.join('\n') + (kept.length < lines.length ? '\n…' : '');
}

/** 清单行：单行化后再裁，避免把 Markdown 列表拆成两行。 */
function clipLine(text, max) {
  return clip1(String(text ?? '').replace(/\s+/g, ' '), max);
}

/**
 * 按整行裁剪一段 Markdown，并且不切断表格：半行表格会让模型以为列是真的。
 * 表头 + 分隔行 + 至少一行数据才保留，否则退回文字行裁剪。
 */
function clipTable(text, max) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (raw.length <= max) return raw;
  const lines = raw.split('\n');
  const kept = [];
  let used = 0;
  let inTable = false;
  for (const line of lines) {
    if (used + line.length + 1 > max) break;
    const isTableLine = line.trimStart().startsWith('|');
    if (!isTableLine && inTable) {
      // 表格结束：保留一个空行分隔，再继续收正文。
      inTable = false;
    }
    if (isTableLine) inTable = true;
    kept.push(line);
    used += line.length + 1;
  }
  // 裁在表格中途时，把这张表的最后一行（可能是半行）丢掉并补一个省略标记。
  const tailIsTable = kept.length > 0 && kept[kept.length - 1].trimStart().startsWith('|');
  if (tailIsTable) {
    // 表头 + 分隔行 = 2 行，少于 3 行等于没有数据，整表丢弃。
    let tableStart = kept.length - 1;
    while (tableStart > 0 && kept[tableStart - 1].trimStart().startsWith('|')) tableStart -= 1;
    if (kept.length - tableStart < 3) kept.splice(tableStart);
    else kept.push('| … |');
  }
  return kept.join('\n');
}

/** 列表项拼接用：去掉结尾的句号/分号，避免出现「。；」。 */
function clipBare(text, max) {
  return clip1(text, max).replace(/[。；;.,]+$/, '');
}

/** 静态清单：给 dfir_kb 的 source=notes 做目录，模型不知道手册有什么时先看这个。 */
export async function listNotes() {
  const data = await ensureLoaded();
  if (!data) return { available: false, error: loadError ? String(loadError.message) : 'kb/notes.json not built' };
  const directions = data.index.chunks.filter((c) => c.kind === 'direction').map((c) => c.title);
  const refs = data.index.chunks.filter((c) => c.kind === 'ref').map((c) => c.title);
  return {
    available: true,
    builtAt: data.index.builtAt,
    qtypes: (data.index.qtypes ?? []).map((q) => ({ id: q.id, label: q.label, hits: q.hits })),
    directions,
    refs,
  };
}
