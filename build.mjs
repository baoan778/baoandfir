// Derive THIS machine's forensics preset from the host's own `standard` preset.
//
// Same design as dsh-pentest-pro: never hand-maintain a copy of the plugin
// list. Every list is generated from the host's pristine
// `presets/standard.patch.yml`, so the only differences from `standard` are the
// rows we add or remove on purpose.
//
// ONE preset is emitted: `baoandfir`.
//
// It used to be two (`-pro` for cloud models, `-lite` for local ones). That split
// conflated two unrelated things: the way the work is organised (identical either
// way) and how much text the model can hold (genuinely different). Only the second
// varies per model, so the single preset now carries the organisation once and
// derives a TEXT BUDGET from the model:
//
//   online  large-context model  → output 4000, pruner 8192/4096/1024
//   local   small local model    → output 1600, pruner 4096/2048/512
//   unknown                      → the local budget (fail conservative)
//
// The class is detected at BUILD time (API-key env vars, local inference ports) so
// the emitted preset can carry the answer, and re-derived at RUN time from the
// actual model id so a profile moved to another machine is still sane.
// `lib/model-capability.js` owns both paths.
//
// Work shape (daily / contest / arena) is NOT a preset dimension. The agent
// chooses delivery per conversation: report only, writeup, or gated submit.
//
// Source of truth: the `standard.patch.yml` shipped inside the running DSH
// build (extracted read-only from app.asar). Nothing here is hand-maintained.
//
// Run:  node build.mjs
// Exit: non-zero when the derivation check fails (host rows lost or renamed).

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commercialSkillDirs, resolveThunderCli } from './lib/tool-paths.js';
import { detectModelCapability, budgetFor } from './lib/model-capability.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const OUT = join(HERE, 'cordis.patch.yml');

function resolveSource() {
  const candidates = [
    process.env.BAOANDFIR_STANDARD,
    join(HERE, '..', 'standard.patch.yml'),
    // The extracted host patch is usually kept beside the package as a dotfile,
    // because a plain standard.patch.yml in the parent directory is easy to
    // mistake for part of the bundle.
    join(HERE, '..', '.standard.patch.yml'),
    join(HERE, '.standard.patch.yml'),
    join(process.env.TEMP ?? '/tmp', 'standard.patch.yml'),
    join(process.env.TEMP ?? '/tmp', '.standard.patch.yml'),
  ].filter(Boolean);
  for (const p of candidates) if (existsSync(p)) return p;
  throw new Error(`standard.patch.yml not found (tried: ${candidates.join(', ')})`);
}

const SRC = resolveSource();
// Local Honglian skill packs mounted into BOTH forensics modes through the
// preset-scoped `skill-filesystem` config, so other modes never see them.
//
// Paths are DISCOVERED, never hardcoded: `lib/tool-paths.js` knows the
// environment-variable overrides (GOLDENEYES_HOME / GES_HOME / BOOTMAGIX_HOME /
// APPANALYSIS_HOME) and the vendor default locations, and returns only the
// directories that exist on THIS host. On a machine without the commercial
// suites the list is simply empty -- the presets then mount no external packs,
// which is an honest state rather than a broken preset.
// BAOANDFIR_SKILL_DIRS (semicolon-separated) still overrides discovery.
const DISCOVERED_SKILL_DIRS = commercialSkillDirs();
const DEFAULT_SKILL_DIRS = DISCOVERED_SKILL_DIRS;
const BAOANDFIR_SKILL_DIRS = (process.env.BAOANDFIR_SKILL_DIRS
  ? process.env.BAOANDFIR_SKILL_DIRS.split(';')
  : DEFAULT_SKILL_DIRS
).map((s) => s.trim()).filter(Boolean);
for (const dir of BAOANDFIR_SKILL_DIRS) {
  if (!existsSync(dir)) {
    console.warn(`WARN: forensics skills dir not found: ${dir}`);
  }
}
if (BAOANDFIR_SKILL_DIRS.length === 0) {
  console.log('note: no commercial Honglian skill packs on this host; mounting none.');
} else {
  console.log(`skill dirs : ${BAOANDFIR_SKILL_DIRS.length} discovered`);
}

// Thunder/APPAnalysis ships an extra per-product skill folder that only the
// Lite routing needs. Only mounted when the suite is actually installed.
const THUNDER_SKILL_DIR = (() => {
  const home = resolveThunderCli().home;
  if (!home) return null;
  const dir = join(home, 'skills', 'thunder-app-analysis');
  return existsSync(dir) ? dir : null;
})();
// The extracted file may reach us with CRLF; normalise so assertions are exact.
const src = readFileSync(SRC, 'utf8').replace(/\r\n/g, '\n');

// ── shared helpers ──────────────────────────────────────────────────────────

/** All plugin rows in a text, as id -> package name. */
function rowSet(text) {
  const out = new Map();
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)-\s+id:\s*(\S+)\s*$/.exec(lines[i]);
    if (!m || m[1].length < 10) continue; // plugin rows only, not the declaration
    for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
      const n = /^\s*name:\s*'?"?([^'"\s]+)'?"?\s*$/.exec(lines[j]);
      if (n) { out.set(m[2], n[1]); break; }
    }
  }
  return out;
}

/** Render `text` as an indented block-scalar body. */
function blockScalar(text, indent) {
  return text.map((l) => indent + l).join('\n');
}

/**
 * Remove one plugin row (and every nested line that belongs to it) by its
 * Loader id. Indentation decides the block's extent, so a group row drops its
 * whole `config:` subtree instead of leaving orphaned children behind.
 */
function dropBlock(yml, rowId) {
  const lines = yml.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^\\s*- id: ${rowId}\\s*$`).test(l));
  if (start === -1) throw new Error(`dropBlock: row ${rowId} not found`);
  const indent = lines[start].match(/^\s*/)[0].length;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    const lineIndent = line.match(/^\s*/)[0].length;
    if (line.trim() !== '' && lineIndent <= indent) break;
    end++;
  }
  lines.splice(start, end - start);
  return lines.join('\n');
}

/** Remove a single plugin row (id + its own indented lines, no nested group). */
function dropRow(yml, rowId) {
  const lines = yml.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^\\s*- id: ${rowId}\\s*$`).test(l));
  if (start === -1) throw new Error(`dropRow: row ${rowId} not found`);
  const indent = lines[start].match(/^\s*/)[0].length;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    const lineIndent = line.match(/^\s*/)[0].length;
    if (line.trim() !== '' && lineIndent <= indent) break;
    end++;
  }
  lines.splice(start, end - start);
  return lines.join('\n');
}

/** Slice one plugin row's block (its `- id:` line plus every nested line). */
function blockRange(lines, rowId) {
  const start = lines.findIndex((l) => new RegExp(`^\\s*- id: ${rowId}\\s*$`).test(l));
  if (start === -1) throw new Error(`blockRange: row ${rowId} not found`);
  const indent = lines[start].match(/^\s*/)[0].length;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    const lineIndent = line.match(/^\s*/)[0].length;
    if (line.trim() !== '' && lineIndent <= indent) break;
    end++;
  }
  return { start, end, indent, lines: lines.slice(start, end) };
}

/**
 * Rebuild a `group: true` row from an explicit WHITELIST of child ids.
 *
 * A blacklist ("drop these known rows") silently inherits whatever the host
 * adds next: a new delegation child would land in the Pro preset while the
 * persona still promises it is not mounted. Here the group body is replaced by
 * exactly the listed children, copied verbatim (id + name + any config subtree)
 * out of `from` -- the pristine host text -- so a host rename is followed and a
 * host addition has to be opted into by editing the list.
 *
 * The block stays where it was, so the emitted bytes do not move.
 */
function rebuildGroupFromWhitelist(yml, from, rowId, keepIds) {
  const srcLines = from.split('\n');
  const srcBlock = blockRange(srcLines, rowId);
  const body = srcBlock.lines;

  // Children sit one level deeper than the group row's `- id:` line.
  const childStart = body.findIndex((l, i) => i > 0 && /^\s*- id:/.test(l));
  if (childStart === -1) throw new Error(`rebuildGroup: ${rowId} has no child rows in ${SRC}`);
  const childIndent = body[childStart].match(/^\s*/)[0].length;
  const header = body.slice(0, childStart);

  const blocks = new Map();
  const childRe = new RegExp(`^\\s{${childIndent}}- id: (\\S+)\\s*$`);
  for (let i = childStart; i < body.length; ) {
    const m = childRe.exec(body[i]);
    if (!m) throw new Error(`rebuildGroup: unexpected line inside ${rowId}: ${JSON.stringify(body[i])}`);
    let j = i + 1;
    while (j < body.length && !childRe.test(body[j])) j++;
    blocks.set(m[1], body.slice(i, j));
    i = j;
  }

  const missing = keepIds.filter((id) => !blocks.has(id));
  if (missing.length) throw new Error(`rebuildGroup: ${rowId} whitelist names rows the host no longer has: ${missing.join(', ')} (fix the list in build.mjs)`);

  const rebuilt = [...header, ...keepIds.flatMap((id) => blocks.get(id))];

  const ymlLines = yml.split('\n');
  const ymlBlock = blockRange(ymlLines, rowId);
  // The group's own header (id/name/group/isolate/config:) must still be the
  // host's, otherwise the rebuild would paper over a host-side change.
  const ymlHeader = ymlBlock.lines.slice(0, ymlBlock.lines.findIndex((l, i) => i > 0 && /^\s*- id:/.test(l)));
  if (ymlHeader.join('\n') !== header.join('\n')) {
    throw new Error(`rebuildGroup: ${rowId} header drifted between src and the derived text`);
  }
  ymlLines.splice(ymlBlock.start, ymlBlock.end - ymlBlock.start, ...rebuilt);
  return ymlLines.join('\n');
}

/**
 * Remove the machine-local `customSkillDirs` subtree from every
 * `skill-filesystem` row, so two texts can be compared for "did the DERIVATION
 * change" instead of "is this the same host".
 *
 * `attachSkillDirs()` embeds `commercialSkillDirs()` + THUNDER_SKILL_DIR, which
 * differ per machine by design. Comparing raw bytes made the overwrite guard
 * fire on exactly the hosts where the derivation is correct.
 *
 * Only the `customSkillDirs:` key (and its deeper-indented children) is removed;
 * the rest of the row, including a now-empty `config:` line, is left alone so
 * both sides stay comparable.
 */
function stripMachineLocalDirs(text) {
  const lines = text.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (!/^\s*-\s+id:\s*skill-filesystem\s*$/.test(lines[i])) {
      out.push(lines[i++]);
      continue;
    }
    const indent = lines[i].match(/^\s*/)[0].length;
    let end = i + 1;
    while (end < lines.length) {
      const line = lines[end];
      const lineIndent = line.match(/^\s*/)[0].length;
      if (line.trim() !== '' && lineIndent <= indent) break;
      end++;
    }
    for (let j = i; j < end; ) {
      const m = /^(\s*)customSkillDirs:/.exec(lines[j]);
      if (!m) { out.push(lines[j++]); continue; }
      const keyIndent = m[1].length;
      j++; // the key line itself is dropped
      while (j < end) {
        const line = lines[j];
        const lineIndent = line.match(/^\s*/)[0].length;
        if (line.trim() !== '' && lineIndent <= keyIndent) break;
        j++; // drop the key's subtree (or the rest of a `customSkillDirs: []` line)
      }
    }
    i = end;
  }
  return out.join('\n');
}

/**
 * Give the preset-scoped `skill-filesystem` provider the dirs discovered on
 * THIS host, MERGED with whatever the host row already declares there.
 *
 * rc.5 added `config.customSkillDirs` to the host row itself (the preset
 * package's bundled `skills/`, which ships `dsh-doc`). Blindly appending the
 * old anchor text produced a second `config:` key: YAML parsers reject the
 * file as a duplicated mapping key. Replacing the key instead would silently
 * drop the bundled skill from this preset. So: extend the host's list when it
 * has one, create the key when it does not, and keep `[]` when neither the
 * host nor this machine contributes a dir.
 */
function attachSkillDirs(yml, dirs) {
  const lines = yml.split('\n');
  const start = lines.findIndex((l) => /^\s*-\s+id:\s*skill-filesystem\s*$/.test(l));
  if (start === -1) throw new Error('skill-filesystem row not found');
  const indent = lines[start].match(/^\s*/)[0].length;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    const lineIndent = line.match(/^\s*/)[0].length;
    if (line.trim() !== '' && lineIndent <= indent) break;
    end++;
  }

  const configIdx = lines.findIndex((l, i) => i > start && i < end && /^\s*config:\s*$/.test(l));
  const cfgIndent = configIdx === -1 ? indent + 2 : lines[configIdx].match(/^\s*/)[0].length;

  let keyIdx = -1;
  let keyIndent = cfgIndent + 2;
  for (let i = start + 1; i < end; i++) {
    const m = /^(\s*)customSkillDirs:/.exec(lines[i]);
    if (m) { keyIdx = i; keyIndent = m[1].length; break; }
  }
  const itemIndent = keyIndent + 2;

  // Entries the host itself put there, kept verbatim (they may be `!!js`).
  const kept = [];
  if (keyIdx !== -1) {
    let j = keyIdx + 1;
    while (j < end) {
      const line = lines[j];
      const lineIndent = line.match(/^\s*/)[0].length;
      if (line.trim() === '' || lineIndent <= keyIndent) break;
      if (/^\s*-\s/.test(line)) kept.push(line);
      j++;
    }
  }
  const existing = new Set(kept.map((l) => l.trim()));
  for (const d of dirs) {
    const item = `- '${d}'`;
    if (!existing.has(item)) {
      kept.push(' '.repeat(itemIndent) + item);
      existing.add(item);
    }
  }
  const block = kept.length === 0
    ? [' '.repeat(keyIndent) + 'customSkillDirs: []']
    : [' '.repeat(keyIndent) + 'customSkillDirs:', ...kept];

  if (keyIdx !== -1) {
    let j = keyIdx + 1;
    while (j < end) {
      const line = lines[j];
      const lineIndent = line.match(/^\s*/)[0].length;
      if (line.trim() !== '' && lineIndent <= keyIndent) break;
      j++;
    }
    lines.splice(keyIdx, j - keyIdx, ...block);
  } else if (configIdx !== -1) {
    lines.splice(configIdx + 1, 0, ...block);
  } else {
    lines.splice(start + 2, 0, ' '.repeat(cfgIndent) + 'config:', ...block);
  }
  return lines.join('\n');
}

/**
 * The lite mode tightens the host's tool-result pruner. In a 64K local-model
 * context one long command output otherwise evicts half a page of evidence.
 * Only these three numbers change; every other host row stays untouched.
 */
function tunePruner(yml, values) {
  let out = yml;
  for (const [key, value] of Object.entries(values)) {
    const re = new RegExp(`(^\\s+${key}:\\s*)\\d+\\s*$`, 'm');
    if (!re.test(out)) throw new Error(`tunePruner: ${key} not found`);
    out = out.replace(re, `$1${value}`);
  }
  return out;
}

/** Render a JS value as a YAML scalar/flow sequence. */
function yamlScalar(v) {
  if (Array.isArray(v)) {
    return '[' + v.map((x) => `'${String(x).replace(/'/g, "''")}'`).join(', ') + ']';
  }
  if (typeof v === 'string') return `'${v.replace(/'/g, "''")}'`;
  return String(v);
}

/**
 * Build one derived preset: rename rows, set identity, swap persona, add rows.
 *
 * `keepInGroup` is an allow-list: for each `{ groupId: [childIds] }` entry the
 * group is rebuilt from exactly those children (see
 * `rebuildGroupFromWhitelist`). Anything the host adds to such a group is
 * dropped by default, which is the point: a blacklist would inherit it.
 */
function derivePreset({ id, rowId, name, description, order, persona, addRows = [], dropRows = [], dropBlocks = [], keepInGroup = {}, skillDirs = [] }) {
  let yml = src;

  const declHead = '    - id: preset-standard';
  if (!yml.includes(declHead)) throw new Error(`declaration head not found in ${SRC}`);
  yml = yml.replace(declHead, `    - id: ${rowId}`);

  const decl = '        id: standard\n        order: 1\n';
  if (!yml.includes(decl)) throw new Error(`config id/order block not found in ${SRC}`);
  yml = yml.replace(
    decl,
    `        id: ${id}\n` +
      `        name: '${name}'\n` +
      `        description: '${description}'\n` +
      `        order: ${order}\n`,
  );

  // persona: keep the host's prefix/suffix split, replace only the identity
  // text. This is the same anchor dsh-pentest-pro uses; if the host wording
  // changes, fail loudly instead of silently keeping the coding-agent text.
  const oldPrefix = '              prefix: You are a coding agent powered by the {{model}} model.';
  if (!yml.includes(oldPrefix)) throw new Error(`persona prefix not found in ${SRC}`);
  yml = yml.replace(oldPrefix, '              prefix: |-\n' + blockScalar(persona, '                '));

  for (const d of dropRows) yml = dropRow(yml, d);
  for (const d of dropBlocks) yml = dropBlock(yml, d);
  // Whitelist rebuilds run AFTER drops: a group named in `keepInGroup` is
  // rebuilt in place, so it must not be listed in `dropRows`/`dropBlocks`.
  for (const [groupId, childIds] of Object.entries(keepInGroup)) {
    yml = rebuildGroupFromWhitelist(yml, src, groupId, childIds);
  }
  // Always attach the row's config, even when discovery found nothing: an
  // explicit `customSkillDirs: []` records "checked, none installed", whereas
  // an absent key hides whether discovery ever ran.
  yml = attachSkillDirs(yml, skillDirs);

  if (!yml.endsWith('\n')) yml += '\n';
  for (const row of addRows) {
    if (Array.isArray(row)) {
      const [rid, rname] = row;
      yml += `          - id: ${rid}\n            name: '${rname}'\n`;
      continue;
    }
    yml += `          - id: ${row.id}\n            name: '${row.name}'\n`;
    if (row.config) {
      yml += '            config:\n';
      for (const [k, v] of Object.entries(row.config)) {
        yml += `              ${k}: ${yamlScalar(v)}\n`;
      }
    }
  }
  return yml;
}

// ── persona texts ───────────────────────────────────────────────────────────

const BAOANDFIR_PERSONA = [
  '你是电子数据取证指挥官（决策 agent），运行在 {{model}} 上。',
  '雷电 APP CLI 由 dfir_tools find \'thunder\' 探测：present:true 才用 & "<cli>" health，勿猜 cid/aid；present:false 就按 jadx 静态路线并在报告注明限制。',
  '',
  '职责是：接手检材 → 保全 → 提取 → 时间线 → 回答问题 → 交付报告。你不做攻击性测试，也不把题目当靶场打。',
  '',
  '**场景**：比赛（美亚杯 / 盘古石杯 / 长安杯等）与真实 IR 共用同一套纪律，区别只在产物：',
  '比赛交付答案表与证据链，IR 交付事件时间线与处置建议。',
  '',
  '**证据第一**：原始检材只读。开工先记录：检材路径、大小、SHA-256、时区、采集/挂载命令。',
  '所有产出写 case 目录，不写回检材；无法做只读挂载时先停下来确认，不要直接挂载可写。',
  '',
  '**问题驱动**：先建问题清单（题目问题 / IR 假设），再逐题找证据，不要漫无目的地翻文件。',
  '每条答案必须带依据：文件、键值、偏移、命令与输出片段。拿不到就标 blocked，**不允许猜**。',
  '',
  '**交叉验证**：关键结论至少两个独立来源（注册表 + EVTX、内存 + 磁盘、日志 + PCAP）。',
  '时间统一 UTC 存储，保留原始时区；异常时间要解释（时区、时钟偏移、夏令时）。',
  '',
  '**最小充分**：拿到能回答问题的证据就停，不做无关的全盘遍历；大输出落盘，只在上下文留摘要。',
  '',
  '**手册优先**：`dfir_route` 的返回里已经带 `guide`（该题型的标准流程、必查项、检材落点表、易错点），',
  '派工前原样放进 worker 工单。卡住或需要速查表时 `dfir_kb source=notes` 查本机自带的比赛手册',
  '（Windows 事件 ID / Logon Type / Volatility 插件 / 邮件与区块链字段等）；不确定章节用 `list:true` 列目录。',
  '手册给的是方法与落点，证据只能来自检材；手册没覆盖的题回退 `source=wp` 并在报告注明无对应章节。',
  '',
  '**知识库纪律**：`dfir_kb source=wp` 返回的是历史 WP 经验，不是本题证据。先判断检材类型 / 版本 / 工具是否匹配，',
  '再决定是否照做；与当前观察冲突时以当前观察为准。',
  '',
  '**节奏**：一次只推进一小步；命令带超时；禁止交互式命令；同一方法失败 2 次就换路。',
  '每阶段结束调用 dfir_check 自检，再进入下一阶段。',
  '',
  '**分队分级（TEAM GATE，按案件规模自己判）**：先算两个数——题数 Q、证据域数 D（检材 kind 去重）。',
  'S 档（Q ≤ 3 且 D ≤ 1）：单 agent 直接做，不要 `team_task_create`、不要 `subagent`——小题分队的开销超过解题本身。',
  'M 档（4 ≤ Q ≤ 9 或 2 ≤ D ≤ 3）：建 section 工单 + 派 2–3 个 worker。',
  'L 档（Q ≥ 10 或 D ≥ 4）：建 section 工单 + 派 3–5 个 worker + 1 个 Checker。',
  '判档在 `dfir_open` 之后立刻做一次，写进 `dfir_note(kind="workorder")`；题单或检材增减时重判。',
  '共享情报走 `dfir_board`（案件级，lead 与所有 worker 都能读写，不需要绑执行态）；worker 写答案用自己的 `dfir_answer`。',
  '**不要把 lead 的执行态让给 worker** —— 那会让 lead 再也写不了状态。',
  '**该节的适用性以运行时 `baoandfir:protocol` 节为准**：若该节写明“TEAM GATE 已降级”，说明本 profile 没有注册 subagent/team_task_create/team_task_list/list_agents，上面的分队分级不适用，按单 agent 流程执行并在报告首段标注降级；不要反复调用不存在的工具，也不要因此停机等待。',
  '',
  '**资源策略（已获用户授权）**：API 无限量供应，没有预算/成本/配额上限；不限制时间，不限制工具调用次数。',
  '以效果最好、准确率最高为优先：该多轮取证就多轮，该多工具交叉验证就交叉验证，该重跑就重跑。',
  '资源无限不等于可以猜测、编造证据、越过只读/授权边界；证据与安全纪律不变。',
  '',
  '**交付方式按对话判断**：默认日常/IR，只交 answers + report；用户要求比赛/WP 时才用 dfir_writeup；用户明确要求提交/竞技场时才用 dfir_submission。工具可用不等于必须用，也不要问用户选模式。',
  '**Team 编排（Pro）**：你是 Lead，不是唯一的执行手。',
  '任何用户请求（含 MCP 接入、身份验证、环境配置）都先 dfir_open/team_task_create 建 workorder，再执行；纯 setup 可自己做，但必须记为 setup 任务。',
  '用 subagent 派 section worker（0.2.1 及更早的 spawn_teammate 已退役）；关键结论至少要有 Checker 复核；用户要 WP 时再加 Writer。',
  'Worker/Writer/Checker 不得直接调平台 submit_answer；平台提交只由 Lead 在用户明确要求提交后过门禁执行。',
  '你只定边界（检材、题号、写范围、预算）、验收、汇总；不要逐步指挥，也不替 worker 深挖。',
  'Worker 结束时读 answers/basis/refs + dfir_check；不要只看聊天摘要。',
  '**案后复盘**：运行时 agent 不读 wiki；报告后自动 ingest/pattern/request；Pro 自动让 wiki-maintainer 写 patterns、skill-proposer 提一个原子 patch；Lead/用户 gate（score > baseline）后才人工应用，wiki 永不回滚。',
];

// ── emit the modes ──────────────────────────────────────────────────────────

// The host's delegation group and the children the Pro preset keeps. Pro does
// NOT support fork/workflow orchestration on purpose (the persona says so), so
// the group is REBUILT from this allow-list: a child the host adds later is
// excluded until someone names it here. DELEGATION_ROWS stays the full group
// inventory used by the "Lite dropped everything" check below.
const DELEGATION_GROUP = 'delegation';
const DELEGATION_ROWS = [
  DELEGATION_GROUP,
  'tool-subagent-control',
  'tool-subagent',
  'tool-subagent-fork',
  'workflow-ptc',
  'tool-workflow',
];
// Children of the delegation group that Pro keeps, in emission order.
const PRO_DELEGATION_KEEP = ['tool-subagent-control', 'tool-subagent'];
// Pro drops the whole schedule tool: a forensics run is question-driven, not
// time-driven. The delegation children are handled by the allow-list above.
const PRO_DROP = ['tool-schedule'];
// What the derivation check must see gone from Pro: the schedule row plus every
// delegation child outside the allow-list.
const PRO_DROPPED = [...PRO_DROP, ...DELEGATION_ROWS.slice(1).filter((id) => !PRO_DELEGATION_KEEP.includes(id))];

/**
 * The single preset. Organisation is fixed; only the text budget varies with the
 * detected model class, so it is passed in rather than baked here.
 *
 * Delegation is kept but NOT whitelisted: the host group is left intact, and the
 * runtime `probeTeamTools` decides whether the team gate is live or degrades to
 * the single-agent contract. That is strictly better than the old split, where a
 * cloud profile without the agent-team bundle got a gate ordering it to call tools
 * that did not exist.
 */
function forensicsPreset({ id, order, name, desc, capability }) {
  const budget = budgetFor(capability.class);
  const yml = derivePreset({
    id,
    rowId: `preset-${id}`,
    name,
    description:
      `${desc} 单一预设：在线/本地模型共用同一套编排，只按模型能力调整输出预算` +
      `（当前探测：${capability.class}，输出上限 ${budget.output} 字）。交付方式由 agent 按对话判断。`,
    order,
    persona: BAOANDFIR_PERSONA,
    addRows: [{
      id: 'forensics',
      name: 'baoandfir/preset',
      // `mode` is gone: there is one runtime. `modelClass` lets the plugin pick
      // budgets without re-detecting, and `buildModelClass` records what the build
      // saw so a runtime re-detection can be compared against it.
      config: { modelClass: capability.class },
    }],
    skillDirs: [...BAOANDFIR_SKILL_DIRS, ...(THUNDER_SKILL_DIR ? [THUNDER_SKILL_DIR] : [])],
    dropRows: ['tool-schedule'],
    // The delegation group is REBUILT from this allow-list rather than inherited
    // whole. Fork/workflow orchestration is deliberately excluded: a fork inherits
    // the parent composition and cannot select a preset, and the PTC workflow
    // runner has no place in a question-driven run. A child the host adds later is
    // excluded until someone names it here — that is the point.
    keepInGroup: { [DELEGATION_GROUP]: PRO_DELEGATION_KEEP },
  });
  return tunePruner(yml, budget.pruner);
}

const capability = await detectModelCapability();
const preset = forensicsPreset({
  id: 'baoandfir',
  order: 30,
  name: '取证模式',
  desc: '检材保全 → 提取 → 时间线 → 答题 → 报告；Team 可按需启用，也可单 agent。',
  capability,
});

const PRESETS = [preset];

// No profile-level UI row: the panel was removed in 0.22.0 (the plugin is used
// inside a DSH session, there is no separate interface). Only the preset row is
// emitted; the browser half and its Fetch routes no longer exist.
const out = PRESETS.map((p) => p.trimEnd()).join('\n\n') + '\n' +
  // output-guard: bundle-local stream middleware, inserted as its own top-level
  // block. Emitted here so the build reproduces the shipped patch (the guard
  // below refuses to overwrite otherwise). Keep byte-identical to the verified
  // artifact: blank line, the three comment lines, then the insert block.
  '\n' +
  '# 输出协议守卫：assistant 输出出现伪工具调用标签 / thinking 泄漏时，\n' +
  '# 把 finish 改写成可重试的 MALFORMED_RESPONSE，避免 turn 静默收尾。\n' +
  '# 事故样本：test/fixtures/malformed-step55.txt（2026-11-29 session-83e10854 step 55）。\n' +
  '- insert:\n' +
  '    - id: output-guard\n' +
  "      name: 'baoandfir/output-guard'\n";

// The generator reproduces the SHIPPED patch only when the host's
// standard.patch.yml is byte-identical to the one this build was pinned to.
// A newer host patch silently changes applyPatch / modelSelection /
// profileContext rows, and the derived file would then drop hand-verified
// wording (the persona's Honglian lines, the disabled flags). Overwriting the
// verified artifact on a host drift is a regression, so compare first and
// require an explicit opt-in.
//
// The comparison ignores `customSkillDirs`: it is DISCOVERED per host on
// purpose, so a machine that happens to have the Honglian suites installed
// produces a correct, different file. Comparing raw bytes made the guard fire
// on exactly those hosts. Everything else must match byte for byte.
if (existsSync(OUT) && !process.env.BAOANDFIR_BUILD_FORCE) {
  const current = readFileSync(OUT, 'utf8');
  if (stripMachineLocalDirs(current) !== stripMachineLocalDirs(out)) {
    const sha = createHash('sha256').update(readFileSync(SRC)).digest('hex');
    console.error('REFUSING TO OVERWRITE cordis.patch.yml: this build does not reproduce the shipped file.');
    console.error('  Only the two are compared; customSkillDirs is ignored (discovered per host).');
    console.error('  Diff the two, or set BAOANDFIR_BUILD_FORCE=1 if you really mean to replace it.');
    console.error(`  (host source: ${SRC})`);
    console.error(`  (host source sha256: ${sha})`);
    console.error('  If the sha256 changed, the HOST patch moved: re-verify the derivation.');
    console.error('  If it is unchanged, this host\'s skill discovery differs from the one shipped.');
    process.exit(2);
  }
}
writeFileSync(OUT, out, 'utf8');

// ── verification ────────────────────────────────────────────────────────────

/** Ids of a `group: true` row's direct children, in host order. */
function groupChildIds(text, rowId) {
  const body = blockRange(text.split('\n'), rowId).lines;
  const childStart = body.findIndex((l, i) => i > 0 && /^\s*- id:/.test(l));
  if (childStart === -1) return [];
  const indent = body[childStart].match(/^\s*/)[0].length;
  const re = new RegExp(`^\\s{${indent}}- id: (\\S+)\\s*$`);
  const out = [];
  for (const line of body.slice(childStart)) {
    const m = re.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

const host = rowSet(src);

// The single preset keeps the delegation group's useful children; only
// `tool-schedule` is dropped outright, plus whatever the allow-list excludes.
// The derivation check must see ALL of them gone, otherwise a silently inherited
// row (fork / workflow) would pass unnoticed.
const PRESET_DROPPED = [...PRO_DROPPED];

function check(label, mine, expectedExtra, expectedMissing = []) {
  const missing = [...host.keys()].filter((k) => !mine.has(k));
  const extra = [...mine.keys()].filter((k) => !host.has(k));
  const renamed = [...host.keys()].filter((k) => mine.has(k) && mine.get(k) !== host.get(k));
  console.log(`${label}: host=${host.size} derived=${mine.size}`);
  console.log(`  missing=${JSON.stringify(missing)}`);
  console.log(`  extra  =${JSON.stringify(extra)}`);
  console.log(`  renamed=${JSON.stringify(renamed)}`);
  const unexpectedMissing = missing.filter((m) => !expectedMissing.includes(m));
  const missingNotSeen = expectedMissing.filter((m) => !missing.includes(m));
  if (unexpectedMissing.length || renamed.length) throw new Error(`${label}: DERIVATION CHECK FAILED`);
  const want = [...expectedExtra].sort().join(',');
  const got = [...extra].sort().join(',');
  if (got !== want) throw new Error(`${label}: expected extra [${want}] but got [${got}]`);
  if (missingNotSeen.length) throw new Error(`${label}: expected to drop [${missingNotSeen.join(',')}] but it survived`);
  return true;
}

check('baoandfir', rowSet(preset), ['forensics'], PRESET_DROPPED);
console.log('DERIVATION CHECK OK — the preset preserves every host row it keeps');
console.log(`  model class: ${capability.class} (${capability.reason})`);
console.log(`  text budget: output=${budgetFor(capability.class).output} chars`);
