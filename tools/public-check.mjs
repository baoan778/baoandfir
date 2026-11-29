#!/usr/bin/env node
/**
 * Publish gate: the tracked tree must not carry third-party content, case
 * evidence or credentials.
 *
 * `docs/OPEN-SOURCE.md` explains why each family is banned; this script makes
 * the rule mechanical instead of a line in a checklist. It reads `git ls-files`,
 * so it checks what would actually be published — an ignored local asset
 * (kb/corpus.json.gz, the thunder product cards) is fine, a tracked one is not.
 *
 * Usage: node tools/public-check.mjs
 * Exit 1 on any violation; CI runs it after verify-full.py.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const TEXT_LIMIT = 2 * 1024 * 1024;
const BINARY = /\.(png|jpe?g|gif|ico|pdf|zip|gz|7z|exe|dll|so|dylib|woff2?|ttf|eot)$/i;

/** Path-only rules: a tracked match is a violation regardless of content. */
const PATH_RULES = [
  {
    name: '案件检材',
    why: '真实案件数据绝不入库（.gitignore 已排除，这里兜底）',
    match: (f) => /^cases\//.test(f) || (/\.(E01|raw|dd|mem|pcapng|vmdk|qcow2|vhd|vhdx)$/i.test(f) && !f.startsWith('test/fixtures/')),
  },
  {
    name: '第三方语料',
    why: '没有再分发授权，只能在本机构建（kb/README.md）',
    match: (f) => f === 'kb/index.json' || f === 'kb/corpus.json.gz' || f.startsWith('kb/corpus/'),
  },
  {
    name: '商业产品 Skill 文本',
    why: '雷电 APPAnalysis 厂商内容，运行时从产品目录加载（docs/OPEN-SOURCE.md）',
    match: (f) => /^skills\/(thunder-[^/]+\/|THUNDER-SKILL-SOURCE\.md$)/i.test(f),
  },
  {
    name: '凭据/环境文件',
    why: '模型 key、账号凭据不进仓库',
    match: (f) => /(^|\/)(\.env(\.|$)|\.credentials\.yaml|id_rsa|.*\.pem$)/i.test(f),
  },
];

/** Content rules: only for small text files. */
const CONTENT_RULES = [
  { name: '疑似 API key', match: (text) => /sk-[A-Za-z0-9]{16,}/.test(text) },
  { name: '疑似私钥', match: (text) => /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(text) },
];

const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 })
  .toString('utf8')
  .split('\0')
  .filter(Boolean);

const violations = [];
for (const file of files) {
  for (const rule of PATH_RULES) {
    if (rule.match(file)) violations.push({ file, rule: rule.name, why: rule.why });
  }
  if (BINARY.test(file) || file.startsWith('node_modules/')) continue;
  let size = 0;
  try {
    size = statSync(join(ROOT, file)).size;
  } catch {
    continue;
  }
  if (size > TEXT_LIMIT) continue;
  let text;
  try {
    text = readFileSync(join(ROOT, file), 'utf8');
  } catch {
    continue;
  }
  for (const rule of CONTENT_RULES) {
    if (rule.match(text)) violations.push({ file, rule: rule.name, why: '不得提交到公开仓库' });
  }
}

if (violations.length) {
  console.error(`public-check FAILED: ${violations.length} violation(s) among ${files.length} tracked files`);
  for (const v of violations) console.error(`  - [${v.rule}] ${v.file} — ${v.why}`);
  process.exit(1);
}
console.log(`public-check OK: ${files.length} tracked files, no case evidence / third-party corpus / vendor skill text / credentials`);