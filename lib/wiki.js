/**
 * Persistent forensics wiki — a safe, local implementation of the WikiSkill
 * three-layer pattern (raw experience / wiki / skills) for this plugin.
 *
 * Runtime case agents must NOT read this module or the wiki: the paper's
 * ablation shows that letting the inference agent see the wiki during rollouts
 * degrades the final skill quality. Only post-case maintainer/proposer flows
 * should use it.
 *
 * The tool writes proposals; it never edits or installs a skill automatically.
 * The gate records validation evidence and an accept/reject decision; applying
 * the patch remains an explicit human/Lead action with backup and tests.
 *
 * Layout:
 *   <DFIR_WIKI_DIR>/
 *     raw/<caseId>/manifest.json
 *     patterns/<patternId>.md
 *     index.md
 *     logs.md
 *     skill-impact.md
 *     proposals/<proposalId>.md
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';

import { profileDir } from './dsh-home.js';

import { appendJsonl, readAnswers, readCase, readJsonl, readNotes, readLatestVerifications, readVerifications, slug, timestamp } from './case-store.js';
import { listWriteups, readSubmissions } from './submission.js';

export function wikiRoot() {
  // Follow DSH_HOME/DSH_PROFILE instead of assuming `~/.dsh/profiles/desktop`:
  // a profile that writes its wiki somewhere the rest of the harness does not
  // look is indistinguishable from a wiki that lost its content.
  return process.env.DFIR_WIKI_DIR || join(profileDir(), 'baoandfir-wiki');
}

async function ensureWiki() {
  const root = wikiRoot();
  await mkdir(join(root, 'raw'), { recursive: true });
  await mkdir(join(root, 'patterns'), { recursive: true });
  await mkdir(join(root, 'proposals'), { recursive: true });
  await mkdir(join(root, 'requests'), { recursive: true });
  return root;
}

async function readText(path, fallback = '') {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return fallback;
  }
}

async function writeText(path, text) {
  await writeFile(path, text, 'utf8');
}

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function frontmatter(fields) {
  return ['---', ...Object.entries(fields).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}: ${JSON.stringify(String(v))}`), '---', ''].join('\n');
}

async function appendLog(root, line) {
  const path = join(root, 'logs.md');
  const prev = await readText(path, '# Forensics Wiki logs\n\n');
  await writeText(path, `${prev}${line}\n`);
  await appendJsonl(join(root, 'wiki-logs.jsonl'), { at: timestamp(), line });
}

export async function wikiStatus() {
  const root = await ensureWiki();
  const [patterns, proposals, raw] = await Promise.all([
    readdir(join(root, 'patterns')).catch(() => []),
    readdir(join(root, 'proposals')).catch(() => []),
    readdir(join(root, 'raw')).catch(() => []),
  ]);
  return {
    root,
    patterns: patterns.filter((x) => x.endsWith('.md')).length,
    proposals: proposals.filter((x) => x.endsWith('.md')).length,
    cases: raw.length,
    logs: existsSync(join(root, 'logs.md')),
    skillImpact: existsSync(join(root, 'skill-impact.md')),
  };
}

export async function ingestCase(caseDir) {
  const root = await ensureWiki();
  const caseObj = await readCase(caseDir);
  const caseId = String(caseObj.caseId ?? slug(caseObj.caseName ?? 'case'));
  const dir = join(root, 'raw', caseId);
  const path = join(dir, 'manifest.json');
  if (existsSync(path)) throw new Error(`case already ingested (immutable raw layer): ${caseId}`);
  await mkdir(dir, { recursive: true });
  const answers = await readAnswers(caseDir);
  const notes = await readNotes(caseDir);
  const latest = await readLatestVerifications(caseDir);
  const verifications = await readVerifications(caseDir);
  const submissions = await readSubmissions(caseDir);
  const writeups = await listWriteups(caseDir);
  const manifest = {
    caseId,
    caseName: caseObj.caseName ?? '',
    createdAt: caseObj.createdAt ?? '',
    ingestedAt: timestamp(),
    caseDir,
    evidence: (caseObj.evidence ?? []).map((e) => ({ id: e.id, path: e.path, kind: e.kind, sha256: e.sha256 })),
    questions: (caseObj.questions ?? []).map((q) => ({
      id: q.id,
      text: q.text,
      answer: answers.get(q.id)?.answer ?? '',
      status: answers.get(q.id)?.status ?? '',
      basis: answers.get(q.id)?.basis ?? '',
      confidence: answers.get(q.id)?.confidence ?? '',
      verification: latest.get(q.id)?.verdict ?? '',
      independent: latest.get(q.id)?.independent === true,
    })),
    notes: notes.map((n) => ({ kind: n.kind, text: n.text, occurredAt: n.occurredAt ?? '' })),
    verificationCount: verifications.length,
    submissions,
    writeups: writeups.map((w) => ({ questionId: w.questionId, status: w.status, chars: w.chars, submitValue: w.submitValue })),
  };
  await writeText(path, JSON.stringify(manifest, null, 2));
  await appendLog(root, `- ${timestamp()} ingest ${caseId} → raw/${caseId}/manifest.json`);
  return { caseId, path, questions: manifest.questions.length, submissions: submissions.length, writeups: writeups.length };
}

export async function addPattern({
  title,
  kind = 'finding',
  caseId = '',
  questionId = '',
  symptom = '',
  rootCause = '',
  workaround = '',
  tags = [],
  evidenceRefs = [],
  source = '',
} = {}) {
  if (!title) throw new Error('pattern requires title');
  if (!symptom && !rootCause && !workaround) throw new Error('pattern needs symptom/rootCause/workaround');
  const root = await ensureWiki();
  const id = `p-${slug(title)}-${timestamp()}`;
  const path = join(root, 'patterns', `${id}.md`);
  if (existsSync(path)) throw new Error(`pattern already exists: ${id}`);
  const body = [
    frontmatter({
      id,
      title,
      kind,
      caseId,
      questionId,
      tags: tags.join(', '),
      evidenceRefs: evidenceRefs.join(', '),
      source,
      createdAt: timestamp(),
    }),
    `# ${title}`,
    '',
    '## Symptom',
    symptom || '（未记录）',
    '',
    '## Root cause',
    rootCause || '（未记录）',
    '',
    '## Workaround / reusable move',
    workaround || '（未记录）',
    '',
    '## Evidence pointers',
    evidenceRefs.length ? evidenceRefs.map((x) => `- ${x}`).join('\n') : '（未记录）',
    '',
  ].join('\n');
  await writeText(path, body);
  const index = join(root, 'index.md');
  const prev = await readText(index, '# Forensics Wiki Index\n\n');
  await writeText(index, `${prev}- [${title}](patterns/${id}.md) — ${kind}${caseId ? ` — ${caseId}` : ''}\n`);
  await appendLog(root, `- ${timestamp()} pattern ${id} — ${title}`);
  return { id, path, title, kind };
}

export async function listPatterns() {
  const root = await ensureWiki();
  const files = (await readdir(join(root, 'patterns')).catch(() => [])).filter((x) => x.endsWith('.md')).sort();
  const items = [];
  for (const f of files) {
    const text = await readText(join(root, 'patterns', f));
    const title = /^title:\s*"?(.*?)"?$/m.exec(text)?.[1] ?? f;
    items.push({ id: f.replace(/\.md$/, ''), title, path: join(root, 'patterns', f) });
  }
  return items;
}

export async function proposeSkill({
  targetSkill,
  title,
  purpose = '',
  diff = '',
  patterns = [],
  notes = '',
} = {}) {
  if (!targetSkill) throw new Error('proposal requires targetSkill');
  if (!title) throw new Error('proposal requires title');
  if (!purpose) throw new Error('proposal requires purpose (why this skill should change)');
  if (!diff.trim()) throw new Error('proposal requires an atomic diff/patch text');
  const root = await ensureWiki();
  const id = `prop-${slug(targetSkill)}-${timestamp()}`;
  const path = join(root, 'proposals', `${id}.md`);
  const body = [
    frontmatter({
      id,
      targetSkill,
      title,
      patterns: patterns.join(', '),
      status: 'pending',
      createdAt: timestamp(),
    }),
    `# ${title}`,
    '',
    '## Purpose',
    purpose,
    '',
    '## Motivating patterns',
    patterns.length ? patterns.map((x) => `- ${x}`).join('\n') : '（未记录）',
    '',
    '## Atomic patch',
    '```diff',
    diff,
    '```',
    '',
    '## Notes',
    notes || '（未记录）',
    '',
  ].join('\n');
  await writeText(path, body);
  await appendLog(root, `- ${timestamp()} proposal ${id} → ${targetSkill} (pending)`);
  return { id, path, targetSkill, status: 'pending' };
}

export async function gateProposal({
  proposalId,
  decision,
  validationCommand = '',
  score = null,
  baseline = null,
  notes = '',
} = {}) {
  if (!proposalId) throw new Error('gate requires proposalId');
  if (!['accepted', 'rejected'].includes(decision)) throw new Error('decision must be accepted or rejected');
  const root = await ensureWiki();
  const proposalPath = join(root, 'proposals', `${proposalId}.md`);
  if (!existsSync(proposalPath)) throw new Error(`proposal not found: ${proposalId}`);
  const proposalText = await readText(proposalPath);
  const targetSkill = /^targetSkill:\s*"?(.*?)"?\s*$/m.exec(proposalText)?.[1] ?? '';
  const s = score === null || score === undefined ? null : Number(score);
  const b = baseline === null || baseline === undefined ? null : Number(baseline);
  if (decision === 'accepted') {
    if (s === null || b === null) throw new Error('accepted requires numeric score and baseline');
    if (!(s > b)) throw new Error(`cannot accept: score ${s} is not > baseline ${b}`);
    if (!validationCommand.trim()) throw new Error('accepted requires validationCommand');
  }
  const path = join(root, 'skill-impact.md');
  const prev = await readText(path, '# Skill impact tracker\n\n| at | proposal | target | decision | score | baseline | validation | notes |\n|---|---|---|---|---:|---:|---|---|\n');
  const line = `| ${timestamp()} | ${proposalId} | ${oneLine(targetSkill)} | ${decision} | ${s ?? ''} | ${b ?? ''} | ${oneLine(validationCommand)} | ${oneLine(notes)} |\n`;
  await writeText(path, prev + line);
  await appendLog(root, `- ${timestamp()} gate ${proposalId} → ${decision} (score=${s ?? 'n/a'}, baseline=${b ?? 'n/a'})`);
  return {
    proposalId,
    targetSkill,
    decision,
    score: s,
    baseline: b,
    validationCommand,
    // The tool deliberately does not apply the patch.
    applyStatus: decision === 'accepted' ? 'manual-required' : 'rejected',
    skillImpactPath: path,
  };
}

export async function listProposals() {
  const root = await ensureWiki();
  const files = (await readdir(join(root, 'proposals')).catch(() => [])).filter((x) => x.endsWith('.md')).sort();
  return files.map((f) => ({ id: f.replace(/\.md$/, ''), path: join(root, 'proposals', f) }));
}

export async function readSkillImpact() {
  const root = await ensureWiki();
  return readText(join(root, 'skill-impact.md'), '');
}

export async function queueProposalRequest({ caseId, patternId, mode = 'pro', workMode = 'auto', hint = '' } = {}) {
  if (!caseId || !patternId) throw new Error('request requires caseId and patternId');
  const root = await ensureWiki();
  const id = `req-${slug(caseId)}-${timestamp()}`;
  const path = join(root, 'requests', `${id}.md`);
  await writeText(path, [
    frontmatter({ id, caseId, patternId, mode, workMode, status: 'pending', createdAt: timestamp() }),
    `# Proposal request: ${caseId}`,
    '',
    '## Motivating pattern',
    `- ${patternId}`,
    '',
    '## Suggested target skills',
    '- dfir-role-worker / dfir-role-lead (workflow); add dfir-role-writer only when the user asked for a WP or submission',
    '',
    '## Hint',
    hint || 'Run skill-proposer, then gate before applying; do not auto-apply.',
    '',
  ].join('\n'));
  await appendLog(root, `- ${timestamp()} request ${id} for ${patternId}`);
  return { id, path, caseId, patternId };
}

